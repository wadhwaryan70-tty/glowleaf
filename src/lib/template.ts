// Builds the sample Glowleaf workbook (same column format as the official input template).
import * as XLSX from 'xlsx';

export const SAMPLE_CREATORS = [
  ['creator_id', 'name', 'email', 'niche', 'standard_fee', 'max_fee'],
  ['C001', 'Riya Kapoor', 'riya.kapoor@example.com', 'Skincare', 10000, 14000],
  ['C002', 'Arjun Mehta', 'arjun.mehta@example.com', "Men's Grooming", 8000, 11000],
  ['C003', 'Sana Shaikh', 'sana.shaikh@example.com', 'Clean Beauty', 12000, 16000],
  ['C004', 'Kavya Iyer', 'kavya.iyer@example.com', 'Skin Science', 9000, 12500],
  ['C005', 'Neha Bansal', 'neha.bansal@example.com', 'Lifestyle', 7000, 9500],
  ['C006', 'Ishaan Rao', 'ishaan.rao@example.com', 'Wellness', 11000, 15000],
];

export const SAMPLE_INVITATIONS = [
  ['invite_id', 'creator_id', 'campaign', 'deliverables', 'post_deadline', 'manager_email'],
  ['INV-001', 'C001', 'Glow Serum Launch', '1 Reel and 2 Stories', '2026-12-15', 'manager@example.com'],
  ['INV-002', 'C002', 'Glow Serum Launch', '1 Reel', '2026-12-15', 'manager@example.com'],
  ['INV-003', 'C003', 'Glow Serum Launch', '1 Reel and 3 Stories', '2026-12-18', 'manager@example.com'],
  ['INV-004', 'C004', 'Glow Serum Launch', '2 Reels', '2026-12-20', 'manager@example.com'],
  ['INV-005', 'C005', 'Glow Serum Launch', '3 Stories', '2026-12-20', 'manager@example.com'],
  ['INV-006', 'C006', 'Glow Serum Launch', '1 Reel and 1 Story', '2026-12-22', 'manager@example.com'],
];

export function buildWorkbookBuffer(
  creators: (string | number)[][] = SAMPLE_CREATORS,
  invitations: (string | number)[][] = SAMPLE_INVITATIONS,
  sheetNames: [string, string] = ['Creators', 'Invitations'],
): Buffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(creators), sheetNames[0]);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(invitations), sheetNames[1]);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}
