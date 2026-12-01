import { beforeEach, describe, expect, it } from 'vitest';
import os from 'os';
import path from 'path';

process.env.GLOWLEAF_STORE_PATH = path.join(os.tmpdir(), `glowleaf-test-${process.pid}.json`);
process.env.GLOWLEAF_DISABLE_AI = '1';

import { POST as uploadPOST } from '@/app/api/campaign/upload/route';
import { POST as eventPOST } from '@/app/api/campaign/event/route';
import { GET as latestGET } from '@/app/api/campaign/latest/route';
import { GET as templateGET } from '@/app/api/campaign/template/route';
import { buildWorkbookBuffer, SAMPLE_CREATORS, SAMPLE_INVITATIONS } from '@/lib/template';
import { parseWorkbook, parseFee } from '@/lib/pipeline/2-input-parser';
import { extractFees, classifyWithRules } from '@/lib/pipeline/5-ai-engine';
import { buildContext } from '@/lib/pipeline/3-context';
import { normalizeEvent } from '@/lib/pipeline/1-trigger';
import { resetStore } from '@/lib/store';
import type { CampaignState, InvitationState } from '@/lib/types';
import * as XLSX from 'xlsx';

// ---------------------------------------------------------------- helpers

const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x));

async function upload(buf: Buffer | Uint8Array, name = 'roster.xlsx') {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(buf)]), name);
  const res = await uploadPOST(new Request('http://x/api/campaign/upload', { method: 'POST', body: form }));
  return { status: res.status, json: await res.json() };
}

async function event(body: Record<string, unknown>) {
  const res = await eventPOST(
    new Request('http://x/api/campaign/event', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, json: await res.json() };
}

const reply = (inviteId: string, message: string) => event({ type: 'REPLY', inviteId, message });
const timeout = (inviteId: string) => event({ type: 'TIMEOUT', inviteId });

async function latest(): Promise<CampaignState> {
  const res = await latestGET(new Request('http://x/api/campaign/latest'));
  return (await res.json()).campaign;
}

function inv(c: CampaignState, id: string): InvitationState {
  return c.invitations.find((i) => i.inviteId === id)!;
}

// Official one-row template format.
const officialBuf = () =>
  buildWorkbookBuffer(
    [
      ['creator_id', 'name', 'email', 'niche', 'standard_fee', 'max_fee'],
      ['C001', 'Riya Kapoor', 'riya.kapoor@example.com', 'Skincare', 10000, 14000],
    ],
    [
      ['invite_id', 'creator_id', 'campaign', 'deliverables', 'post_deadline', 'manager_email'],
      ['INV-001', 'C001', 'Glow Serum Launch', '1 Reel and 2 Stories', '2026-12-15', 'manager@example.com'],
    ],
  );

beforeEach(async () => { await resetStore(); });

// ---------------------------------------------------------------- 1. Valid upload

describe('valid upload', () => {
  it('accepts the official template format and sends one [INV-XXX] outreach per row at standard fee', async () => {
    const { status, json } = await upload(officialBuf());
    expect(status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.emailsSent).toBe(1);
    const email = json.outbox[0];
    expect(email.to).toBe('riya.kapoor@example.com');
    expect(email.subject.startsWith('[INV-001]')).toBe(true);
    expect(email.body).toContain('₹10000');
    expect(email.body).toContain('1 Reel and 2 Stories');
    expect(email.body).toContain('2026-12-15');
    expect(json.campaign.invitations[0].status).toBe('OUTREACH_SENT');
    expect(json.campaign.invitations[0].currentOfferedFee).toBe(10000);
  });

  it('sends an outreach for every row of the 6-creator sample', async () => {
    const { json } = await upload(buildWorkbookBuffer());
    expect(json.emailsSent).toBe(6);
    json.outbox.forEach((e: { subject: string }, i: number) =>
      expect(e.subject.startsWith(`[INV-00${i + 1}]`)).toBe(true),
    );
  });

  it('tolerates header aliases, renamed sheets, currency formats and Excel dates', async () => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([
        ['Creator ID', 'Creator Name', 'Email', 'Niche', 'Standard Fee (INR)', 'Maximum Fee'],
        ['C9', 'Test Person', 'test@example.com', 'Skin', '₹12,000', '15k'],
      ]),
      'Roster',
    );
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([
        ['Invite ID', 'Creator', 'Campaign', 'Product', 'Deliverables', 'Deadline', 'Manager'],
        ['INV-900', 'C9', 'Winter Barrier', 'Ceramide Cream', '1 Reel', new Date(Date.UTC(2026, 11, 20, 12)), 'boss@example.com'],
      ]),
      'Brief',
    );
    const { status, json } = await upload(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
    expect(status).toBe(200);
    const i = json.campaign.invitations[0];
    expect(i.standardFee).toBe(12000);
    expect(i.maxFee).toBe(15000);
    expect(i.postingDeadline).toBe('2026-12-20');
    expect(json.outbox[0].subject).toBe('[INV-900] Glowleaf Campaign Collaboration: Winter Barrier (Ceramide Cream)');
  });

  it('accepts a JSON upload of creators and invitations', async () => {
    const res = await uploadPOST(
      new Request('http://x/api/campaign/upload', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ creators: SAMPLE_CREATORS, invitations: SAMPLE_INVITATIONS }),
      }),
    );
    expect(res.status).toBe(200);
    expect((await res.json()).emailsSent).toBe(6);
  });

  it('serves a downloadable sample template that parses cleanly', async () => {
    const res = await templateGET();
    expect(res.headers.get('content-type')).toContain('spreadsheetml');
    const parsed = parseWorkbook(new Uint8Array(await res.arrayBuffer()));
    expect(parsed.ok).toBe(true);
    expect(parsed.invitations).toHaveLength(6);
  });
});

