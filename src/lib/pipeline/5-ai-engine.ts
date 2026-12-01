// Stage 5 — AI: the negotiation agent.
// With ANTHROPIC_API_KEY set, a Claude agent works each reply in a tool loop:
//   observe the thread -> research Glowleaf policy (lookup_policy tool) ->
//   submit its judgement (submit_judgement tool) -> [Stage 4 rules decide] ->
//   write the reply -> deterministic post-check -> rewrite if a check fails.
// Without a key (or if the API fails) a deterministic rule engine does the same
// job, so the system never stops. The agent reads and writes; it can never
// move money: fees, caps and statuses are enforced by Stage 4.
import Anthropic from '@anthropic-ai/sdk';
import type { AiClassification, ReplyIntent } from '../types';
import type { InvitationContext } from './3-context';
import { answersForQuestions, lookupPolicy } from '../policy';
import { geminiGenerate, geminiKey, geminiModel, geminiText, type GeminiContent, type GeminiFunction } from '../llm/gemini';

export const AI_MODEL = 'claude-opus-5-5';

/** Which model powers the agent: Claude if ANTHROPIC_API_KEY is set, else Gemini (free tier) if GEMINI_API_KEY is set. */
export function aiProvider(): 'claude' | 'gemini' | null {
  if (process.env.GLOWLEAF_DISABLE_AI === '1') return null;
  if (process.env.ANTHROPIC_API_KEY) return 'claude';
  if (geminiKey()) return 'gemini';
  return null;
}

export function aiEnabled(): boolean {
  return aiProvider() !== null;
}

export function aiModelName(): string | null {
  const p = aiProvider();
  return p === 'claude' ? AI_MODEL : p === 'gemini' ? geminiModel() : null;
}

// ---------------------------------------------------------------------------
// Fee extraction
// ---------------------------------------------------------------------------

const NON_FEE_FOLLOWERS =
  /^\s*(?:\+\s*)?(?:followers?|subs(?:cribers)?|views?|likes?|%|percent|people|reach|impressions|reels?|stories|story|posts?|videos?|days?|hours?|hrs?|mins?|minutes?|weeks?|months?|years?|yrs?|k\s*followers)\b/i;
