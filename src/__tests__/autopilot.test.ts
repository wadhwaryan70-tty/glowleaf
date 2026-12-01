import { beforeEach, describe, expect, it } from 'vitest';
import os from 'os';
import path from 'path';

process.env.GLOWLEAF_STORE_PATH = path.join(os.tmpdir(), `glowleaf-autopilot-${process.pid}.json`);
process.env.GLOWLEAF_DISABLE_AI = '1';
process.env.REPLY_TIMEOUT_MINUTES = '60';

import { runAutopilot, parseManagerDecision, routeMail } from '@/lib/autopilot';
import { ingestWorkbook } from '@/lib/engine';
import { buildWorkbookBuffer } from '@/lib/template';
import { getLatestCampaign, resetStore } from '@/lib/store';
import { stripQuoted, type InboundMail } from '@/lib/mail/inbox';
import { answersForQuestions } from '@/lib/policy';
import type { CampaignState } from '@/lib/types';

// A fake mailbox: tests drop emails in, the autopilot reads them like Gmail.
let inbox: InboundMail[] = [];
let uid = 1;
let seen = new Set<number>();
let askedFor: string[] = [];
const fetcher = async (_since: Date, contacts: string[] = []) => ({
  // Like the real IMAP search: unread mail from campaign contacts only.
  mails: inbox.filter((m) => !seen.has(m.uid) && (askedFor = contacts.map((c) => c.toLowerCase())).includes(m.from)),
  markSeen: async (u: number[]) => u.forEach((x) => seen.add(x)),
  close: async () => {},
});
function receive(from: string, subject: string, text: string, extra: Partial<InboundMail> = {}) {
  inbox.push({ uid: uid++, messageId: `<m${uid}@mail>`, from, subject, text, references: [], date: new Date().toISOString(), ...extra });
}
const run = (now?: number) => runAutopilot({ fetcher, now });
const inv = (c: CampaignState, id: string) => c.invitations.find((i) => i.inviteId === id)!;

beforeEach(async () => {
  await resetStore();
  inbox = [];
  seen = new Set();
  const r = await ingestWorkbook(buildWorkbookBuffer(), 'sample.xlsx');
  expect(r.ok).toBe(true);
});

