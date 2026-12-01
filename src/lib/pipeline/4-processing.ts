// Stage 4 — Processing: deterministic guardrails.
//  4A. Fail-fast pre-flight validation of the workbook (nothing is sent unless every check passes).
//  4B. Negotiation & exception state machine. The AI (Stage 5) only classifies;
//      every decision about fees, statuses and which email goes out is made here.
import type {
  AiClassification,
  CampaignEvent,
  CampaignState,
  CreatorRecord,
  EmailMessage,
  InvitationState,
  ValidationResult,
} from '../types';
import type { ParsedWorkbook, RawCreatorRow } from './2-input-parser';
import { buildContext } from './3-context';
import { classifyReply, polishEmailBody } from './5-ai-engine';
import {
  SENDER,
  auditCreatorSubject,
  bodies,
  creatorSubject,
  escalationSubject,
  isTerminal,
  makeEmail,
  refreshSummary,
} from './6-output';

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ---------------------------------------------------------------------------
// 4A — Validation
// ---------------------------------------------------------------------------

export interface ValidatedInput {
  creators: CreatorRecord[];
  rows: {
    inviteId: string;
    creator: CreatorRecord;
    campaign: string;
    product: string;
    deliverables: string;
    postingDeadline: string;
    managerEmail: string;
  }[];
}

export function validateWorkbook(parsed: ParsedWorkbook): ValidationResult & { data?: ValidatedInput } {
  if (!parsed.ok) return { valid: false, errors: parsed.errors };
  const errors: string[] = [];

  if (parsed.invitations.length === 0) {
    errors.push('Invitations sheet has no data rows. Add at least one invitation.');
  }
  if (parsed.creators.length === 0) {
    errors.push('Creators sheet has no data rows.');
  }

  // Index creators by id and by name (case-insensitive).
  const byId = new Map<string, RawCreatorRow>();
  const byName = new Map<string, RawCreatorRow>();
  for (const c of parsed.creators) {
    if (!c.id) {
      errors.push(`Creators row ${c.rowNumber}: creator_id is blank.`);
      continue;
    }
    const key = c.id.toLowerCase();
    if (byId.has(key)) errors.push(`Creators row ${c.rowNumber}: duplicate creator_id "${c.id}".`);
    else byId.set(key, c);
    if (c.name) byName.set(c.name.toLowerCase(), c);
  }

  const seenInvites = new Map<string, number>();
  const checkedCreators = new Set<string>();
  const rows: ValidatedInput['rows'] = [];

  for (const r of parsed.invitations) {
    const label = `Row ${r.rowNumber}${r.inviteId ? ` (${r.inviteId})` : ''}`;
    let rowOk = true;
    const fail = (msg: string) => {
      errors.push(`${label}: ${msg}`);
      rowOk = false;
    };

    if (!r.inviteId) fail('invite_id is blank.');
    else {
      const k = r.inviteId.toLowerCase();
      if (seenInvites.has(k)) fail(`duplicate invite_id "${r.inviteId}" (also on row ${seenInvites.get(k)}).`);
      else seenInvites.set(k, r.rowNumber);
    }

    let creator: RawCreatorRow | undefined;
    if (!r.creatorRef) fail('creator_id is blank.');
    else {
      creator = byId.get(r.creatorRef.toLowerCase()) || byName.get(r.creatorRef.toLowerCase());
      if (!creator) fail(`Creator '${r.creatorRef}' does not exist in the Creators sheet.`);
    }

    if (creator) {
      const ck = creator.id.toLowerCase();
      const report = !checkedCreators.has(ck);
      checkedCreators.add(ck);
      const cfail = (msg: string) => {
        rowOk = false;
        if (report) errors.push(`${label}: Creator '${creator!.id}' ${msg}`);
      };
      if (!creator.email) cfail('has a blank email address.');
      else if (!EMAIL_RE.test(creator.email)) cfail(`has an invalid email address "${creator.email}".`);
      const s = creator.standardFee;
      const m = creator.maxFee;
      if (!creator.standardFeeRaw) cfail('has a missing standard_fee.');
      else if (!Number.isFinite(s)) cfail(`has a non-numeric standard_fee "${creator.standardFeeRaw}".`);
      else if (s <= 0) cfail(`has a standard_fee of ${s}; it must be greater than 0.`);
      if (!creator.maxFeeRaw) cfail('has a missing max_fee.');
      else if (!Number.isFinite(m)) cfail(`has a non-numeric max_fee "${creator.maxFeeRaw}".`);
      else if (m <= 0) cfail(`has a max_fee of ${m}; it must be greater than 0.`);
      if (Number.isFinite(s) && Number.isFinite(m) && s > 0 && m > 0 && s > m) {
        cfail(`has standard_fee (${s}) greater than max_fee (${m}).`);
      }
    }

    if (!r.managerEmail) fail('manager_email is blank.');
    else if (!EMAIL_RE.test(r.managerEmail)) fail(`manager_email "${r.managerEmail}" is not a valid email address.`);

    if (!r.campaign) fail('campaign is blank.');
    if (!r.deliverables) fail('deliverables is blank.');
    if (!r.postingDeadline) fail('post_deadline is blank.');

    if (rowOk && creator) {
      rows.push({
        inviteId: r.inviteId,
        creator: {
          id: creator.id,
          name: creator.name || creator.id,
          email: creator.email,
          niche: creator.niche,
          standardFee: Math.round(creator.standardFee),
          maxFee: Math.round(creator.maxFee),
        },
        campaign: r.campaign,
        product: r.product || r.campaign,
        deliverables: r.deliverables,
        postingDeadline: r.postingDeadline,
        managerEmail: r.managerEmail,
      });
    }
  }

  if (errors.length) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    data: { creators: rows.map((r) => r.creator), rows },
  };
}