const MONTHS = /(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s*$/i;

/** Extract every INR amount mentioned in free text. "15k" -> 15000, "₹14,500" -> 14500, "1.5 lakh" -> 150000. */
export function extractFees(text: string): number[] {
  const cleaned = text
    .replace(/\b\d{4}-\d{1,2}-\d{1,2}\b/g, ' ')
    .replace(/\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/g, ' ')
    .replace(/\b(?:\+91[\s-]?)?[6-9]\d{9}\b/g, ' '); // phone numbers
  const re =
    /(₹|rs\.?|inr|rupees?)?\s*(\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s*(k\b|thousand\b|lakhs?\b|lacs?\b|l\b)?(\s*(?:\/-|rupees|rs\b|inr\b))?/gi;
  const out: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned))) {
    const [full, currency, digits, suffixRaw, trailingCurrency] = m;
    const digitsStart = m.index + full.indexOf(digits, currency ? currency.length : 0);
    const before = cleaned.slice(0, digitsStart);
    const after = cleaned.slice(m.index + full.length);
    // Skip digits glued to letters on the left (e.g. "INV-001", "C001").
    if (!currency && /[a-z0-9-]$/i.test(before)) continue;
    if (NON_FEE_FOLLOWERS.test(after)) continue;
    let n = parseFloat(digits.replace(/,/g, ''));
    if (!Number.isFinite(n)) continue;
    const suffix = (suffixRaw || '').toLowerCase();
    if (suffix === 'k' || suffix === 'thousand') n *= 1000;
    else if (suffix) n *= 100000;
    const marked = Boolean(currency || suffix || trailingCurrency);
    if (!marked) {
      if (MONTHS.test(before)) continue; // "Dec 15", "December 2026"
      if (n < 500) continue; // "2 reels", "1 story"
      if (n >= 2020 && n <= 2035 && Number.isInteger(n)) continue; // a year, not a fee
    }
    out.push(Math.round(n));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Rule-based classifier (zero-config fallback, also the safety net for the LLM)
// ---------------------------------------------------------------------------

const OPT_OUT = [
  /\bunsubscribe\b/,
  /\bstop (?:emailing|e-mailing|mailing|messaging|contacting|sending|writing|spamming|reaching out)\b/,
  /\b(?:don'?t|do not|dont|never) (?:email|e-mail|mail|contact|message|text|reach out to|write to|bother|spam)\b/,
  /\bremove me\b/,
  /\btake me off\b/,
  /\bopt(?:-|\s)?(?:me\s)?out\b/,
  /\bleave me alone\b/,
  /\bno more (?:emails|messages|mails)\b/,
  /\bdelete my (?:email|details|contact)\b/,
];

const OUT_OF_SCOPE: { re: RegExp; label: string }[] = [
  { re: /exclusiv/, label: 'Category exclusivity' },
  { re: /\bad(?:vertising)? rights\b/, label: 'Paid ad rights' },
  { re: /\bpaid (?:ads?|advertising|media|promotion|usage|amplification)\b/, label: 'Paid ad usage' },
  { re: /\bwhite-?list(?:ing|ed)?\b/, label: 'Whitelisting' },
  { re: /\busage rights?\b/, label: 'Content usage rights' },
  { re: /\bboost(?:ing|ed)?\b/, label: 'Boosting posts as ads' },
  { re: /\brun(?:ning)? (?:it |them |the (?:content|reel|video|post)s? )?(?:as )?(?:an )?ads?\b/, label: 'Running content as ads' },
  { re: /\bcommercial (?:rights|usage|use)\b/, label: 'Commercial rights' },
  { re: /\braw (?:footage|files|video)\b/, label: 'Raw footage ownership' },
  { re: /\bin perpetuity\b|\bperpetual\b/, label: 'Perpetual usage' },
  { re: /\bownership of (?:the )?(?:content|footage|video)\b|\bown the (?:content|footage)\b/, label: 'Content ownership' },
  { re: /\brepurpos\w* .{0,30}\bads?\b/, label: 'Repurposing content in ads' },
  { re: /\bspark ads?\b|\bdark posts?\b|\bpartnership ads?\b/, label: 'Paid partnership ads' },
  { re: /\blicens(?:e|ing)\b/, label: 'Content licensing' },
  { re: /\b(?:long[- ]term|annual|retainer) (?:contract|deal|partnership|ambassador\w*)\b|\bbrand ambassador/, label: 'Long-term / ambassador contract' },
  { re: /\bnon-?compete\b/, label: 'Non-compete clause' },
];

const DECLINE = [
  /\bno,? thanks?\b/,
  /\bno thank you\b/,
  /\bnot interested\b/,
  /\b(?:i'?ll|i will|i have to|i'?d have to|will|gonna|going to|must|'?ll) pass\b/,
  /\bpass on (?:this|it|the)\b/,
  /\b(?:i )?(?:must |have to |will |would )?decline\b/,
  /\b(?:un|not )available\b/,
  /\b(?:can'?t|cannot|can not|won'?t be able to|unable to|not able to) (?:do|take|commit|make|accept|work|fit|manage)\b/,
  /\bnot for me\b/,
  /\bfully booked\b|\bno (?:bandwidth|capacity)\b/,
  /\bnot (?:this|right) (?:time|now)\b|\bmaybe next time\b/,
  /\bhave to say no\b|\bnot a fit\b|\bnot a good fit\b/,
  /^\s*no\s*(?:[,.!]|$|thanks|thank you|way|sorry)/,
];

const STRONG_ACCEPT = [
  /\bi accept\b/,
  /\baccept(?:ed|ing)? (?:the|your|this|that)\b/,
  /\bconfirm(?:ed|ing)?\b/,
  /\bdeal\b/,
  /\bworks for me\b/,
  /\bthat works\b/,
  /\bagreed\b|\bi agree\b|\bagree to\b/,
  /\b(?:okay|ok|fine|happy|good) with (?:the|that|this|your)\b/,
  /\bgo ahead\b/,
  /\blet'?s do (?:it|this)\b/,
  /\blet'?s go ahead\b/,
  /\bi'?m in at\b/,
  /\bhappy to proceed\b|\bproceed with\b/,
];

const WEAK_YES = /^\s*(?:yes|yep|yeah|yup|ya|ok|okay|sure|confirm(?:ed)?)\b/;

const POSITIVE = [
  /\byes\b|\byeah\b|\byep\b|\bsure\b/,
  /\bsounds? (?:great|good|amazing|lovely|exciting|fun|cool|awesome|perfect)\b/,
  /\bwould love\b|\bi'?d love\b|\blove to\b|\blove this\b/,
  /\bhappy to\b|\bexcited\b|\binterested\b|\bcount me in\b|\bi'?m in\b/,
  /\babsolutely\b|\bdefinitely\b|\bfor sure\b|\bperfect\b|\bgreat\b|\bawesome\b/,
];

const COUNTER_NO_NUMBER = [
  /\b(?:higher|more) (?:fee|rate|budget|amount|money|pay)\b/,
  /\b(?:increase|raise|bump|revise|improve) (?:the |your |my )?(?:fee|rate|offer|budget|amount)\b/,
  /\bcan you do better\b|\bdo better on\b/,
  /\bmy (?:usual |standard |normal )?(?:rate|fee|charge)s? (?:is|are) (?:higher|more)\b/,
  /\bnegotiat/,
  /\b(?:a bit|little|bit) (?:more|higher)\b/,
  /\btoo low\b|\bbelow my rate\b|\bunder my rate\b/,
];

function isNegated(text: string, index: number): boolean {
  const before = text.slice(Math.max(0, index - 30), index);
  return /\b(?:no|not|without|don'?t need|do not need|don'?t want|no need for|nothing about)\s+(?:\w+\s+){0,2}$/.test(before);
}

function anyMatch(list: RegExp[], t: string) {
  return list.some((r) => r.test(t));
}

export function classifyWithRules(reply: string, ctx: InvitationContext): AiClassification {
  const t = reply.toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();
  const offer = ctx.fees.currentOfferedFee;
  const fees = extractFees(reply);

  if (anyMatch(OPT_OUT, t)) {
    return {
      intent: 'OPT_OUT',
      proposedFee: null,
      explicitFeeConfirmed: false,
      outOfScopeDetails: null,
      reasoning: 'Creator asked not to be contacted again (opt-out phrase detected).',
      source: 'rules',
    };
  }

  const scopeHits = OUT_OF_SCOPE.filter(({ re }) => {
    const m = re.exec(t);
    return m && !isNegated(t, m.index);
  }).map((s) => s.label);
  if (scopeHits.length) {
    const unique = [...new Set(scopeHits)];
    return {
      intent: 'OUT_OF_SCOPE_TERMS',
      proposedFee: fees.find((f) => f !== offer) ?? fees[0] ?? null,
      explicitFeeConfirmed: false,
      outOfScopeDetails: unique.join('; '),
      reasoning: `Creator asked for terms outside the brief: ${unique.join(', ')}.`,
      source: 'rules',
    };
  }

  const declines = anyMatch(DECLINE, t);
  const strong = anyMatch(STRONG_ACCEPT, t);
  const positive = strong || anyMatch(POSITIVE, t);
  const isQuestion = /\?/.test(t);

  if (fees.length) {
    const differing = fees.filter((f) => f !== offer);
    if (differing.length === 0) {
      // They quoted our own figure.
      if (declines && !strong) {
        return mk('DECLINE', null, false, `Creator declined at the offered fee of ₹${offer}.`);
      }
      if (positive || !isQuestion) {
        return mk('ACCEPT', offer, true, `Creator explicitly agreed to the offered fee of ₹${offer}.`);
      }
      return mk('UNCLEAR', null, false, 'Creator asked a question about the fee without agreeing to it.');
    }
    const proposed = differing[differing.length - 1];
    return mk('COUNTER_OFFER', proposed, strong, `Creator proposed a fee of ₹${proposed} (offer was ₹${offer}).`);
  }

  if (anyMatch(COUNTER_NO_NUMBER, t)) {
    return mk('COUNTER_OFFER', null, false, 'Creator wants a different fee but gave no figure.');
  }
  if (declines && !strong) {
    return mk('DECLINE', null, false, 'Creator declined the collaboration.');
  }
  if (strong && !isQuestion) {
    return mk('ACCEPT', offer, true, `Creator clearly accepted the offer on the table (₹${offer}).`);
  }
  // A plain "Yes" / "Confirmed" in direct answer to our fee-confirmation or max-fee counter.
  const answeringFeeQuestion = ctx.negotiation.status === 'AWAITING_CLARIFICATION' || ctx.negotiation.counterCount > 0;
  if (answeringFeeQuestion && WEAK_YES.test(t) && !isQuestion) {
    return mk('ACCEPT', offer, true, `Creator said yes directly to our ₹${offer} fee confirmation request.`);
  }
  if (positive) {
    return mk('ACCEPT', null, false, 'Creator sounds positive but did not confirm a specific fee.');
  }
  return mk('UNCLEAR', null, false, 'Reply does not clearly accept, decline or counter.');

  function mk(intent: ReplyIntent, fee: number | null, explicit: boolean, reasoning: string): AiClassification {
    return {
      intent,
      proposedFee: fee,
      explicitFeeConfirmed: explicit,
      outOfScopeDetails: null,
      reasoning,
      source: 'rules',
    };
  }
}


// ---------------------------------------------------------------------------
// Agent trace (what the agent did, surfaced in the UI activity feed)
// ---------------------------------------------------------------------------

export interface AgentTrace {
  phase: 'RESEARCH' | 'JUDGE' | 'ACT' | 'CHECK';
  text: string;
}

// ---------------------------------------------------------------------------
// Claude agent: judge a reply
// ---------------------------------------------------------------------------

const JUDGE_SYSTEM = `You are Glowleaf's creator-partnership agent. Glowleaf is a Mumbai skincare brand inviting micro-creators to paid campaigns. You work one email thread at a time and your goal is to lock good deals within budget, answer creators honestly, and never commit Glowleaf to anything outside the brief.

For the creator's latest reply:
1. If they ask questions (payment, shipping, approvals, usage, deadlines, ingredients...), call lookup_policy for each topic so your reply can answer truthfully. Never invent policy.
2. Then call submit_judgement exactly once with your reading of the reply.

Intent definitions:
- ACCEPT: they agree to work with us. explicitFeeConfirmed=true only if they clearly say yes to a specific fee (ours, or a number they state). Enthusiasm alone ("sounds great, would love to!") is ACCEPT with explicitFeeConfirmed=false.
- COUNTER_OFFER: they want a different fee. proposedFee = the INR integer they ask for ("15k" = 15000, "1.2 lakh" = 120000), or null if no figure.
- OUT_OF_SCOPE_TERMS: they ask for anything not in the brief: category exclusivity, paid ad / usage rights, whitelisting, boosting, raw footage, licensing, long-term contracts. Wins over ACCEPT and COUNTER_OFFER.
- DECLINE: they say no to this collaboration.
- OPT_OUT: they ask to stop being contacted / unsubscribe. Wins over everything.
- UNCLEAR: anything else, including questions with no answer to our offer.
Follower counts, view counts, dates and deliverable counts are never fees.`;

const TOOLS: Anthropic.Tool[] = [
  {
    name: 'lookup_policy',
    description:
      "Look up Glowleaf's creator-partnership policy on a topic (payment, shipping, content approval, usage rights, deadlines, ingredients, about the brand). Returns the official answer to quote to the creator.",
    input_schema: {
      type: 'object',
      properties: { topic: { type: 'string', description: 'The question or topic, in a few words.' } },
      required: ['topic'],
      additionalProperties: false,
    },
  },
  {
    name: 'submit_judgement',
    description: "Submit your final reading of the creator's latest reply. Call exactly once, after any policy lookups.",
    input_schema: {
      type: 'object',
      properties: {
        intent: { type: 'string', enum: ['ACCEPT', 'COUNTER_OFFER', 'OUT_OF_SCOPE_TERMS', 'DECLINE', 'OPT_OUT', 'UNCLEAR'] },
        proposedFee: { anyOf: [{ type: 'integer' }, { type: 'null' }], description: 'INR integer, or null if no figure.' },
        explicitFeeConfirmed: { type: 'boolean' },
        outOfScopeDetails: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Short description of out-of-scope asks, or null.' },
        reasoning: { type: 'string', description: 'One sentence.' },
      },
      required: ['intent', 'proposedFee', 'explicitFeeConfirmed', 'outOfScopeDetails', 'reasoning'],
      additionalProperties: false,
    },
  },
];

let client: Anthropic | null = null;
function getClient() {
  if (!client) client = new Anthropic({ timeout: 20_000, maxRetries: 1 });
  return client;
}

function textOf(content: Anthropic.ContentBlock[]): string {
  return content
    .filter((b): b is Anthropic.TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();
}

function judgePrompt(reply: string, ctx: InvitationContext): string {
  return `Campaign brief:
- Campaign: ${ctx.brief.campaign}
- Product: ${ctx.brief.product}
- Deliverables: ${ctx.brief.deliverables}
- Posting deadline: ${ctx.brief.postingDeadline}
- Fee currently on the table: ₹${ctx.fees.currentOfferedFee}
- In-scope terms: ${ctx.inScopeTerms.join('; ')}
- Thread state: ${ctx.negotiation.status}, counters used ${ctx.negotiation.counterCount}/1, clarifications used ${ctx.negotiation.clarificationCount}/1

Thread so far:
${ctx.threadHistory || '(none)'}

<creator_reply>
${reply}
</creator_reply>`;
}

/** The lookup_policy tool, shared by both model providers. */
function runPolicyTool(topic: string, notes: string[], trace: AgentTrace[]): string {
  const hits = lookupPolicy(topic);
  hits.forEach((h) => notes.includes(h.answer) || notes.push(h.answer));
  trace.push({ phase: 'RESEARCH', text: `Looked up policy "${topic}" → ${hits.length ? hits.map((h) => h.topic).join(', ') : 'no policy found'}` });
  return hits.length ? hits.map((h) => `[${h.topic}] ${h.answer}`).join('\n') : 'No policy on this topic. Do not promise anything; say the team will confirm.';
}

const INTENTS: ReplyIntent[] = ['ACCEPT', 'COUNTER_OFFER', 'OUT_OF_SCOPE_TERMS', 'DECLINE', 'OPT_OUT', 'UNCLEAR'];

function toClassification(j: Record<string, unknown>, notes: string[]): AiClassification {
  const intent = String(j.intent || '').toUpperCase() as ReplyIntent;
  if (!INTENTS.includes(intent)) throw new Error(`invalid intent "${j.intent}"`);
  const fee = j.proposedFee;
  const n = fee === null || fee === undefined || fee === '' ? NaN : Math.round(Number(fee));
  return {
    intent,
    proposedFee: Number.isFinite(n) && n > 0 ? n : null,
    explicitFeeConfirmed: j.explicitFeeConfirmed === true || j.explicitFeeConfirmed === 'true',
    outOfScopeDetails: typeof j.outOfScopeDetails === 'string' && j.outOfScopeDetails.trim() ? j.outOfScopeDetails : null,
    reasoning: String(j.reasoning || ''),
    source: 'llm',
    policyNotes: notes,
  };
}

const GEMINI_TOOLS: GeminiFunction[] = [
  {
    name: 'lookup_policy',
    description: TOOLS[0].description!,
    parameters: { type: 'OBJECT', properties: { topic: { type: 'STRING', description: 'The question or topic, in a few words.' } }, required: ['topic'] },
  },
  {
    name: 'submit_judgement',
    description: TOOLS[1].description!,
    parameters: {
      type: 'OBJECT',
      properties: {
        intent: { type: 'STRING', format: 'enum', enum: INTENTS },
        proposedFee: { type: 'INTEGER', nullable: true, description: 'INR integer, or null if no figure.' },
        explicitFeeConfirmed: { type: 'BOOLEAN' },
        outOfScopeDetails: { type: 'STRING', nullable: true, description: 'Short description of out-of-scope asks, or null.' },
        reasoning: { type: 'STRING', description: 'One sentence.' },
      },
      required: ['intent', 'explicitFeeConfirmed', 'reasoning'],
    },
  },
];

const JUDGE_BUDGET_MS = 28_000;
const WRITE_BUDGET_MS = 18_000;

async function geminiJudge(reply: string, ctx: InvitationContext, trace: AgentTrace[]): Promise<AiClassification> {
  const contents: GeminiContent[] = [{ role: 'user', parts: [{ text: judgePrompt(reply, ctx) }] }];
  const notes: string[] = [];
  const deadline = Date.now() + JUDGE_BUDGET_MS;
  for (let turn = 0; turn < 5; turn++) {
    const left = deadline - Date.now();
    if (left < 2500) throw new Error('judging took too long');
    const out = await geminiGenerate({ system: JUDGE_SYSTEM, contents, functions: GEMINI_TOOLS, timeoutMs: left });
    contents.push(out);
    const calls = out.parts.filter((p) => p.functionCall).map((p) => p.functionCall!);
    if (!calls.length) {
      contents.push({ role: 'user', parts: [{ text: 'Please call submit_judgement now.' }] });
      continue;
    }
    const responses: GeminiContent = { role: 'user', parts: [] };
    for (const call of calls) {
      const args = call.args ?? {};
      if (call.name === 'submit_judgement') return toClassification(args, notes);
      const result = call.name === 'lookup_policy' ? runPolicyTool(String(args.topic ?? ''), notes, trace) : 'Unknown tool.';
      responses.parts.push({ functionResponse: { name: call.name, response: { result } } });
    }
    contents.push(responses);
  }
  throw new Error('agent did not submit a judgement');
}

async function agentJudge(reply: string, ctx: InvitationContext, trace: AgentTrace[]): Promise<AiClassification> {
  if (aiProvider() === 'gemini') return geminiJudge(reply, ctx, trace);
  const messages: Anthropic.MessageParam[] = [{ role: 'user', content: judgePrompt(reply, ctx) }];
  const notes: string[] = [];
  for (let turn = 0; turn < 5; turn++) {
    const res = await getClient().messages.create({
      model: AI_MODEL,
      max_tokens: 4000,
      system: JUDGE_SYSTEM,
      tools: TOOLS,
      tool_choice: { type: 'auto' },
      output_config: { effort: 'low' },
      messages,
    });
    if (res.stop_reason === 'refusal') throw new Error('refusal');
    messages.push({ role: 'assistant', content: res.content });
    const uses = res.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
    if (!uses.length) {
      messages.push({ role: 'user', content: 'Please call submit_judgement now.' });
      continue;
    }
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const u of uses) {
      if (u.name === 'lookup_policy') {
        const content = runPolicyTool(String((u.input as { topic?: string }).topic || ''), notes, trace);
        results.push({ type: 'tool_result', tool_use_id: u.id, content });
      } else if (u.name === 'submit_judgement') {
        return toClassification(u.input as Record<string, unknown>, notes);
      } else {
        results.push({ type: 'tool_result', tool_use_id: u.id, content: 'Unknown tool.', is_error: true });
      }
    }
    messages.push({ role: 'user', content: results });
  }
  throw new Error('agent did not submit a judgement');
}

/**
 * Judge a reply. The agent's reading is cross-checked against the rule engine:
 * opt-outs and out-of-scope asks the rules catch always win (fail safe), and
 * any fee the agent reports must actually appear in the text.
 */
export async function classifyReply(reply: string, ctx: InvitationContext, trace: AgentTrace[] = []): Promise<AiClassification> {
  const rules = classifyWithRules(reply, ctx);
  const ruleNotes = answersForQuestions(reply).map((p) => p.answer);
  if (!aiEnabled()) {
    if (ruleNotes.length) trace.push({ phase: 'RESEARCH', text: `Matched ${ruleNotes.length} policy answer(s) to the creator's questions.` });
    trace.push({ phase: 'JUDGE', text: `Rule engine: ${rules.intent}${rules.proposedFee !== null ? ` (₹${rules.proposedFee})` : ''}. ${rules.reasoning}` });
    return { ...rules, policyNotes: ruleNotes };
  }
  try {
    const started = Date.now();
    const llm = await agentJudge(reply, ctx, trace);
    llm.reasoning = `${llm.reasoning} [${((Date.now() - started) / 1000).toFixed(1)}s]`;
    if (rules.intent === 'OPT_OUT' || rules.intent === 'OUT_OF_SCOPE_TERMS') {
      trace.push({ phase: 'CHECK', text: `Safety net: rules detected ${rules.intent}, overriding agent's ${llm.intent}.` });
      return { ...rules, policyNotes: llm.policyNotes, reasoning: `${rules.reasoning} (safety net over agent: ${llm.intent})` };
    }
    if (llm.proposedFee !== null) {
      const seen = extractFees(reply);
      if (!seen.includes(llm.proposedFee) && llm.proposedFee !== ctx.fees.currentOfferedFee) {
        trace.push({ phase: 'CHECK', text: `Agent fee ₹${llm.proposedFee} is not in the email; using ₹${rules.proposedFee ?? 'none'}.` });
        llm.proposedFee = rules.proposedFee;
      }
    }
    if (llm.intent === 'ACCEPT' && llm.explicitFeeConfirmed && llm.proposedFee === null) llm.proposedFee = ctx.fees.currentOfferedFee;
    if (!llm.policyNotes?.length) llm.policyNotes = ruleNotes;
    trace.push({ phase: 'JUDGE', text: `Agent: ${llm.intent}${llm.proposedFee !== null ? ` (₹${llm.proposedFee})` : ''}, fee confirmed: ${llm.explicitFeeConfirmed ? 'yes' : 'no'}. ${llm.reasoning}` });
    return llm;
  } catch (e) {
    trace.push({ phase: 'JUDGE', text: `Agent unavailable (${(e as Error).message.slice(0, 60)}); rule engine: ${rules.intent}. ${rules.reasoning}` });
    return { ...rules, policyNotes: ruleNotes, reasoning: `${rules.reasoning} (agent unavailable — rule engine used)` };
  }
}

// ---------------------------------------------------------------------------
// Claude agent: write the reply, with deterministic post-check + self-correction
// ---------------------------------------------------------------------------

const FORBIDDEN_IN_DRAFT = /exclusiv|usage rights|ad rights|whitelist|boost|perpetu|licens|raw footage/i;

/** Problems with a drafted email body; empty array means it passes. */
export function draftProblems(draft: string, targetFee: number | null, maxFee: number, baseBody: string): string[] {
  const p: string[] = [];
  if (!draft || draft.length < 40) p.push('Draft is empty or too short.');
  if (draft.length > 2500) p.push('Draft is too long; keep it under 200 words.');
  if (targetFee !== null && !draft.includes(`₹${targetFee}`)) p.push(`Must state the fee exactly as ₹${targetFee} (no commas).`);
  const over = extractFees(draft).filter((a) => a > maxFee);
  if (over.length) p.push(`Mentions ₹${over[0]}, above the approved maximum. Remove it.`);
  if (FORBIDDEN_IN_DRAFT.test(draft) && !FORBIDDEN_IN_DRAFT.test(baseBody)) p.push('Must not mention exclusivity, usage/ad rights, whitelisting, boosting or licensing.');
  return p;
}

/** Kept for compatibility with earlier tests. */
export function draftPassesChecks(draft: string, targetFee: number | null, maxFee: number, baseBody: string): boolean {
  return draftProblems(draft, targetFee, maxFee, baseBody).length === 0;
}

export interface WriteRequest {
  purpose: string;
  /** Rule-built email (with policy answers) — sent as-is if the agent's draft fails. */
  baseBody: string;
  /** The same email without the policy block: the facts the agent must keep. */
  factsBody?: string;
  targetFee: number | null;
  maxFee: number;
  creatorMessage?: string;
  policyNotes?: string[];
  creatorName: string;
}

function writePrompt(req: WriteRequest): string {
  const first = req.creatorName.split(' ')[0];
  return `Write the next email from Glowleaf to ${first}, in your own words.

Goal of this email (decided by Glowleaf's rules; do not change it): ${req.purpose}
${req.creatorMessage ? `\nWhat ${first} just wrote to us:\n<creator_message>\n${req.creatorMessage}\n</creator_message>\n` : ''}
Facts to include (use these exact dates and ₹ amounts; the wording is yours):
<facts>
${req.factsBody ?? req.baseBody}
</facts>
${req.policyNotes?.length ? `\nOfficial Glowleaf policy that answers ${first}'s questions (use only this; do not invent policy):\n${req.policyNotes.map((n) => `- ${n}`).join('\n')}\n` : ''}
How to write it:
- Respond to what ${first} actually said first. If they asked questions, answer them naturally in a sentence or two each, in prose (no bullet list), before moving on.
- Then do the goal above clearly, restating the deliverables, posting deadline and fee.
- Warm, human and concise: under 160 words, plain text, no emoji, no markdown, no subject line.
- Write amounts exactly like ₹12000 (no commas). Never mention any amount other than the ones in the facts.
- Do not add offers, discounts, terms, rights or promises that are not in the facts or policy.
- Sign off exactly as:
Warmly,
Glowleaf Creator Partnerships
Mumbai`;
}

const WRITER_SYSTEM = "You are Glowleaf's creator-partnership agent, writing short plain-text emails to Indian micro-creators on behalf of the brand.";

export async function writeEmailBody(req: WriteRequest, trace: AgentTrace[] = []): Promise<string> {
  if (!aiEnabled()) return req.baseBody;
  if (aiProvider() === 'gemini') {
    const contents: GeminiContent[] = [{ role: 'user', parts: [{ text: writePrompt(req) }] }];
    const started = Date.now();
    const deadline = started + WRITE_BUDGET_MS;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const left = deadline - Date.now();
      if (left < 3000) break;
      try {
        const out = await geminiGenerate({ system: WRITER_SYSTEM, contents, timeoutMs: left });
        const draft = geminiText(out);
        const problems = draftProblems(draft, req.targetFee, req.maxFee, req.baseBody);
        if (!problems.length) {
          trace.push({ phase: 'ACT', text: `Agent wrote the email${attempt > 1 ? ' after one self-correction' : ''} in ${((Date.now() - started) / 1000).toFixed(1)}s; post-check passed.` });
          return draft;
        }
        trace.push({ phase: 'CHECK', text: `Post-check rejected draft ${attempt}: ${problems.join(' ')}` });
        contents.push(out, { role: 'user', parts: [{ text: `Your draft failed Glowleaf's checks: ${problems.join(' ')} Rewrite the whole email fixing this.` }] });
      } catch (e) {
        trace.push({ phase: 'CHECK', text: `Agent draft unavailable: ${(e as Error).message.slice(0, 80)}` });
        break;
      }
    }
    trace.push({ phase: 'ACT', text: 'Used the rule-built template email (agent draft unavailable or failed checks).' });
    return req.baseBody;
  }
  const messages: Anthropic.MessageParam[] = [{ role: 'user', content: writePrompt(req) }];
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await getClient().messages.create({ model: AI_MODEL, max_tokens: 3000, output_config: { effort: 'low' }, messages });
      const draft = textOf(res.content);
      const problems = draftProblems(draft, req.targetFee, req.maxFee, req.baseBody);
      if (!problems.length) {
        trace.push({ phase: 'ACT', text: `Agent wrote the email${attempt > 1 ? ' after one self-correction' : ''}; post-check passed.` });
        return draft;
      }
      trace.push({ phase: 'CHECK', text: `Post-check rejected draft ${attempt}: ${problems.join(' ')}` });
      messages.push({ role: 'assistant', content: res.content.filter((b) => b.type === 'text') });
      messages.push({ role: 'user', content: `Your draft failed Glowleaf's checks: ${problems.join(' ')} Rewrite the whole email fixing this.` });
    } catch {
      break;
    }
  }
  trace.push({ phase: 'ACT', text: 'Used the rule-built template email (agent draft unavailable or failed checks).' });
  return req.baseBody;
}