// ---------------------------------------------------------------- 2. Malformed inputs

describe('fail-fast validation (HTTP 400, zero emails)', () => {
  const creators = () => clone(SAMPLE_CREATORS.slice(0, 3));
  const invites = () => clone(SAMPLE_INVITATIONS.slice(0, 3));

  async function expectRejected(buf: Buffer | Uint8Array, match: RegExp, name?: string) {
    const { status, json } = await upload(buf, name);
    expect(status).toBe(400);
    expect(json.ok).toBe(false);
    expect(json.emailsSent).toBe(0);
    expect(json.outbox).toHaveLength(0);
    expect(json.errors.join('\n')).toMatch(match);
    expect(await latest()).toBeNull(); // no campaign state was created
  }

  it('rejects a workbook missing the second sheet', async () => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(creators()), 'Creators');
    await expectRejected(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), /2 sheets/);
  });

  it('rejects an invitation that references a non-existent creator', async () => {
    const i = invites();
    i[2][1] = 'CR-999';
    await expectRejected(buildWorkbookBuffer(creators(), i), /Row 2 \(INV-002\): Creator 'CR-999' does not exist/);
  });

  it('rejects a creator with a missing email', async () => {
    const c = creators();
    c[1][2] = '';
    await expectRejected(buildWorkbookBuffer(c, invites()), /blank email/);
  });

  it('rejects a creator with an invalid email', async () => {
    const c = creators();
    c[1][2] = 'riya.at.example';
    await expectRejected(buildWorkbookBuffer(c, invites()), /invalid email/);
  });

  it('rejects a missing or invalid manager email', async () => {
    const i = invites();
    i[1][5] = '';
    i[2][5] = 'manager@';
    await expectRejected(buildWorkbookBuffer(creators(), i), /manager_email is blank[\s\S]*not a valid email/);
  });

  it('rejects standard fee greater than max fee', async () => {
    const c = creators();
    c[1][4] = 20000;
    await expectRejected(buildWorkbookBuffer(c, invites()), /standard_fee \(20000\) greater than max_fee \(14000\)/);
  });

  it('rejects non-numeric / zero fees', async () => {
    const c = creators();
    c[1][4] = 'abc';
    c[2][5] = 0;
    await expectRejected(buildWorkbookBuffer(c, invites()), /non-numeric standard_fee[\s\S]*max_fee of 0/);
  });

  it('rejects duplicate invite IDs', async () => {
    const i = invites();
    i[2][0] = 'INV-001';
    await expectRejected(buildWorkbookBuffer(creators(), i), /duplicate invite_id/);
  });

  it('rejects blank brief fields', async () => {
    const i = invites();
    i[1][3] = '';
    i[1][4] = '';
    await expectRejected(buildWorkbookBuffer(creators(), i), /deliverables is blank[\s\S]*post_deadline is blank/);
  });

  it('rejects an invitations sheet with no rows', async () => {
    await expectRejected(buildWorkbookBuffer(creators(), [invites()[0]]), /no data rows/);
  });

  it('rejects missing required columns', async () => {
    const c = creators().map((r) => r.slice(0, 5)); // drop max_fee
    await expectRejected(buildWorkbookBuffer(c, invites()), /missing required column\(s\): max_fee/);
  });

  it('rejects empty and non-spreadsheet files', async () => {
    await expectRejected(Buffer.alloc(0), /empty/);
    await expectRejected(Buffer.from('hello world'), /not an Excel workbook/, 'notes.txt');
  });

  it('reports every error at once', async () => {
    const c = creators();
    c[1][2] = 'bad';
    const i = invites();
    i[2][1] = 'NOPE';
    i[1][5] = 'x';
    const { json } = await upload(buildWorkbookBuffer(c, i));
    expect(json.errors.length).toBeGreaterThanOrEqual(3);
  });
});

