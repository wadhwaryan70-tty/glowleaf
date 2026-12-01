// Autopilot: the loop that keeps every conversation moving with no human.
// Each run (triggered by the scheduler, the open dashboard, or /api/autopilot):
//   1. reads new mail from the Glowleaf inbox and routes it to the right thread
//      (creator replies → the agent; manager "APPROVE"/"REJECT" → escalations),
//   2. fires reply timers (one reminder, then NO_RESPONSE),
//   3. delivers any queued outbound email,
//   4. concludes campaigns (summary email) once every thread is closed.
import type { CampaignState, EmailMessage, InvitationState } from './types';
import { TERMINAL_STATUSES } from './types';
import { processEvent, logStep } from './pipeline/4-processing';
import { deliver, mailConfigured, senderAddress } from './mail/transport';
import { fetchInbox, type InboundMail } from './mail/inbox';
import { acquireLock, getCampaign, listCampaigns, releaseLock, saveCampaign, setMeta } from './store';

export function replyTimeoutMinutes(): number {
  const n = Number(process.env.REPLY_TIMEOUT_MINUTES);
  return Number.isFinite(n) && n > 0 ? n : 1440;
}

// ---------------------------------------------------------------- locking

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Run fn while holding a named lock (waits up to ~25s for it). */
export async function withLock<T>(name: string, fn: () => Promise<T>, ttl = 90): Promise<T> {
  for (let i = 0; i < 50; i++) {
    if (await acquireLock(name, ttl)) {
      try {
        return await fn();
      } finally {
        await releaseLock(name);
      }
    }
    await sleep(500);
  }
  throw new Error(`Busy: could not acquire lock "${name}"`);
}

// ---------------------------------------------------------------- delivery

function threadingFor(state: CampaignState, email: EmailMessage) {
  if (email.direction !== 'OUTBOUND_CREATOR' || !email.inviteId) return undefined;
  const inv = state.invitations.find((i) => i.inviteId === email.inviteId);
  if (!inv) return undefined;
  const ids = inv.thread.filter((m) => m.id !== email.id && m.providerMessageId).map((m) => m.providerMessageId!);
  if (!ids.length) return undefined;
  return { inReplyTo: ids[ids.length - 1], references: ids.slice(-10) };
}

/** Send every queued email; record SENT / SIMULATED / FAILED on both outbox and thread copies. */
export async function deliverPending(state: CampaignState): Promise<number> {
  let sent = 0;
  for (const email of state.outbox) {
    if (email.delivery && email.delivery !== 'PENDING') continue;
    const r = await deliver(email, threadingFor(state, email));
    const apply = (m: EmailMessage) => {
      m.delivery = r.delivery;
      if (r.providerMessageId) m.providerMessageId = r.providerMessageId;
      if (r.error) m.deliveryError = r.error;
    };
    apply(email);
    for (const inv of state.invitations) inv.thread.filter((m) => m.id === email.id).forEach(apply);
    if (r.delivery === 'SENT') sent++;
    if (r.delivery === 'FAILED') logStep(state, email.inviteId ?? null, 'CHECK', `Delivery to ${email.to} failed: ${r.error}. Will not retry automatically.`);
  }
  return sent;
}

// ---------------------------------------------------------------- routing

const WAITING_ON_CREATOR: InvitationState['status'][] = ['OUTREACH_SENT', 'REMINDER_SENT', 'AWAITING_CLARIFICATION'];

function isActive(c: CampaignState) {
  return c.invitations.some((i) => !TERMINAL_STATUSES.includes(i.status) || i.status === 'ESCALATED');
}

export function parseManagerDecision(text: string): 'APPROVE' | 'REJECT' | null {
  const t = text.toLowerCase();
  const m = /\b(approve[sd]?|approval granted|yes|go ahead|confirm(?:ed)?|ok(?:ay)?|reject(?:ed)?|decline[sd]?|deny|denied|no)\b/.exec(t);
  if (!m) return null;
  return /^(reject|decline|deny|denied|no)/.test(m[1]) ? 'REJECT' : 'APPROVE';
}