// ---------------------------------------------------------------------------
// Campaign creation (only after validation passes)
// ---------------------------------------------------------------------------

export function createCampaign(data: ValidatedInput, fileName: string): CampaignState {
  const state: CampaignState = {
    id: `CMP-${Date.now().toString(36).toUpperCase()}`,
    version: 1,
    createdAt: new Date().toISOString(),
    fileName,
    invitations: [],
    outbox: [],
    summarySent: false,
    summaryText: '',
  };
  for (const r of data.rows) {
    const inv: InvitationState = {
      inviteId: r.inviteId,
      creatorId: r.creator.id,
      creatorName: r.creator.name,
      creatorEmail: r.creator.email,
      niche: r.creator.niche,
      campaign: r.campaign,
      product: r.product,
      deliverables: r.deliverables,
      postingDeadline: r.postingDeadline,
      managerEmail: r.managerEmail,
      standardFee: r.creator.standardFee,
      maxFee: r.creator.maxFee,
      currentOfferedFee: r.creator.standardFee,
      agreedFee: null,
      status: 'OUTREACH_SENT',
      counterCount: 0,
      clarificationCount: 0,
      reminderCount: 0,
      doNotContact: false,
      escalationReason: null,
      lastAiClassification: null,
      thread: [],
    };
    state.invitations.push(inv);
    sendToCreator(state, inv, creatorSubject(inv), bodies.initial(inv), 'INITIAL_OUTREACH');
  }
  refreshSummary(state);
  return state;
}

// ---------------------------------------------------------------------------
// Email helpers
// ---------------------------------------------------------------------------

function sendToCreator(
  state: CampaignState,
  inv: InvitationState,
  subject: string,
  body: string,
  kind: EmailMessage['kind'],
): EmailMessage | null {
  if (inv.doNotContact) return null; // hard guard: never email an opted-out creator
  const email = makeEmail({
    direction: 'OUTBOUND_CREATOR',
    to: inv.creatorEmail,
    from: SENDER,
    subject: auditCreatorSubject(subject, inv.inviteId),
    body,
    inviteId: inv.inviteId,
    kind,
  });
  inv.thread.push(email);
  state.outbox.push(email);
  return email;
}

function replySubject(inv: InvitationState) {
  return `[${inv.inviteId}] Re: Glowleaf Campaign Collaboration: ${inv.campaign}`;
}

async function sendDrafted(
  state: CampaignState,
  inv: InvitationState,
  body: string,
  kind: EmailMessage['kind'],
  targetFee: number | null,
  purpose: string,
) {
  const finalBody = await polishEmailBody(body, { targetFee, maxFee: inv.maxFee, purpose });
  return sendToCreator(state, inv, replySubject(inv), finalBody, kind);
}

