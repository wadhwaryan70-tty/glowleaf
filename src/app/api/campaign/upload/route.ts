import * as XLSX from 'xlsx';
import { ingestWorkbook } from '@/lib/engine';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function rowsToSheet(rows: unknown): XLSX.WorkSheet | null {
  if (!Array.isArray(rows)) return null;
  if (rows.length && Array.isArray(rows[0])) return XLSX.utils.aoa_to_sheet(rows as unknown[][]);
  return XLSX.utils.json_to_sheet(rows as Record<string, unknown>[]);
}

/** Accepts multipart/form-data (any file field), a raw .xlsx body, or JSON ({fileBase64} or {creators, invitations}). */
async function readUpload(req: Request): Promise<{ buffer: Uint8Array | null; fileName: string; error?: string }> {
  const ct = (req.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('multipart/form-data')) {
    const form = await req.formData();
    const preferred = ['file', 'roster', 'workbook', 'upload', 'xlsx'];
    let file: File | null = null;
    for (const k of preferred) {
      const v = form.get(k);
      if (v && typeof v !== 'string') {
        file = v as File;
        break;
      }
    }
    if (!file) {
      for (const [, v] of form.entries()) {
        if (v && typeof v !== 'string') {
          file = v as File;
          break;
        }
      }
    }
    if (!file) return { buffer: null, fileName: '', error: 'No file found in the upload. Attach a .xlsx file in the "file" field.' };
    return { buffer: new Uint8Array(await file.arrayBuffer()), fileName: file.name || 'upload.xlsx' };
  }
  if (ct.includes('application/json')) {
    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      return { buffer: null, fileName: '', error: 'Request body is not valid JSON.' };
    }
    const fileName = typeof body.fileName === 'string' ? body.fileName : 'upload.xlsx';
    const b64 = body.fileBase64 ?? body.file ?? body.base64;
    if (typeof b64 === 'string') {
      const clean = b64.replace(/^data:[^,]*,/, '');
      return { buffer: new Uint8Array(Buffer.from(clean, 'base64')), fileName };
    }
    const c = rowsToSheet(body.creators ?? body.Creators);
    const i = rowsToSheet(body.invitations ?? body.Invitations);
    if (!c && !i) {
      return { buffer: null, fileName, error: 'JSON upload needs "fileBase64" or "creators" and "invitations" arrays.' };
    }
    const wb = XLSX.utils.book_new();
    if (c) XLSX.utils.book_append_sheet(wb, c, 'Creators');
    if (i) XLSX.utils.book_append_sheet(wb, i, 'Invitations');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    return { buffer: new Uint8Array(buf), fileName: fileName.endsWith('.xlsx') ? fileName : 'upload.xlsx' };
  }
  const name = req.headers.get('x-file-name') || 'upload.xlsx';
  return { buffer: new Uint8Array(await req.arrayBuffer()), fileName: name };
}

export async function POST(req: Request) {
  try {
    const { buffer, fileName, error } = await readUpload(req);
    if (error) {
      return Response.json({ ok: false, valid: false, errors: [error], emailsSent: 0, outbox: [] }, { status: 400 });
    }
    const r = await ingestWorkbook(buffer, fileName);
    if (!r.ok || !r.campaign) {
      return Response.json(
        { ok: false, valid: false, errors: r.errors, emailsSent: 0, outbox: [], message: '0 emails sent.' },
        { status: r.status },
      );
    }
    return Response.json({
      ok: true,
      valid: true,
      errors: [],
      emailsSent: r.emailsSent,
      campaignId: r.campaign.id,
      campaign: r.campaign,
      outbox: r.campaign.outbox,
      summaryText: r.campaign.summaryText,
    });
  } catch (e) {
    return Response.json(
      {
        ok: false,
        valid: false,
        errors: [`File is unreadable or not a valid spreadsheet. (${(e as Error).message})`],
        emailsSent: 0,
        outbox: [],
      },
      { status: 400 },
    );
  }
}

export async function GET() {
  return Response.json({
    endpoint: 'POST /api/campaign/upload',
    accepts: ['multipart/form-data with a .xlsx in field "file"', 'raw .xlsx body', 'JSON {fileBase64} or {creators:[], invitations:[]}'],
    sheets: {
      Creators: ['creator_id', 'name', 'email', 'niche', 'standard_fee', 'max_fee'],
      Invitations: ['invite_id', 'creator_id', 'campaign', 'deliverables', 'post_deadline', 'manager_email'],
    },
  });
}