describe('autopilot: no human in the loop', () => {
  it('outbound mail to reserved test domains is marked SIMULATED, never sent', async () => {
    const c = (await getLatestCampaign())!;
    expect(c.outbox.every((m) => m.delivery === 'SIMULATED')).toBe(true);
  });

  it('reads a creator email, judges it, replies and confirms, all on its own', async () => {
    receive('riya.kapoor@example.com', 'Re: [INV-001] Glowleaf Campaign Collaboration: Glow Serum Launch', 'Yes! ₹10000 works for me.\n\nOn Mon, 1 Dec 2026 at 10:00, Glowleaf <x@y.com> wrote:\n> old stuff');
    const r = await run();
    expect(r.routed).toBe(1);
    const c = (await getLatestCampaign())!;
    expect(inv(c, 'INV-001').status).toBe('CONFIRMED');
    expect(inv(c, 'INV-001').agreedFee).toBe(10000);
    const last = inv(c, 'INV-001').thread.at(-1)!;
    expect(last.direction).toBe('OUTBOUND_CREATOR');
    expect(last.subject.startsWith('[INV-001]')).toBe(true);
    expect(c.agentLog!.some((s) => s.phase === 'OBSERVE' && s.inviteId === 'INV-001')).toBe(true);
    expect(c.agentLog!.some((s) => s.phase === 'DECIDE' && /locked at ₹10000/.test(s.text))).toBe(true);
  });

  it('never processes the same email twice', async () => {
    receive('arjun.mehta@example.com', 'Re: [INV-002] Glowleaf', 'Could you do 9500?');
    await run();
    seen.clear(); // pretend Gmail lost the \Seen flag
    const r2 = await run();
    const c = (await getLatestCampaign())!;
    expect(inv(c, 'INV-002').thread.filter((m) => m.direction === 'INBOUND_CREATOR')).toHaveLength(1);
    expect(r2.routed).toBe(0);
  });

  it('answers the creator’s questions from policy while asking for confirmation', async () => {
    receive('sana.shaikh@example.com', 'Re: [INV-003] Glowleaf', 'Sounds lovely! When do you pay, and when will the product ship?');
    await run();
    const c = (await getLatestCampaign())!;
    const reply = inv(c, 'INV-003').thread.at(-1)!;
    expect(inv(c, 'INV-003').status).toBe('AWAITING_CLARIFICATION');
    expect(reply.body).toMatch(/within 15 days/);
    expect(reply.body).toMatch(/3 working days/);
    expect(reply.body).toContain('₹12000');
  });

  it('fires the reminder and then NO_RESPONSE by itself on the reply timer', async () => {
    const t0 = Date.now();
    await run(t0 + 30 * 60_000); // 30 min: too early
    let c = (await getLatestCampaign())!;
    expect(inv(c, 'INV-004').status).toBe('OUTREACH_SENT');
    await run(t0 + 61 * 60_000);
    c = (await getLatestCampaign())!;
    expect(inv(c, 'INV-004').status).toBe('REMINDER_SENT');
    expect(inv(c, 'INV-004').thread.at(-1)!.kind).toBe('REMINDER');
    await run(t0 + 130 * 60_000);
    c = (await getLatestCampaign())!;
    expect(inv(c, 'INV-004').status).toBe('NO_RESPONSE');
  });

  it('escalates, then acts on the manager’s emailed APPROVE without anyone opening the app', async () => {
    receive('kavya.iyer@example.com', 'Re: [INV-004] Glowleaf', 'I can do it but want category exclusivity fees.');
    await run();
    let c = (await getLatestCampaign())!;
    expect(inv(c, 'INV-004').status).toBe('ESCALATED');
    expect(c.outbox.some((m) => m.subject === 'ESCALATION [INV-004]' && m.to === 'manager@example.com')).toBe(true);
    receive('manager@example.com', 'Re: ESCALATION [INV-004]', 'Approve. Fine by me.');
    await run();
    c = (await getLatestCampaign())!;
    expect(inv(c, 'INV-004').status).toBe('CONFIRMED');
    expect(inv(c, 'INV-004').agreedFee).toBe(9000);
  });

  it('concludes the whole campaign and sends the summary with no human input', async () => {
    const t0 = Date.now();
    receive('riya.kapoor@example.com', 'Re: [INV-001] x', 'Yes, I accept ₹10,000.');
    receive('arjun.mehta@example.com', 'Re: [INV-002] x', 'Not interested, thanks.');
    receive('sana.shaikh@example.com', 'Re: [INV-003] x', 'I need 25k.');
    receive('kavya.iyer@example.com', 'Re: [INV-004] x', 'Want paid ad usage rights too.');
    receive('neha.bansal@example.com', 'Re: [INV-005] x', 'Please remove me from your list.');
    await run(t0);
    receive('sana.shaikh@example.com', 'Re: [INV-003] x', 'Okay, 16000 works for me.');
    await run(t0 + 1000);
    await run(t0 + 61 * 60_000); // INV-006 reminder
    await run(t0 + 125 * 60_000); // INV-006 no response
    const c = (await getLatestCampaign())!;
    expect(c.summaryText).toBe(
      ['INV-001 | CONFIRMED | 10000', 'INV-002 | DECLINED | -', 'INV-003 | CONFIRMED | 16000', 'INV-004 | ESCALATED | -', 'INV-005 | DECLINED | -', 'INV-006 | NO_RESPONSE | -'].join('\n'),
    );
    expect(c.summarySent).toBe(true);
    expect(c.outbox.filter((m) => m.subject === 'Creator outreach summary')).toHaveLength(1);
    expect(c.agentLog!.some((s) => s.phase === 'CONCLUDE' && /Creator outreach summary/.test(s.text))).toBe(true);
    // opted-out creator was never emailed again
    expect(inv(c, 'INV-005').thread.filter((m) => m.direction === 'OUTBOUND_CREATOR')).toHaveLength(1);
  });

  it('only asks the mailbox for mail from campaign contacts; other mail is never read', async () => {
    receive('newsletter@shop.com', 'Big sale', 'Buy now');
    const r = await run();
    expect(r.newMails).toBe(0);
    expect(seen.size).toBe(0);
    expect(askedFor).toContain('riya.kapoor@example.com');
    expect(askedFor).toContain('manager@example.com');
    expect(askedFor).not.toContain('newsletter@shop.com');
  });

  it('works when the manager is also the sending account', async () => {
    process.env.GMAIL_USER = 'manager@example.com'; // sender == manager, no password so still simulated
    try {
      receive('kavya.iyer@example.com', 'Re: [INV-004] x', 'Only with exclusivity, please.');
      await run();
      // our own escalation copy landing in the inbox must be ignored…
      receive('manager@example.com', 'ESCALATION [INV-004]', 'Manager review needed…');
      // …but the manager's reply from the same address is acted on
      receive('manager@example.com', 'Re: ESCALATION [INV-004]', 'REJECT');
      await run();
      const c = (await getLatestCampaign())!;
      expect(inv(c, 'INV-004').status).toBe('DECLINED');
    } finally {
      delete process.env.GMAIL_USER;
    }
  });
});

describe('autopilot units', () => {
  it('strips quoted history and signatures', () => {
    expect(stripQuoted('Sounds good!\n\nOn Tue, 2 Dec 2026, 09:12 Glowleaf <a@b.c> wrote:\n> Hi Riya')).toBe('Sounds good!');
    expect(stripQuoted('Deal.\n-- \nRiya | Skincare')).toBe('Deal.');
    expect(stripQuoted('Yes\n> quoted line')).toBe('Yes');
  });

  it('parses manager decisions', () => {
    expect(parseManagerDecision('APPROVE')).toBe('APPROVE');
    expect(parseManagerDecision('Yes go ahead')).toBe('APPROVE');
    expect(parseManagerDecision('Reject, too expensive')).toBe('REJECT');
    expect(parseManagerDecision('No.')).toBe('REJECT');
    expect(parseManagerDecision('let me think')).toBeNull();
  });

  it('routes by subject, by thread headers, and by sender', async () => {
    const c = (await getLatestCampaign())!;
    const base = { uid: 1, messageId: 'x', text: 'hi', references: [], date: '' };
    expect(routeMail({ ...base, from: 'riya.kapoor@example.com', subject: 'Re: [INV-001] hello' }, [c])?.inv.inviteId).toBe('INV-001');
    expect(routeMail({ ...base, from: 'manager@example.com', subject: 'Re: ESCALATION [INV-002]' }, [c])?.kind).toBe('MANAGER');
    expect(routeMail({ ...base, from: 'arjun.mehta@example.com', subject: 'quick question' }, [c])?.inv.inviteId).toBe('INV-002');
    expect(routeMail({ ...base, from: 'stranger@x.com', subject: 'Re: [INV-001]' }, [c])).toBeNull();
  });

  it('finds policy answers only for real questions', () => {
    expect(answersForQuestions('When will you pay me?').map((p) => p.topic)).toEqual(['payment']);
    expect(answersForQuestions('Yes I accept the fee.')).toEqual([]);
  });
});
