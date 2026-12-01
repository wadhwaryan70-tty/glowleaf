import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import os from 'os';
import path from 'path';

process.env.GLOWLEAF_STORE_PATH = path.join(os.tmpdir(), `glowleaf-gemini-${process.pid}.json`);

import { ingestWorkbook, applyEvent } from '@/lib/engine';
import { buildWorkbookBuffer } from '@/lib/template';
import { resetStore } from '@/lib/store';
import { aiProvider } from '@/lib/pipeline/5-ai-engine';

type Body = { contents: { role: string; parts: Record<string, unknown>[] }[]; tools?: unknown[] };
const calls: Body[] = [];

/** Fake Gemini: judge turn 1 → lookup_policy, turn 2 → submit_judgement; writer → text. */
function fakeGemini(judgement: Record<string, unknown>, draft: (prompt: string) => string) {
  return vi.fn(async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as Body;
    calls.push(body);
    expect(url).toContain('generativelanguage.googleapis.com');
    let parts: Record<string, unknown>[];
    if (body.tools) {
      const hadTool = body.contents.some((c) => c.parts.some((p) => p.functionResponse));
      parts = hadTool
        ? [{ functionCall: { name: 'submit_judgement', args: judgement } }]
        : [{ functionCall: { name: 'lookup_policy', args: { topic: 'payment timing' } } }];
    } else {
      parts = [{ text: draft(String(body.contents[0].parts[0].text)) }];
    }
    return new Response(JSON.stringify({ candidates: [{ content: { role: 'model', parts } }] }), { status: 200 });
  });
}

beforeEach(async () => {
  process.env.GEMINI_API_KEY = 'test-key';
  delete process.env.GLOWLEAF_DISABLE_AI;
  delete process.env.ANTHROPIC_API_KEY;
  calls.length = 0;
  await resetStore();
  await ingestWorkbook(buildWorkbookBuffer(), 'sample.xlsx');
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.GEMINI_API_KEY;
});

describe('Gemini agent (free tier)', () => {
  it('is selected when only GEMINI_API_KEY is set', () => {
    expect(aiProvider()).toBe('gemini');
  });

  it('runs the tool loop, then writes a tailored reply that passes the post-check', async () => {
    vi.stubGlobal(
      'fetch',
      fakeGemini(
        { intent: 'ACCEPT', proposedFee: null, explicitFeeConfirmed: false, outOfScopeDetails: null, reasoning: 'Keen but asked about payment first.' },
        () => 'Hi Riya,\n\nLovely to hear from you! We pay by bank transfer within 15 days of your post going live. Could you confirm the fee of ₹10000 for 1 Reel and 2 Stories?\n\nWarmly,\nGlowleaf Creator Partnerships\nMumbai',
      ),
    );
    const r = await applyEvent({ type: 'REPLY', inviteId: 'INV-001', message: 'Sounds fun! When do you pay?' });
    expect(r.ok).toBe(true);
    expect(r.invitation!.status).toBe('AWAITING_CLARIFICATION');
    expect(r.invitation!.lastAiClassification!.source).toBe('llm');
    const sent = r.emailsSent.find((m) => m.direction === 'OUTBOUND_CREATOR')!;
    expect(sent.body).toMatch(/Lovely to hear from you/);
    expect(sent.subject.startsWith('[INV-001]')).toBe(true);
    // tool result was fed back to the model
    expect(calls.some((c) => c.contents.some((x) => x.parts.some((p) => p.functionResponse)))).toBe(true);
    const log = r.campaign!.agentLog!.map((s) => `${s.phase}: ${s.text}`).join('\n');
    expect(log).toMatch(/RESEARCH: Looked up policy "payment timing"/);
    expect(log).toMatch(/JUDGE: Agent: ACCEPT/);
    expect(log).toMatch(/Agent wrote the email in [0-9.]+s; post-check passed/);
  });

  it('rejects a draft that breaks the fee rule, makes the agent rewrite, and keeps the deal within max', async () => {
    let n = 0;
    vi.stubGlobal(
      'fetch',
      fakeGemini(
        { intent: 'COUNTER_OFFER', proposedFee: 20000, explicitFeeConfirmed: false, outOfScopeDetails: null, reasoning: 'Asks for 20k.' },
        () =>
          ++n === 1
            ? 'Hi Riya, we can stretch to ₹20000 for you! Warmly, Glowleaf Creator Partnerships'
            : 'Hi Riya,\n\nThank you! ₹14000 is our maximum approved rate for this campaign. If that works, reply to confirm.\n\nWarmly,\nGlowleaf Creator Partnerships\nMumbai',
      ),
    );
    const r = await applyEvent({ type: 'REPLY', inviteId: 'INV-001', message: 'I need ₹20,000.' });
    expect(r.invitation!.currentOfferedFee).toBe(14000);
    const sent = r.emailsSent.find((m) => m.direction === 'OUTBOUND_CREATOR')!;
    expect(sent.body).toContain('₹14000');
    expect(sent.body).not.toContain('20000');
    expect(r.campaign!.agentLog!.some((s) => s.phase === 'CHECK' && /above the approved maximum/.test(s.text))).toBe(true);
  });

  it('falls back to the rule engine if Gemini is down', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":{"message":"quota"}}', { status: 429 })));
    const r = await applyEvent({ type: 'REPLY', inviteId: 'INV-001', message: 'Yes, I accept ₹10000.' });
    expect(r.invitation!.status).toBe('CONFIRMED');
    expect(r.invitation!.lastAiClassification!.source).toBe('rules');
  });

  it('rule safety net still wins on opt-out even if the model misreads it', async () => {
    vi.stubGlobal(
      'fetch',
      fakeGemini({ intent: 'ACCEPT', proposedFee: null, explicitFeeConfirmed: true, outOfScopeDetails: null, reasoning: 'misread' }, () => 'x'),
    );
    const r = await applyEvent({ type: 'REPLY', inviteId: 'INV-002', message: 'Stop emailing me please.' });
    expect(r.invitation!.status).toBe('DECLINED');
    expect(r.invitation!.doNotContact).toBe(true);
  });
});
