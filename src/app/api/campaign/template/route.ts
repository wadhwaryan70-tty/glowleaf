import { buildWorkbookBuffer } from '@/lib/template';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const buf = buildWorkbookBuffer();
  return new Response(new Uint8Array(buf), {
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': 'attachment; filename="Glowleaf_Sample_Campaign.xlsx"',
      'Cache-Control': 'no-store',
    },
  });
}
