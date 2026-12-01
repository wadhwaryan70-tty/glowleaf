// Minimal Google Gemini client (REST, works on the free AI Studio tier).
// Supports function calling so the negotiation agent can use its tools.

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

/** Models to try in order; the first that exists on the account is remembered. */
function candidateModels(): string[] {
  const pinned = process.env.GEMINI_MODEL;
  return [...new Set([pinned, 'gemini-flash-latest', 'gemini-2.5-flash', 'gemini-2.0-flash'].filter(Boolean) as string[])];
}
let workingModel: string | null = null;
export function geminiModel(): string {
  return workingModel || candidateModels()[0];
}

export async function geminiGenerate(req: {
  system: string;
  contents: GeminiContent[];
  functions?: GeminiFunction[];
}): Promise<GeminiContent> {
  const key = geminiKey();
  if (!key) throw new Error('No Gemini key');
  const models = workingModel ? [workingModel] : candidateModels();
  let lastErr = 'no model available';
  for (const model of models) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20_000);
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        signal: ctrl.signal,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: req.system }] },
          contents: req.contents,
          ...(req.functions?.length ? { tools: [{ functionDeclarations: req.functions }], toolConfig: { functionCallingConfig: { mode: 'AUTO' } } } : {}),
          generationConfig: { temperature: 0, maxOutputTokens: 2048 },
        }),
      });
      if (res.status === 404) {
        lastErr = `model ${model} not found`;
        continue;
      }
      const j = (await res.json()) as {
        candidates?: { content?: GeminiContent; finishReason?: string }[];
        error?: { message?: string };
      };
      if (!res.ok) throw new Error(`Gemini ${res.status}: ${j.error?.message?.slice(0, 160) ?? 'error'}`);
      const content = j.candidates?.[0]?.content;
      if (!content?.parts?.length) throw new Error(`Gemini returned no content (${j.candidates?.[0]?.finishReason ?? 'unknown'})`);
      workingModel = model;
      return { role: 'model', parts: content.parts };
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(lastErr);
}

export function geminiText(c: GeminiContent): string {
  return c.parts
    .filter((p) => p.text && !p.thought)
    .map((p) => p.text)
    .join('')
    .trim();
}
