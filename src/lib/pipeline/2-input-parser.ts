// Stage 2 — Input: read the .xlsx workbook (SheetJS), find the Creators and
// Invitations sheets, normalise header aliases and clean fee numbers.
import * as XLSX from 'xlsx';
import type { InvitationRow } from '../types';

export interface RawCreatorRow {
  id: string;
  name: string;
  email: string;
  niche: string;
  standardFeeRaw: string;
  maxFeeRaw: string;
  standardFee: number;
  maxFee: number;
  rowNumber: number;
}

export interface ParsedWorkbook {
  ok: boolean;
  errors: string[];
  sheetNames: string[];
  creators: RawCreatorRow[];
  invitations: InvitationRow[];
}

type FieldMap = Record<string, string[]>;

const CREATOR_FIELDS: FieldMap = {
  id: ['creatorid', 'id', 'creatorcode', 'handleid'],
  name: ['name', 'creatorname', 'creator', 'fullname'],
  email: ['email', 'creatoremail', 'emailid', 'emailaddress', 'mail'],
  niche: ['niche', 'category', 'vertical'],
  standardFee: ['standardfee', 'standard', 'stdfee', 'standardrate', 'fee', 'basefee', 'offerfee'],
  maxFee: ['maxfee', 'maximumfee', 'max', 'maxrate', 'maximum', 'ceilingfee', 'capfee'],
};

const INVITE_FIELDS: FieldMap = {
  inviteId: ['inviteid', 'invitationid', 'id', 'invite'],
  creatorRef: ['creatorid', 'creator', 'creatorname', 'creatorref'],
  campaign: ['campaign', 'campaignname'],
  product: ['product', 'productname', 'sku'],
  deliverables: ['deliverables', 'deliverable', 'scope'],
  postingDeadline: ['postingdeadline', 'postdeadline', 'deadline', 'postingdate', 'postdate', 'duedate'],
  managerEmail: ['manageremail', 'manager', 'brandmanager', 'brandmanageremail', 'manageremailid'],
};

const CREATOR_REQUIRED = ['id', 'email', 'standardFee', 'maxFee'];
const INVITE_REQUIRED = ['inviteId', 'creatorRef', 'campaign', 'deliverables', 'postingDeadline', 'managerEmail'];

const DISPLAY: Record<string, string> = {
  id: 'creator_id',
  name: 'name',
  email: 'email',
  niche: 'niche',
  standardFee: 'standard_fee',
  maxFee: 'max_fee',
  inviteId: 'invite_id',
  creatorRef: 'creator_id',
  campaign: 'campaign',
  product: 'product',
  deliverables: 'deliverables',
  postingDeadline: 'post_deadline',
  managerEmail: 'manager_email',
};

export function normalizeHeader(h: unknown): string {
  return String(h ?? '')
    .toLowerCase()
    .replace(/\(.*?\)/g, '') // "Standard Fee (INR)" -> "standard fee"
    .replace(/inr|₹|rs\.?/g, '')
    .replace(/[^a-z0-9]/g, '');
}

/** Parse "₹15,000", "INR 15000", "15k", "Rs. 14,500", 15000 -> 15000. NaN when not a number. */
export function parseFee(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  const s = String(value ?? '')
    .trim()
    .toLowerCase();
  if (!s) return NaN;
  const cleaned = s.replace(/₹|inr|rs\.?|\$|,|\s|\/-/g, '');
  const m = cleaned.match(/^(-?\d+(?:\.\d+)?)(k|l|lakh|lac)?$/);
  if (!m) return NaN;
  let n = parseFloat(m[1]);
  if (m[2] === 'k') n *= 1000;
  else if (m[2]) n *= 100000;
  return n;
}

function cellToString(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return '';
    // SheetJS builds dates at local midnight; shift by 12h so the UTC date is stable.
    return new Date(v.getTime() + 12 * 3600 * 1000).toISOString().slice(0, 10);
  }
  return String(v).trim();
}

function deadlineToString(v: unknown): string {
  if (typeof v === 'number' && v > 20000 && v < 80000) {
    const d = XLSX.SSF.parse_date_code(v);
    if (d) return `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`;
  }
  return cellToString(v);
}

function resolveColumns(headers: unknown[], fields: FieldMap): Record<string, number> {
  const norm = headers.map(normalizeHeader);
  const out: Record<string, number> = {};
  const used = new Set<number>();
  // Earlier aliases take priority; each column can only be claimed once.
  for (const [field, aliases] of Object.entries(fields)) {
    for (const alias of aliases) {
      const idx = norm.findIndex((h, i) => h === alias && !used.has(i));
      if (idx >= 0) {
        out[field] = idx;
        used.add(idx);
        break;
      }
    }
  }
  return out;
}

function sheetRows(ws: XLSX.WorkSheet): unknown[][] {
  const rows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: true, defval: '', blankrows: true });
  return rows;
}

function headerRowIndex(rows: unknown[][]): number {
  // First non-empty row is the header row.
  return rows.findIndex((r) => r.some((c) => String(c ?? '').trim() !== ''));
}