// ---------------------------------------------------------------- 3. Fee negotiation

describe('fee negotiation boundaries', () => {
  beforeEach(async () => {
    await upload(officialBuf()); // INV-001: std 10000, max 14000
  });

  it('explicit acceptance of the standard fee → CONFIRMED at standard fee', async () => {
    const { json } = await reply('INV-001', 'Yes, I accept the ₹10,000 fee. Happy to do it!');
    expect(json.status).toBe('CONFIRMED');
    expect(json.invitation.agreedFee).toBe(10000);
    expect(json.emailsSent[0].subject.startsWith('[INV-001]')).toBe(true);
    expect(json.emailsSent[0].body).toContain('₹10000');
  });

  it('"Sounds great!" without a fee → AWAITING_CLARIFICATION, not confirmed', async () => {
    const { json } = await reply('INV-001', "Sounds great, I'd love to collaborate!");
    expect(json.status).toBe('AWAITING_CLARIFICATION');
    expect(json.invitation.agreedFee).toBeNull();
    expect(json.invitation.clarificationCount).toBe(1);
    expect(json.emailsSent[0].body).toContain('₹10000');
  });

  it('a plain "Yes, confirmed" after the clarification ask → CONFIRMED', async () => {
    await reply('INV-001', 'Sounds great!');
    const { json } = await reply('INV-001', 'Yes, confirmed.');
    expect(json.status).toBe('CONFIRMED');
    expect(json.invitation.agreedFee).toBe(10000);
  });

  it('counter within max → immediately CONFIRMED at the counter amount', async () => {
    const { json } = await reply('INV-001', 'Could you do ₹12,500 instead?');
    expect(json.status).toBe('CONFIRMED');
    expect(json.invitation.agreedFee).toBe(12500);
    expect(json.emailsSent[0].body).toContain('₹12500');
  });

  it('counter exactly at max → CONFIRMED', async () => {
    const { json } = await reply('INV-001', 'My rate is 14k.');
    expect(json.status).toBe('CONFIRMED');
    expect(json.invitation.agreedFee).toBe(14000);
  });

  it('counter above max → one counter at max fee, never higher', async () => {
    const { json } = await reply('INV-001', 'I have 80k followers and another brand offered more, I need Rs. 18,000.');
    expect(json.status).toBe('OUTREACH_SENT');
    expect(json.invitation.counterCount).toBe(1);
    expect(json.invitation.currentOfferedFee).toBe(14000);
    expect(json.emailsSent).toHaveLength(1);
    expect(json.emailsSent[0].body).toContain('₹14000');
    expect(json.emailsSent[0].body).not.toContain('18000');
  });

  it('accepting the max-fee counter → CONFIRMED at max', async () => {
    await reply('INV-001', 'I need 20000.');
    const { json } = await reply('INV-001', 'Okay, 14000 works for me.');
    expect(json.status).toBe('CONFIRMED');
    expect(json.invitation.agreedFee).toBe(14000);
  });

  it('second counter above max → DECLINED, fee never exceeds max', async () => {
    await reply('INV-001', 'I need 20000.');
    const { json } = await reply('INV-001', 'Sorry, 17,500 is my lowest.');
    expect(json.status).toBe('DECLINED');
    expect(json.invitation.agreedFee).toBeNull();
    const c = await latest();
    c.outbox.forEach((e) => extractFees(e.body).forEach((f) => expect(f).toBeLessThanOrEqual(14000)));
  });

  it('counter without a figure → asks once for the exact figure', async () => {
    const { json } = await reply('INV-001', 'Can you increase the fee a bit?');
    expect(json.status).toBe('AWAITING_CLARIFICATION');
    expect(json.emailsSent[0].body).toMatch(/exact fee/);
  });
});

// ---------------------------------------------------------------- 4. Exceptions & edge cases

