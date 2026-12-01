// Glowleaf creator-partnership policy: the knowledge base the agent can look
// up (a Context source) to answer creator questions truthfully. Nothing here
// changes fees or scope; it only explains how the collaboration works.

export interface PolicyEntry {
  topic: string;
  keywords: RegExp;
  answer: string;
}

export const POLICIES: PolicyEntry[] = [
  {
    topic: 'payment',
    keywords: /\b(pay|payment|paid|invoice|advance|upfront|when.*money|transfer|gst|tds|bank)\b/i,
    answer:
      'Payment is made by bank transfer within 15 days of the content going live, against an invoice. GST is paid on top if you are registered; TDS is deducted as per Indian tax rules.',
  },
  {
    topic: 'product & shipping',
    keywords: /\b(product|ship|shipping|deliver(?:y|ed)?|courier|sample|kit|pr box|receive|address)\b/i,
    answer:
      'We courier the product kit within 3 working days of confirmation, anywhere in India, so you have at least a week to use it before posting.',
  },
  {
    topic: 'content approval',
    keywords: /\b(approv\w*|review|script|draft|brief|guidelines?|edit|revision|changes?)\b/i,
    answer:
      'We share a one-page creative brief. You send the draft before posting and we allow one round of light revisions. The creative voice stays yours.',
  },
  {
    topic: 'usage & ownership',
    keywords: /\b(usage|rights|repost|reshare|own|ownership|ads?|boost)\b/i,
    answer:
      'The fee covers organic posting on your own handle plus a reshare from @glowleaf with credit. Paid ads, whitelisting or exclusivity are not part of this brief.',
  },
  {
    topic: 'deadline flexibility',
    keywords: /\b(deadline|date|extend|extension|later|postpone|reschedul\w*|time ?line|when.*post)\b/i,
    answer:
      'The posting deadline in the brief is fixed for the campaign launch; if you need a day or two either side, tell us when you confirm and we will check with the team.',
  },
  {
    topic: 'skin concerns',
    keywords: /\b(allerg\w*|sensitive|reaction|ingredients?|patch|safe|pregnan\w*|acne)\b/i,
    answer:
      'All Glowleaf products are dermatologically tested and fragrance-free. We share the full ingredient list with the kit, and we recommend a patch test first; if anything does not suit your skin we will pause the post, no questions asked.',
  },
  {
    topic: 'about glowleaf',
    keywords: /\b(who are you|about (the )?brand|glowleaf|company|legit|website)\b/i,
    answer: 'Glowleaf is a Mumbai-based skincare brand making fragrance-free, barrier-first formulas for Indian skin and weather.',
  },
];

/** Policies relevant to a free-text query (used by the agent's lookup_policy tool). */
export function lookupPolicy(query: string): PolicyEntry[] {
  const q = query.toLowerCase();
  const hits = POLICIES.filter((p) => p.keywords.test(q) || q.includes(p.topic.split(' ')[0]));
  return hits;
}

/** Answers for questions the creator actually asked (only sentences with a "?" or asking words). */
export function answersForQuestions(message: string): PolicyEntry[] {
  const sentences = message.split(/(?<=[?.!])\s+|\n+/).filter((s) => /\?|^\s*(how|when|what|will|do|does|can|is|are|who)\b/i.test(s));
  const found = new Map<string, PolicyEntry>();
  for (const s of sentences) for (const p of lookupPolicy(s)) found.set(p.topic, p);
  return [...found.values()];
}
