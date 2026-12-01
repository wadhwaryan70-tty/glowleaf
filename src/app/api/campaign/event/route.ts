import { applyEvent } from '@/lib/engine';
import type { CampaignState } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, error: 'Request body must be JSON.' }, { status: 400 });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return Response.json({ ok: false, error: 'Request body must be a JSON object.' }, { status: 400 });
  }

  try {
    // Batch mode: { events: [...] } processed in order.
    if (Array.isArray(body.events)) {
      const results = [];
      let campaign: CampaignState | null = (body.campaign as CampaignState) ?? null;
      for (const ev of body.events as Record<string, unknown>[]) {
        const r = await applyEvent({ ...(ev || {}), campaignId: body.campaignId, campaign });
        if (r.campaign) campaign = r.campaign;
        results.push({ ok: r.ok, status: r.status, error: r.error, note: r.note, inviteId: r.invitation?.inviteId, newStatus: r.invitation?.status, emailsSent: r.emailsSent });
      }
      return Response.json({ ok: results.every((r) => r.ok), results, campaign, summaryText: campaign?.summaryText ?? '' });
    }

    const r = await applyEvent(body);
    if (!r.ok) {
      return Response.json({ ok: false, error: r.error, emailsSent: [], campaign: r.campaign }, { status: r.status });
    }
    return Response.json({
      ok: true,
      note: r.note,
      inviteId: r.invitation?.inviteId,
      status: r.invitation?.status,
      invitation: r.invitation,
      classification: r.invitation?.lastAiClassification ?? null,
      emailsSent: r.emailsSent,
      campaign: r.campaign,
      summaryText: r.campaign?.summaryText ?? '',
      summarySent: r.campaign?.summarySent ?? false,
    });
  } catch (e) {
    return Response.json({ ok: false, error: `Event could not be processed: ${(e as Error).message}` }, { status: 500 });
  }
}

export async function GET() {
  return Response.json({
    endpoint: 'POST /api/campaign/event',
    body: {
      type: 'REPLY | TIMEOUT | MANAGER_RESOLVE',
      inviteId: 'INV-001',
      message: 'creator reply text (REPLY only)',
      decision: 'APPROVE | REJECT (MANAGER_RESOLVE only)',
    },
    batch: '{ "events": [ {...}, {...} ] }',
  });
}