// ---------------------------------------------------------------------------
// 4B — State machine
// ---------------------------------------------------------------------------

export interface EventOutcome {
  ok: boolean;
  status: number;
  error?: string;
  note?: string;
  invitation?: InvitationState;
  emailsSent: EmailMessage[];
}

async function askClarification(state: CampaignState, inv: InvitationState, askForFigure: boolean, note: string) {
  if (inv.clarificationCount === 0) {
    inv.clarificationCount = 1;
    inv.status = 'AWAITING_CLARIFICATION';
    await sendDrafted(
      state,
      inv,
      bodies.clarification(inv, askForFigure),
      'CLARIFICATION',
      inv.currentOfferedFee,
      'Ask the creator once to clarify / confirm the fee',
    );
    return `${note} Asked for clarification (1 of 1).`;
  }
  inv.status = 'DECLINED';
  await sendDrafted(state, inv, bodies.declineClose(inv, 'unclear'), 'DECLINE_CLOSE', null, 'Polite closing note');
  return `${note} Still unclear after one clarification — treated as a no.`;
}

async function confirmDeal(state: CampaignState, inv: InvitationState, fee: number) {
  inv.agreedFee = fee;
  inv.currentOfferedFee = fee;
  inv.status = 'CONFIRMED';
  await sendDrafted(state, inv, bodies.confirmation(inv, fee), 'CONFIRMATION', fee, 'Confirm the locked deal');
}

async function handleReply(state: CampaignState, inv: InvitationState, message: string): Promise<string> {
  const inbound = makeEmail({
    direction: 'INBOUND_CREATOR',
    to: SENDER,
    from: inv.creatorEmail,
    subject: `Re: [${inv.inviteId}] Glowleaf Campaign Collaboration: ${inv.campaign}`,
    body: message,
    inviteId: inv.inviteId,
    kind: 'CREATOR_REPLY',
  });

  // Terminal / opted-out / awaiting-manager threads: log only, no automated reply.
  if (inv.doNotContact || ['CONFIRMED', 'DECLINED', 'NO_RESPONSE'].includes(inv.status)) {
    inv.thread.push(inbound);
    return `Reply logged. ${inv.doNotContact ? 'Creator opted out' : `Invitation is already ${inv.status}`} — no automated reply sent.`;
  }

  const ctx = buildContext(inv, message);
  inv.thread.push(inbound);
  const c: AiClassification = await classifyReply(message, ctx);
  inv.lastAiClassification = c;

  // Opt-out is honoured in every non-terminal state, including escalations.
  if (c.intent === 'OPT_OUT') {
    inv.status = 'DECLINED';
    inv.doNotContact = true;
    return 'Creator opted out. Marked DECLINED and do-not-contact. No emails sent.';
  }

  if (inv.status === 'ESCALATED') {
    return 'Reply logged. Invitation is awaiting the brand manager’s decision — no automated reply sent.';
  }

  switch (c.intent) {
    case 'DECLINE': {
      inv.status = 'DECLINED';
      await sendDrafted(state, inv, bodies.declineAck(inv), 'DECLINE_ACK', null, 'Acknowledge a decline politely');
      return 'Creator declined. Closing acknowledgement sent.';
    }
    case 'OUT_OF_SCOPE_TERMS': {
      inv.status = 'ESCALATED';
      inv.escalationReason = c.outOfScopeDetails || 'Terms outside the campaign brief';
      const email = makeEmail({
        direction: 'OUTBOUND_MANAGER',
        to: inv.managerEmail,
        from: SENDER,
        subject: escalationSubject(inv.inviteId),
        body: bodies.escalation(inv, message, inv.escalationReason),
        inviteId: inv.inviteId,
        kind: 'ESCALATION',
      });
      state.outbox.push(email);
      inv.thread.push(email);
      return `Out-of-scope terms (${inv.escalationReason}). Escalated to ${inv.managerEmail}; nothing agreed or refused.`;
    }
    case 'ACCEPT': {
      const amount = c.proposedFee ?? inv.currentOfferedFee;
      if (!c.explicitFeeConfirmed) {
        return askClarification(state, inv, false, 'Positive reply but no explicit fee confirmation.');
      }
      if (amount <= inv.maxFee) {
        await confirmDeal(state, inv, amount);
        return `Deal confirmed at ₹${amount}.`;
      }
      // "Accepting" a figure above max is really a counter.
      return handleCounter(state, inv, amount);
    }
    case 'COUNTER_OFFER': {
      if (c.proposedFee === null) {
        return askClarification(state, inv, true, 'Counter-offer without a figure.');
      }
      return handleCounter(state, inv, c.proposedFee);
    }
    case 'UNCLEAR':
    default:
      return askClarification(state, inv, false, 'Unclear reply.');
  }
}

