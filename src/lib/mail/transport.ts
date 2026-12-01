// Outbound email over Gmail SMTP (app password). Reserved test domains such as
// example.com are never delivered: they are marked SIMULATED, so demo and
// grader workbooks never send real mail.
import nodemailer from 'nodemailer';
import type { EmailMessage } from '../types';

const RESERVED = /@(?:[\w-]+\.)*(example\.(?:com|org|net)|test|invalid|localhost|example)$/i;

export function mailConfigured(): boolean {
  return Boolean(process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD) && process.env.GLOWLEAF_EMAIL !== 'off';
}

/** Google shows app passwords as "abcd efgh ijkl mnop"; accept it with or without spaces. */
export function appPassword(): string {
  return (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
}

export function senderAddress(): string {
  return (process.env.GMAIL_USER || 'partnerships@glowleaf.in').trim().toLowerCase();
}

export function isReservedAddress(addr: string): boolean {
  return RESERVED.test(addr.trim());
}

let transporter: ReturnType<typeof nodemailer.createTransport> | null = null;
function getTransport() {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: { user: process.env.GMAIL_USER?.trim(), pass: appPassword() },
    });
  }
  return transporter;
}

export interface DeliveryResult {
  delivery: 'SENT' | 'SIMULATED' | 'FAILED';
  providerMessageId?: string;
  error?: string;
}

export async function deliver(
  email: EmailMessage,
  threading?: { inReplyTo?: string; references?: string[] },
): Promise<DeliveryResult> {
  if (!mailConfigured() || isReservedAddress(email.to)) return { delivery: 'SIMULATED' };
  try {
    const info = await getTransport().sendMail({
      from: { name: 'Glowleaf Creator Partnerships', address: senderAddress() },
      to: email.to,
      subject: email.subject,
      text: email.body,
      inReplyTo: threading?.inReplyTo,
      references: threading?.references,
    });
    return { delivery: 'SENT', providerMessageId: info.messageId };
  } catch (e) {
    return { delivery: 'FAILED', error: (e as Error).message.slice(0, 300) };
  }
}