interface Route {
  campaign: CampaignState;
  inv: InvitationState;
  kind: 'CREATOR' | 'MANAGER';
}

export function routeMail(mail: InboundMail, campaigns: CampaignState[]): Route | null {
  const from = mail.from.toLowerCase();
  const tokens = [...mail.subject.matchAll(/\[([^\]]+)\]/g)].map((m) => m[1].trim().toLowerCase());
  const isEscalation = /escalation/i.test(mail.subject);
  // 1) Invite id in the subject.
  for (const c of campaigns) {
    for (const inv of c.invitations) {
      if (!tokens.includes(inv.inviteId.toLowerCase())) continue;
      if (isEscalation && from === inv.managerEmail.toLowerCase()) return { campaign: c, inv, kind: 'MANAGER' };
      if (from === inv.creatorEmail.toLowerCase()) return { campaign: c, inv, kind: 'CREATOR' };
      if (from === inv.managerEmail.toLowerCase()) return { campaign: c, inv, kind: 'MANAGER' };
    }
  }
  // 2) Mail-client threading headers.
  const refs = new Set([mail.inReplyTo, ...mail.references].filter(Boolean) as string[]);
  if (refs.size) {
    for (const c of campaigns)
      for (const inv of c.invitations)
        if (inv.thread.some((m) => m.providerMessageId && refs.has(m.providerMessageId))) {
          if (from === inv.creatorEmail.toLowerCase()) return { campaign: c, inv, kind: 'CREATOR' };
          if (from === inv.managerEmail.toLowerCase()) return { campaign: c, inv, kind: 'MANAGER' };
        }
  }
  // 3) Sender is the creator of exactly one open thread.
  const open = campaigns.flatMap((c) =>
    c.invitations.filter((i) => i.creatorEmail.toLowerCase() === from && WAITING_ON_CREATOR.includes(i.status)).map((inv) => ({ campaign: c, inv })),
  );
  if (open.length === 1) return { ...open[0], kind: 'CREATOR' };
  return null;
}

// ---------------------------------------------------------------- timers

function lastMessageAt(inv: InvitationState): { at: number; outbound: boolean } {
  const last = inv.thread[inv.thread.length - 1];
  if (!last) return { at: 0, outbound: true };
  return { at: Date.parse(last.timestamp) || 0, outbound: last.direction !== 'INBOUND_CREATOR' };
}

async function fireTimers(c: CampaignState, now: number, report: AutopilotReport, runDeadline: number) {
  const limit = replyTimeoutMinutes() * 60_000;
  for (const inv of c.invitations) {
    if (Date.now() > runDeadline) return; // leave remaining timers for the next run
    if (inv.doNotContact || !WAITING_ON_CREATOR.includes(inv.status)) continue;
    const last = lastMessageAt(inv);
    if (!last.outbound || now - last.at < limit) continue;
    logStep(c, inv.inviteId, 'SCHEDULE', `No reply for ${Math.round((now - last.at) / 60000)} min (limit ${replyTimeoutMinutes()} min).`);
    await processEvent(c, { type: 'TIMEOUT', inviteId: inv.inviteId });
    report.timeouts++;
  }
}

// ---------------------------------------------------------------- main loop

export interface AutopilotReport {
  ok: boolean;
  emailMode: 'live' | 'simulated';
  checkedInbox: boolean;
  newMails: number;
  routed: number;
  ignored: number;
  timeouts: number;
  delivered: number;
  campaignsTouched: string[];
  error?: string;
  ranAt: string;
}

