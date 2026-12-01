// TEMPORARY: generates demo-video narration with Gemini text-to-speech using the
// app's own GEMINI_API_KEY. Protected by a one-time token (only its SHA-256 is
// here). Removed right after the demo video is made.
import { createHash } from 'crypto';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const TOKEN_SHA256 = '0c064d5085459f21438c476a393223dafd344bca96b5478fa7a7ca99af7543fd';
const MODELS = ['gemini-2.5-flash-preview-tts', 'gemini-2.5-pro-preview-tts', 'gemini-flash-tts-latest'];

export async function POST(req: Request) {
  const token = req.headers.get('x-tts-token') || '';
  if (createHash('sha256').update(token).digest('hex') !== TOKEN_SHA256) {
    return Response.json({ ok: false, error: 'Not found' }, { status: 404 });
  }
  const { text, voice, style } = (await req.json()) as { text: string; voice?: string; style?: string };
  const key = process.env.GEMINI_API_KEY;
  if (!key || !text) return Response.json({ ok: false, error: 'missing key or text' }, { status: 400 });
  const errors: string[] = [];
  for (const model of MODELS) {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ parts: [{ text: style ? `${style}\n\n${text}` : text }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice || 'Kore' } } },
        },
      }),
    });
    const j = (await res.json().catch(() => ({}))) as {
      candidates?: { content?: { parts?: { inlineData?: { mimeType: string; data: string } }[] } }[];
      error?: { message?: string };
    };
    const part = j.candidates?.[0]?.content?.parts?.find((p) => p.inlineData);
    if (res.ok && part?.inlineData) {
      return Response.json({ ok: true, model, mimeType: part.inlineData.mimeType, data: part.inlineData.data });
    }
    errors.push(`${model}: ${res.status} ${j.error?.message?.slice(0, 120) ?? ''}`);
  }
  return Response.json({ ok: false, errors }, { status: 502 });
}