function scoreSheet(name: string, headers: unknown[]): 'creators' | 'invitations' | null {
  const n = name.toLowerCase();
  if (/invit|invite|campaign|brief|outreach/.test(n)) return 'invitations';
  if (/creator|roster|influencer|talent/.test(n)) return 'creators';
  const norm = headers.map(normalizeHeader);
  if (norm.some((h) => ['inviteid', 'invitationid', 'deliverables', 'manageremail'].includes(h))) return 'invitations';
  if (norm.some((h) => ['email', 'standardfee', 'maxfee'].includes(h))) return 'creators';
  return null;
}

export function parseWorkbook(buffer: ArrayBuffer | Uint8Array | Buffer | null | undefined): ParsedWorkbook {
  const empty: ParsedWorkbook = { ok: false, errors: [], sheetNames: [], creators: [], invitations: [] };
  if (!buffer || (buffer as ArrayBuffer).byteLength === 0) {
    return { ...empty, errors: ['File is empty. Upload a .xlsx workbook with Creators and Invitations sheets.'] };
  }

  let wb: XLSX.WorkBook;
  try {
    const data = buffer instanceof ArrayBuffer ? new Uint8Array(buffer) : buffer;
    wb = XLSX.read(data, { type: 'array', cellDates: false });
  } catch {
    return { ...empty, errors: ['File is unreadable or not a valid spreadsheet (.xlsx / .xls expected).'] };
  }

  const names = wb.SheetNames || [];
  if (names.length === 0) {
    return { ...empty, errors: ['File is unreadable or not a valid spreadsheet (no sheets found).'] };
  }
  if (names.length < 2) {
    return {
      ...empty,
      sheetNames: names,
      errors: [
        `Workbook must contain 2 sheets (Creators and Invitations); found ${names.length} sheet ("${names[0]}").`,
      ],
    };
  }

  // Classify sheets.
  const info = names.map((name) => {
    const rows = sheetRows(wb.Sheets[name]);
    const hIdx = headerRowIndex(rows);
    const headers = hIdx >= 0 ? rows[hIdx] : [];
    return { name, rows, hIdx, headers, kind: scoreSheet(name, headers) };
  });
  let creatorsSheet = info.find((s) => s.kind === 'creators');
  let invitesSheet = info.find((s) => s.kind === 'invitations' && s !== creatorsSheet);
  if (!creatorsSheet) creatorsSheet = info.find((s) => s !== invitesSheet && s.kind === null) || info[0];
  if (!invitesSheet) invitesSheet = info.find((s) => s !== creatorsSheet) || info[1];

  const errors: string[] = [];
  const cCols = resolveColumns(creatorsSheet.headers, CREATOR_FIELDS);
  const iCols = resolveColumns(invitesSheet.headers, INVITE_FIELDS);
  const cMissing = CREATOR_REQUIRED.filter((f) => cCols[f] === undefined);
  const iMissing = INVITE_REQUIRED.filter((f) => iCols[f] === undefined);
  if (creatorsSheet.hIdx < 0) errors.push(`Creators sheet "${creatorsSheet.name}" is empty (no header row).`);
  else if (cMissing.length)
    errors.push(
      `Creators sheet "${creatorsSheet.name}" is missing required column(s): ${cMissing.map((f) => DISPLAY[f]).join(', ')}.`,
    );
  if (invitesSheet.hIdx < 0) errors.push(`Invitations sheet "${invitesSheet.name}" is empty (no header row).`);
  else if (iMissing.length)
    errors.push(
      `Invitations sheet "${invitesSheet.name}" is missing required column(s): ${iMissing.map((f) => DISPLAY[f]).join(', ')}.`,
    );
  if (errors.length) return { ...empty, sheetNames: names, errors };

  const get = (row: unknown[], idx: number | undefined) => (idx === undefined ? '' : row[idx]);
  const isBlank = (row: unknown[]) => row.every((c) => String(c ?? '').trim() === '');

  const creators: RawCreatorRow[] = [];
  creatorsSheet.rows.slice(creatorsSheet.hIdx + 1).forEach((row, i) => {
    if (isBlank(row)) return;
    const sRaw = get(row, cCols.standardFee);
    const mRaw = get(row, cCols.maxFee);
    creators.push({
      id: cellToString(get(row, cCols.id)),
      name: cellToString(get(row, cCols.name)),
      email: cellToString(get(row, cCols.email)),
      niche: cellToString(get(row, cCols.niche)),
      standardFeeRaw: cellToString(sRaw),
      maxFeeRaw: cellToString(mRaw),
      standardFee: parseFee(sRaw),
      maxFee: parseFee(mRaw),
      rowNumber: i + 1,
    });
  });

  const invitations: InvitationRow[] = [];
  invitesSheet.rows.slice(invitesSheet.hIdx + 1).forEach((row, i) => {
    if (isBlank(row)) return;
    invitations.push({
      inviteId: cellToString(get(row, iCols.inviteId)),
      creatorRef: cellToString(get(row, iCols.creatorRef)),
      campaign: cellToString(get(row, iCols.campaign)),
      product: cellToString(get(row, iCols.product)),
      deliverables: cellToString(get(row, iCols.deliverables)),
      postingDeadline: deadlineToString(get(row, iCols.postingDeadline)),
      managerEmail: cellToString(get(row, iCols.managerEmail)),
      rowNumber: i + 1,
    });
  });

  return { ok: true, errors: [], sheetNames: names, creators, invitations };
}
