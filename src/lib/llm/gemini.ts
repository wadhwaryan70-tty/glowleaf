// Minimal Google Gemini client (REST, works on the free AI Studio tier).
// Supports function calling so the negotiation agent can use its tools.
// Keeps the model's "thinking" short: reading a creator email does not need
// deep reasoning, and long thinking made each reply take ~40s.

export interface GeminiPart {
  text?: string;
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
  thought?: boolean;
  thoughtSignature?: string;
}
export interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}
export interface GeminiFunction {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export function geminiKey(): string | undefined {
  return process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY;
}

/** Free-tier models to try, fastest-capable first. Overloaded or slow ones are skipped per call. */
function candidateModels(): string[] {
  const pinned = process.env.GEMINI_MODEL;
  return [
    ...new Set(
      [pinned, 'gemini-flash-latest', 'gemini-flash-lite-latest', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'].filter(Boolean) as string[],
    ),
  ];
}
let lastGoodModel: string | null = null;
const missingModels = new Set<string>();
export function geminiModel(): string {
  return lastGoodModel || candidateModels()[0];
}

// Different Gemini generations take different "think less" settings. Try the
// newest form first, fall back on a 400, and remember what each model accepts.
const THINKING_VARIANTS: (Record<string, unknown> | null)[] = [{ thinkingLevel: 'low' }, { thinkingBudget: 0 }, null];
const thinkingIdx = new Map<string, number>();

const PER_MODEL_TIMEOUT_MS = 12_000;

/**
 * One generateContent call. Tries the last model that worked first; on
 * overload (429/503/500), timeout or a missing model it moves on to the next
 * free model, until the caller's time budget runs out.
 */
export async function geminiGenerate(req: {
  system: string;
  contents: GeminiContent[];
  functions?: GeminiFunction[];
  timeoutMs?: number;
}): Promise<GeminiContent> {
  const key = geminiKey();
  if (!key) throw new Error('No Gemini key');
  const deadline = Date.now() + (req.timeoutMs ?? 25_000);
  const order = candidateModels().filter((m) => !missingModels.has(m));
  if (lastGoodModel && order.includes(lastGoodModel)) order.unshift(...order.splice(order.indexOf(lastGoodModel), 1));
  const errors: string[] = [];

  for (const model of order) {
    for (let t = thinkingIdx.get(model) ?? 0; t < THINKING_VARIANTS.length; t++) {
      const left = deadline - Date.now();
      if (left < 2000) throw new Error(`Gemini busy (${errors.join('; ') || 'out of time'})`);
      const thinking = THINKING_VARIANTS[t];
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), Math.min(left, PER_MODEL_TIMEOUT_MS));
      let res: Response;
      try {
        res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
          signal: ctrl.signal,
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: req.system }] },
            contents: req.contents,
            ...(req.functions?.length
              ? { tools: [{ functionDeclarations: req.functions }], toolConfig: { functionCallingConfig: { mode: 'AUTO' } } }
              : {}),
            generationConfig: { temperature: 0, maxOutputTokens: 2048, ...(thinking ? { thinkingConfig: thinking } : {}) },
          }),
        });
      } catch (e) {
        clearTimeout(timer);
        errors.push(`${model} ${(e as Error).name === 'AbortError' ? 'slow' : 'unreachable'}`);
        break; // next model
      }
      clearTimeout(timer);
      if (res.status === 404) {
        missingModels.add(model);
        errors.push(`${model} n/a`);
        break;
      }
      const j = (await res.json().catch(() => ({}))) as {
        candidates?: { content?: GeminiContent; finishReason?: string }[];
        error?: { message?: string };
      };
      if (res.status === 400 && thinking && /think/i.test(j.error?.message ?? '')) continue; // try next thinking form
      if (res.status === 429 || res.status >= 500) {
        errors.push(`${model} ${res.status}`);
        break; // overloaded / rate-limited: next model
      }
      if (!res.ok) throw new Error(`Gemini ${res.status}: ${j.error?.message?.slice(0, 160) ?? 'error'}`);
      const content = j.candidates?.[0]?.content;
      if (!content?.parts?.length) {
        errors.push(`${model} empty (${j.candidates?.[0]?.finishReason ?? '?'})`);
        break;
      }
      lastGoodModel = model;
      thinkingIdx.set(model, t);
      return { role: 'model', parts: content.parts };
    }
  }
  throw new Error(`Gemini busy (${errors.join('; ') || 'no model available'})`);
}

export function geminiText(c: GeminiContent): string {
  return c.parts
    .filter((p) => p.text && !p.thought)
    .map((p) => p.text)
    .join('')
    .trim();
}