describe('exception flows', () => {
  beforeEach(async () => {
    await upload(buildWorkbookBuffer());
  });

  it('exclusivity / paid ad rights → ESCALATED with ESCALATION [INV-XXX]; nothing sent to creator', async () => {
    const { json } = await reply('INV-002', 'Happy at ₹8,000 but I want category exclusivity fees and paid ad usage rights included.');
    expect(json.status).toBe('ESCALATED');
    expect(json.emailsSent).toHaveLength(1);
    const e = json.emailsSent[0];
    expect(e.subject).toBe('ESCALATION [INV-002]');
    expect(e.to).toBe('manager@example.com');
    expect(e.body).toContain('Arjun Mehta');
    expect(e.body).toContain('C002');
    expect(e.body).toContain('category exclusivity');
    expect(e.body).toMatch(/₹8000 \/ max approved ₹11000/);
    expect(json.invitation.agreedFee).toBeNull();
    expect(json.emailsSent.some((m: { direction: string }) => m.direction === 'OUTBOUND_CREATOR')).toBe(false);
  });

  it('whitelisting and boosting are escalated too', async () => {
    expect((await reply('INV-003', 'Can we whitelist my handle?')).json.status).toBe('ESCALATED');
    expect((await reply('INV-004', 'Will you boost the reel?')).json.status).toBe('ESCALATED');
  });

  it('manager approve / reject resolves an escalation (human review gate)', async () => {
    await reply('INV-002', 'I need exclusivity terms.');
    await reply('INV-003', 'Want usage rights for 6 months.');
    const a = await event({ type: 'MANAGER_RESOLVE', inviteId: 'INV-002', decision: 'APPROVE' });
    expect(a.json.status).toBe('CONFIRMED');
    expect(a.json.invitation.agreedFee).toBe(8000);
    const r = await event({ type: 'MANAGER_RESOLVE', inviteId: 'INV-003', decision: 'REJECT' });
    expect(r.json.status).toBe('DECLINED');
  });

  it('unclear reply twice → DECLINED', async () => {
    const first = await reply('INV-001', 'hmm what is this about');
    expect(first.json.status).toBe('AWAITING_CLARIFICATION');
    const second = await reply('INV-001', 'asdf qwerty');
    expect(second.json.status).toBe('DECLINED');
    expect(second.json.emailsSent[0].subject.startsWith('[INV-001]')).toBe(true);
  });

  it('timeout twice → NO_RESPONSE, then no more emails', async () => {
    const t1 = await timeout('INV-005');
    expect(t1.json.status).toBe('REMINDER_SENT');
    expect(t1.json.emailsSent).toHaveLength(1);
    expect(t1.json.emailsSent[0].body).toContain('₹7000');
    const t2 = await timeout('INV-005');
    expect(t2.json.status).toBe('NO_RESPONSE');
    expect(t2.json.emailsSent).toHaveLength(0);
    const t3 = await timeout('INV-005');
    expect(t3.json.emailsSent).toHaveLength(0);
    const r = await reply('INV-005', 'Sorry, yes I accept ₹7000');
    expect(r.json.status).toBe('NO_RESPONSE');
    expect(r.json.emailsSent).toHaveLength(0);
  });

  it('opt-out → DECLINED + doNotContact; later timeouts and replies send nothing', async () => {
    const o = await reply('INV-006', 'Please stop emailing me. Remove me from your list.');
    expect(o.json.status).toBe('DECLINED');
    expect(o.json.invitation.doNotContact).toBe(true);
    expect(o.json.emailsSent).toHaveLength(0);
    expect((await timeout('INV-006')).json.emailsSent).toHaveLength(0);
    expect((await reply('INV-006', 'hello?')).json.emailsSent).toHaveLength(0);
  });

  it('plain decline → DECLINED with a polite acknowledgement', async () => {
    const { json } = await reply('INV-001', "Not interested, can't take this up right now.");
    expect(json.status).toBe('DECLINED');
    expect(json.emailsSent).toHaveLength(1);
    expect(json.emailsSent[0].subject.startsWith('[INV-001]')).toBe(true);
  });

  it('API errors are clean 4xx, never crashes', async () => {
    expect((await event({ type: 'REPLY', inviteId: 'INV-404', message: 'yes' })).status).toBe(404);
    expect((await event({ type: 'REPLY', inviteId: 'INV-001', message: '   ' })).status).toBe(400);
    expect((await event({ type: 'DANCE', inviteId: 'INV-001' })).status).toBe(400);
    expect((await event({ inviteId: 'INV-001' })).status).toBe(400);
    const bad = await eventPOST(new Request('http://x', { method: 'POST', body: 'not json' }));
    expect(bad.status).toBe(400);
  });

  it('no campaign loaded → 404', async () => {
    await resetStore();
    expect((await timeout('INV-001')).status).toBe(404);
  });
});

// ---------------------------------------------------------------- 5. Summary

