// Stage 5 — AI: read the creator's reply and decide what they meant
// (intent, fee figure, out-of-scope asks). Uses Claude when ANTHROPIC_API_KEY
// is set; otherwise — or if the call fails — a deterministic rule engine.
// The AI only *reads* and *drafts*; Stage 4 decides what actually happens.
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import type { AiClassification, ReplyIntent } from '../types';
import type { InvitationContext } from './3-context';

export const AI_MODEL = 'claude-opus-5-5';

export function aiEnabled(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY) && process.env.GLOWLEAF_DISABLE_AI !== '1';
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
// LLM classifier
// ---------------------------------------------------------------------------

const ClassificationSchema = z.object({
  intent: z.enum(['ACCEPT', 'COUNTER_OFFER', 'OUT_OF_SCOPE_TERMS', 'DECLINE', 'OPT_OUT', 'UNCLEAR']),
  proposedFee: z.number().nullable(),
  explicitFeeConfirmed: z.boolean(),
  outOfScopeDetails: z.string().nullable(),
  reasoning: z.string(),
});

const SYSTEM_PROMPT = `You read email replies from Indian micro-creators to Glowleaf, a Mumbai skincare brand, and classify them. You never decide outcomes; a rule engine does that from your reading.

Intents:
- ACCEPT: creator agrees to work with us. Set explicitFeeConfirmed=true only if they clearly say yes to a specific fee (ours or a stated number). Enthusiasm alone ("sounds great, would love to!") is ACCEPT with explicitFeeConfirmed=false.
- COUNTER_OFFER: creator asks for a different fee. proposedFee is the INR integer they asked for ("15k" = 15000, "1.2 lakh" = 120000), or null if they gave no figure.
- OUT_OF_SCOPE_TERMS: creator asks for anything not in the brief: category exclusivity, paid ad / usage rights, whitelisting, boosting, raw footage, licensing, long-term contracts, etc. Put a short description in outOfScopeDetails. This wins over ACCEPT and COUNTER_OFFER.
- DECLINE: creator says no to this collaboration.
- OPT_OUT: creator asks to stop being contacted / unsubscribe / remove them. This wins over everything.
- UNCLEAR: anything else (questions without an answer, gibberish, ambiguous).

Follower counts, view counts, dates and deliverable counts are not fees.`;

let client: Anthropic | null = null;
function getClient() {
  if (!client) client = new Anthropic({ timeout: 12_000, maxRetries: 1 });
  return client;
}

async function classifyWithLlm(reply: string, ctx: InvitationContext): Promise<AiClassification> {
  const user = `Campaign brief:
- Campaign: ${ctx.brief.campaign}
- Product: ${ctx.brief.product}
- Deliverables: ${ctx.brief.deliverables}
- Posting deadline: ${ctx.brief.postingDeadline}
- Our fee currently on the table: ₹${ctx.fees.currentOfferedFee}
- In-scope terms: ${ctx.inScopeTerms.join('; ')}

Thread so far:
${ctx.threadHistory || '(none)'}

<creator_reply>
${reply}
</creator_reply>

Classify the creator reply.`;

  const response = await getClient().messages.parse({
    model: AI_MODEL,
    max_tokens: 2000,
    system: SYSTEM_PROMPT,
    output_config: { effort: 'low', format: zodOutputFormat(ClassificationSchema) },
    messages: [{ role: 'user', content: user }],
  });
  if (response.stop_reason === 'refusal' || !response.parsed_output) {
    throw new Error('LLM returned no parsed classification');
  }
  const p = response.parsed_output;
  return {
    intent: p.intent,
    proposedFee: p.proposedFee === null ? null : Math.round(p.proposedFee),
    explicitFeeConfirmed: p.explicitFeeConfirmed,
    outOfScopeDetails: p.outOfScopeDetails,
    reasoning: p.reasoning,
    source: 'llm',
  };
}

/**
 * Classify a reply. The LLM reading is cross-checked against the rule engine:
 * opt-outs and out-of-scope asks found by rules always win (fail safe), and any
 * fee the LLM reports must actually appear in the text.
 */
export async function classifyReply(reply: string, ctx: InvitationContext): Promise<AiClassification> {
  const rules = classifyWithRules(reply, ctx);
  if (!aiEnabled()) return rules;
  try {
    const llm = await classifyWithLlm(reply, ctx);
    if (rules.intent === 'OPT_OUT' || rules.intent === 'OUT_OF_SCOPE_TERMS') {
      return { ...rules, reasoning: `${rules.reasoning} (rule safety net overrides LLM: ${llm.intent})` };
    }
    if (llm.proposedFee !== null) {
      const seen = extractFees(reply);
      const offer = ctx.fees.currentOfferedFee;
      if (!seen.includes(llm.proposedFee) && llm.proposedFee !== offer) {
        llm.proposedFee = rules.proposedFee;
      }
    }
    if (llm.intent === 'ACCEPT' && llm.explicitFeeConfirmed && llm.proposedFee === null) {
      llm.proposedFee = ctx.fees.currentOfferedFee;
    }
    return llm;
  } catch {
    return { ...rules, reasoning: `${rules.reasoning} (LLM unavailable — rule engine used)` };
  }
}

// ---------------------------------------------------------------------------
// LLM drafting with deterministic post-check
// ---------------------------------------------------------------------------

const FORBIDDEN_IN_DRAFT = /exclusiv|usage rights|ad rights|whitelist|boost|perpetu|licens|raw footage/i;

/** Verify a drafted email body keeps the deterministic facts and promises nothing extra. */
export function draftPassesChecks(draft: string, targetFee: number | null, maxFee: number, baseBody: string): boolean {
  if (!draft || draft.length < 40 || draft.length > 2500) return false;
  if (targetFee !== null && !draft.includes(`₹${targetFee}`)) return false;
  const amounts = extractFees(draft);
  if (amounts.some((a) => a > maxFee)) return false;
  if (FORBIDDEN_IN_DRAFT.test(draft) && !FORBIDDEN_IN_DRAFT.test(baseBody)) return false;
  return true;
}

export async function polishEmailBody(
  baseBody: string,
  opts: { targetFee: number | null; maxFee: number; purpose: string },
): Promise<string> {
  if (!aiEnabled()) return baseBody;
  try {
    const res = await getClient().messages.create({
      model: AI_MODEL,
      max_tokens: 2000,
      output_config: { effort: 'low' },
      system:
        'You polish short operational emails for Glowleaf, a Mumbai skincare brand. Warm, concise, plain text, no emoji, no markdown. Keep every fact, date and rupee amount exactly as written (amounts look like ₹12000; do not add commas). Do not add new offers, terms, rights or amounts. Return only the email body.',
      messages: [{ role: 'user', content: `Purpose: ${opts.purpose}\n\nEmail body to polish:\n${baseBody}` }],
    });
    const text = res.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .trim();
    return draftPassesChecks(text, opts.targetFee, opts.maxFee, baseBody) ? text : baseBody;
  } catch {
    return baseBody;
  }
}