async function handleCounter(state: CampaignState, inv: InvitationState, proposed: number): Promise<string> {
  if (proposed <= inv.maxFee) {
    await confirmDeal(state, inv, proposed);
    return `Counter of ₹${proposed} is within max (₹${inv.maxFee}). Deal confirmed at ₹${proposed}.`;
  }
  if (inv.counterCount === 0) {
    inv.counterCount = 1;
    inv.currentOfferedFee = inv.maxFee;
    inv.status = 'OUTREACH_SENT';
    await sendDrafted(state, inv, bodies.counter(inv), 'COUNTER_OFFER', inv.maxFee, 'Counter once at our maximum rate');
    return `Counter of ₹${proposed} exceeds max. Countered once at ₹${inv.maxFee}.`;
  }
  inv.status = 'DECLINED';
  await sendDrafted(state, inv, bodies.declineClose(inv, 'above_max'), 'DECLINE_CLOSE', null, 'Polite decline, budget exceeded');
  return `Still above max (₹${proposed} > ₹${inv.maxFee}) after our counter. Declined.`;
}

async function handleTimeout(state: CampaignState, inv: InvitationState): Promise<string> {
  if (inv.doNotContact || isTerminal(inv)) {
    return `Timeout ignored — invitation is ${inv.doNotContact ? 'do-not-contact' : inv.status}. No emails sent.`;
  }
  if (inv.reminderCount === 0) {
    inv.reminderCount = 1;
    inv.status = 'REMINDER_SENT';
    await sendDrafted(state, inv, bodies.reminder(inv), 'REMINDER', inv.currentOfferedFee, 'One gentle reminder');
    return 'No reply — one reminder sent.';
  }
  inv.status = 'NO_RESPONSE';
  return 'Still no reply after one reminder — marked NO_RESPONSE. No further contact.';
}

async function handleManagerResolve(
  state: CampaignState,
  inv: InvitationState,
  decision: 'APPROVE' | 'REJECT',
): Promise<string> {
  if (inv.status !== 'ESCALATED') {
    return `Manager decision ignored — ${inv.inviteId} is ${inv.status}, not ESCALATED.`;
  }
  if (decision === 'APPROVE') {
    if (inv.doNotContact) {
      inv.status = 'DECLINED';
      return 'Approved, but creator has opted out — marked DECLINED.';
    }
    await confirmDeal(state, inv, inv.currentOfferedFee);
    return `Manager approved the extra terms. Deal confirmed at ₹${inv.currentOfferedFee}.`;
  }
  inv.status = 'DECLINED';
  await sendDrafted(state, inv, bodies.declineClose(inv, 'manager'), 'DECLINE_CLOSE', null, 'Polite decline after manager review');
  return 'Manager rejected the extra terms. Invitation declined.';
}

export async function processEvent(state: CampaignState, event: CampaignEvent): Promise<EventOutcome> {
  const inv = state.invitations.find((i) => i.inviteId.toLowerCase() === event.inviteId.toLowerCase());
  if (!inv) {
    return {
      ok: false,
      status: 404,
      error: `Invitation "${event.inviteId}" not found in campaign ${state.id}.`,
      emailsSent: [],
    };
  }
  const before = state.outbox.length;
  let note: string;
  if (event.type === 'REPLY') note = await handleReply(state, inv, event.message || '');
  else if (event.type === 'TIMEOUT') note = await handleTimeout(state, inv);
  else note = await handleManagerResolve(state, inv, event.decision || 'REJECT');

  refreshSummary(state);
  state.version += 1;
  return { ok: true, status: 200, note, invitation: inv, emailsSent: state.outbox.slice(before) };
}
