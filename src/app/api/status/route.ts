import { aiProvider, aiModelName } from '@/lib/pipeline/5-ai-engine';
import { mailConfigured, senderAddress } from '@/lib/mail/transport';
import { storageMode, getMeta } from '@/lib/store';
import { replyTimeoutMinutes } from '@/lib/autopilot';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  let lastAutopilot = null;
  try {
    const raw = await getMeta('lastAutopilot');
    lastAutopilot = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : null;
  } catch {
    /* ignore */
  }
  return Response.json({
    ok: true,
    email: { mode: mailConfigured() ? 'live' : 'simulated', sender: mailConfigured() ? senderAddress() : null },
    agent: { mode: aiProvider() ?? 'rules', model: aiModelName() },
    storage: storageMode(),
    replyTimeoutMinutes: replyTimeoutMinutes(),
    lastAutopilot,
  });
}
