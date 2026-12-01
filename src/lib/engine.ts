// Orchestration used by the API routes: Trigger -> Input -> Processing -> AI -> Output,
// then real delivery and persistence.
import type { CampaignState } from './types';
import { normalizeEvent } from './pipeline/1-trigger';
import { parseWorkbook } from './pipeline/2-input-parser';
import { createCampaign, processEvent, validateWorkbook, type EventOutcome } from './pipeline/4-processing';
import { getCampaign, saveCampaign } from './store';
import { deliverPending, withLock } from './autopilot';

export interface UploadResult {
  ok: boolean;
  status: number;
  errors: string[];
  emailsSent: number;
  campaign: CampaignState | null;
}

export async function ingestWorkbook(buffer: ArrayBuffer | Uint8Array | null, fileName: string): Promise<UploadResult> {
  if (fileName && !/\.(xlsx|xls|xlsm)$/i.test(fileName)) {
    return {
      ok: false,
      status: 400,
      errors: [`"${fileName}" is not an Excel workbook. Upload a .xlsx or .xls file.`],
      emailsSent: 0,
      campaign: null,
    };
  }
  const parsed = parseWorkbook(buffer);
  const result = validateWorkbook(parsed);
  if (!result.valid || !result.data) {
    return { ok: false, status: 400, errors: result.errors, emailsSent: 0, campaign: null };
  }
  const campaign = createCampaign(result.data, fileName || 'upload.xlsx');
  await deliverPending(campaign);
  await saveCampaign(campaign);
  return { ok: true, status: 200, errors: [], emailsSent: campaign.outbox.length, campaign };
}

function isCampaignState(x: unknown): x is CampaignState {
  const c = x as CampaignState;
  return Boolean(c && typeof c === 'object' && typeof c.id === 'string' && Array.isArray(c.invitations) && Array.isArray(c.outbox));
}

/** Server copy, or the client's echo if it is newer / missing on this instance. */
export async function resolveCampaign(body: Record<string, unknown>): Promise<CampaignState | null> {
  const echoed = isCampaignState(body.campaign) ? (body.campaign as CampaignState) : null;
  const id = typeof body.campaignId === 'string' ? body.campaignId : echoed?.id;
  const server = await getCampaign(id);
  if (server && echoed && echoed.id === server.id) {
    return (echoed.version ?? 0) > (server.version ?? 0) ? echoed : server;
  }
  return server || echoed;
}

export async function applyEvent(body: Record<string, unknown>): Promise<EventOutcome & { campaign: CampaignState | null }> {
  const trig = normalizeEvent(body);
  if (!trig.ok) return { ok: false, status: 400, error: trig.error, emailsSent: [], campaign: null };
  const first = await resolveCampaign(body);
  if (!first) {
    return {
      ok: false,
      status: 404,
      error: 'No campaign loaded. Upload a workbook first (POST /api/campaign/upload).',
      emailsSent: [],
      campaign: null,
    };
  }
  return withLock(`campaign:${first.id}`, async () => {
    // Re-read inside the lock so a concurrent autopilot run is never overwritten.
    const campaign = (await resolveCampaign({ ...body, campaignId: first.id })) ?? first;
    const outcome = await processEvent(campaign, trig.event, { source: 'simulator' });
    if (outcome.ok) {
      await deliverPending(campaign);
      await saveCampaign(campaign);
    }
    return { ...outcome, campaign };
  });
}