describe('consolidated summary', () => {
  it('is sent once every invitation is terminal, with exact pipe lines in input order', async () => {
    await upload(buildWorkbookBuffer());
    await reply('INV-001', 'Yes, I accept ₹10,000.'); // CONFIRMED 10000
    await reply('INV-002', 'Not interested.'); // DECLINED
    await timeout('INV-003');
    let c = await latest();
    expect(c.summarySent).toBe(false);
    expect(c.outbox.some((e) => e.subject === 'Creator outreach summary')).toBe(false);
    await timeout('INV-003'); // NO_RESPONSE
    await reply('INV-004', 'I want exclusivity in skincare.'); // ESCALATED
    await reply('INV-005', 'Could you do 9,000?'); // CONFIRMED 9000 (max 9500)
    await reply('INV-006', 'Unsubscribe'); // DECLINED
    c = await latest();
    const expected = [
      'INV-001 | CONFIRMED | 10000',
      'INV-002 | DECLINED | -',
      'INV-003 | NO_RESPONSE | -',
      'INV-004 | ESCALATED | -',
      'INV-005 | CONFIRMED | 9000',
      'INV-006 | DECLINED | -',
    ].join('\n');
    expect(c.summaryText).toBe(expected);
    expect(c.summarySent).toBe(true);
    const summaries = c.outbox.filter((e) => e.subject === 'Creator outreach summary');
    expect(summaries).toHaveLength(1);
    expect(summaries[0].to).toBe('manager@example.com');
    expect(summaries[0].body).toBe(expected);
  });

  it('every creator email carries the [INV-XXX] prefix', async () => {
    await upload(buildWorkbookBuffer());
    await reply('INV-001', 'Sounds lovely!');
    await reply('INV-002', 'I need 30k');
    await timeout('INV-003');
    const c = await latest();
    c.outbox
      .filter((e) => e.direction === 'OUTBOUND_CREATOR')
      .forEach((e) => expect(e.subject.startsWith(`[${e.inviteId}]`)).toBe(true));
  });

  it('cold instance: event with an echoed campaign still processes', async () => {
    const { json } = await upload(officialBuf());
    await resetStore();
    const r = await event({ type: 'REPLY', inviteId: 'INV-001', message: 'Yes, ₹10000 works', campaign: json.campaign });
    expect(r.status).toBe(200);
    expect(r.json.status).toBe('CONFIRMED');
    expect(r.json.summaryText).toBe('INV-001 | CONFIRMED | 10000');
  });
});

// ---------------------------------------------------------------- unit: parsing & classifier

describe('units', () => {
  it('parses fee formats', () => {
    expect(parseFee('₹15,000')).toBe(15000);
    expect(parseFee('INR 15000')).toBe(15000);
    expect(parseFee('15k')).toBe(15000);
    expect(parseFee('Rs. 14,500')).toBe(14500);
    expect(parseFee('')).toBeNaN();
    expect(extractFees('I can do it for 15k')).toEqual([15000]);
    expect(extractFees('Rs. 14500 please')).toEqual([14500]);
    expect(extractFees('₹15,000 for 2 reels by Dec 15 2026, I have 50,000 followers')).toEqual([15000]);
    expect(extractFees('How about 1.2 lakh?')).toEqual([120000]);
    expect(extractFees('re INV-001 deadline 2026-12-15')).toEqual([]);
  });

  it('normalises trigger events', () => {
    expect(normalizeEvent({ type: 'no_reply', invite_id: 'INV-1' })).toEqual({ ok: true, event: { type: 'TIMEOUT', inviteId: 'INV-1' } });
    expect(normalizeEvent({ inviteId: 'INV-1', message: 'hi' })).toMatchObject({ ok: true, event: { type: 'REPLY' } });
    expect(normalizeEvent({ type: 'MANAGER_RESOLVE', inviteId: 'INV-1' }).ok).toBe(false);
  });

  it('classifies common phrasings', async () => {
    await upload(officialBuf());
    const i = (await latest()).invitations[0];
    const ctx = (m: string) => buildContext(i, m);
    const c = (m: string) => classifyWithRules(m, ctx(m));
    expect(c("Don't email me again").intent).toBe('OPT_OUT');
    expect(c('No exclusivity needed, ₹10,000 is fine').intent).toBe('ACCEPT');
    expect(c('Deal!').explicitFeeConfirmed).toBe(true);
    expect(c('Sounds cool!').explicitFeeConfirmed).toBe(false);
    expect(c('I will pass on this one').intent).toBe('DECLINE');
    expect(c('Can you do 13000?')).toMatchObject({ intent: 'COUNTER_OFFER', proposedFee: 13000 });
    expect(c('Is the payment before or after posting?').intent).toBe('UNCLEAR');
  });
});
