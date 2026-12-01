import { runAutopilot } from '@/lib/autopilot';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Runs one autopilot cycle: read inbox, route replies to the agent, fire reply
// timers, deliver queued mail, conclude finished campaigns. Called on a schedule
// (GitHub Actions), by the open dashboard, or manually. Safe to call any time.
async function run(req: Request) {
  const secret = process.env.CRON_SECRET;
  const auth = req.headers.get('authorization');
  // Vercel Cron sends the secret; anyone else may trigger a run too (it is idempotent),
  // but if a secret is set and a wrong one is supplied, refuse.
  if (secret && auth && auth !== `Bearer ${secret}`) {
    return Response.json({ ok: false, error: 'Bad credentials.' }, { status: 401 });
  }
  const report = await runAutopilot();
  return Response.json(report, { status: report.ok ? 200 : 500 });
}

export const GET = run;
export const POST = run;