export async function runAutopilot(opts: { fetcher?: typeof fetchInbox; now?: number } = {}): Promise<AutopilotReport> {
  const report: AutopilotReport = {
    ok: true,
    emailMode: mailConfigured() ? 'live' : 'simulated',
    checkedInbox: false,
    newMails: 0,
    routed: 0,
    ignored: 0,
    timeouts: 0,
    delivered: 0,
    campaignsTouched: [],
    ranAt: new Date().toISOString(),
  };
  const fetcher = opts.fetcher ?? fetchInbox;
  const now = opts.now ?? Date.now();

  const runStart = Date.now();
  const runDeadline = runStart + 42_000; // stay well inside the 60s function limit
  const gotLock = await acquireLock('autopilot', 70);
  if (!gotLock) return { ...report, ok: true, error: 'Another autopilot run is in progress.' };
  try {
    const all = await listCampaigns();
    const active = all.filter(isActive);
    if (!active.length) return report;

    // 1) Inbox.
    const since = new Date(Math.min(...active.map((c) => Date.parse(c.createdAt))) - 86_400_000);
    const useInbox = Boolean(opts.fetcher) || mailConfigured();
    if (useInbox) {
      // Only ever look at mail from people in these campaigns.
      const contacts = active.flatMap((c) => c.invitations.flatMap((i) => [i.creatorEmail, i.managerEmail]));
      const box = await fetcher(since, contacts);
      report.checkedInbox = true;
      const seen: number[] = [];
      try {
        const me = senderAddress().toLowerCase();
        const runStarted = Date.now();
        for (const mail of box.mails.sort((a, b) => a.date.localeCompare(b.date))) {
          // Each AI reply can take ~10-20s; stop picking up new mail before the 60s
          // function limit. Unread mail is left for the next run.
          if (Date.now() - runStarted > 30_000) break;
          // Our own outgoing copies are skipped, except a manager who is also the sender replying to an escalation.
          const selfManagerReply =
            mail.from === me && /^\s*re:/i.test(mail.subject) && /escalation\s*\[/i.test(mail.subject) && active.some((c) => c.invitations.some((i) => i.managerEmail.toLowerCase() === me));
          if (mail.from === me && !selfManagerReply) continue;
          report.newMails++;
          const route = routeMail(mail, active);
          if (!route) {
            report.ignored++; // not part of any campaign: leave it unread for a human
            continue;
          }
          await withLock(`campaign:${route.campaign.id}`, async () => {
            const fresh = (await getCampaign(route.campaign.id)) ?? route.campaign;
            const inv = fresh.invitations.find((i) => i.inviteId === route.inv.inviteId)!;
            fresh.processedInbound = fresh.processedInbound ?? [];
            if (!fresh.processedInbound.includes(mail.messageId)) {
              fresh.processedInbound.push(mail.messageId);
              if (route.kind === 'MANAGER') {
                const decision = parseManagerDecision(mail.text);
                if (decision) await processEvent(fresh, { type: 'MANAGER_RESOLVE', inviteId: inv.inviteId, decision });
                else logStep(fresh, inv.inviteId, 'OBSERVE', `Manager replied without a clear APPROVE / REJECT: "${mail.text.slice(0, 100)}". Waiting.`);
              } else if (mail.text.trim()) {
                await processEvent(fresh, { type: 'REPLY', inviteId: inv.inviteId, message: mail.text }, { providerMessageId: mail.messageId, receivedAt: mail.date, source: 'email' });
              }
              report.delivered += await deliverPending(fresh);
              await saveCampaign(fresh, false);
              report.routed++;
              if (!report.campaignsTouched.includes(fresh.id)) report.campaignsTouched.push(fresh.id);
              // keep the in-memory copy used for later routing current
              Object.assign(route.campaign, fresh);
            }
          });
          seen.push(mail.uid);
        }
        await box.markSeen(seen);
      } finally {
        await box.close();
      }
    }

    // 2) Timers + 3) delivery, per active campaign (newest first; inbox replies above always go first).
    for (const c of active) {
      if (Date.now() > runDeadline) break;
      await withLock(`campaign:${c.id}`, async () => {
        const fresh = (await getCampaign(c.id)) ?? c;
        const before = fresh.version;
        await fireTimers(fresh, now, report, runDeadline);
        const d = await deliverPending(fresh);
        report.delivered += d;
        if (fresh.version !== before || d > 0) {
          await saveCampaign(fresh, false);
          if (!report.campaignsTouched.includes(fresh.id)) report.campaignsTouched.push(fresh.id);
        }
      });
    }
  } catch (e) {
    report.ok = false;
    report.error = (e as Error).message;
  } finally {
    await releaseLock('autopilot');
    await setMeta('lastAutopilot', JSON.stringify(report)).catch(() => {});
  }
  return report;
}
