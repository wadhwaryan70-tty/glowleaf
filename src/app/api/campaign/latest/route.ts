import { getCampaign } from '@/lib/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const id = new URL(req.url).searchParams.get('id');
  const campaign = await getCampaign(id);
  return Response.json({
    ok: true,
    campaign,
    summaryText: campaign?.summaryText ?? '',
    summarySent: campaign?.summarySent ?? false,
  });
}
