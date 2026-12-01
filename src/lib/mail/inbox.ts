// Inbound email: read new messages from the Glowleaf Gmail inbox over IMAP.
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { appPassword, mailConfigured } from './transport';

export interface InboundMail {
  uid: number;
  messageId: string;
  from: string;
  subject: string;
  text: string;
  inReplyTo?: string;
  references: string[];
  date: string;
}

/** Remove quoted history and signatures so only the new reply is judged. */
export function stripQuoted(text: string): string {
  let t = text.replace(/\r\n/g, '\n');
  const cuts = [
    /\n[^\n]*\bOn\b[^\n]{0,200}\n?[^\n]{0,200}\bwrote:\s*\n/i, // Gmail / Apple Mail
    /\n-{2,}\s*Original Message\s*-{2,}/i,
    /\n_{5,}\n/, // Outlook divider
    /\nFrom: [^\n]+\nSent: /i,
    /\n-- \n/, // signature
    /\nSent from my (?:iPhone|Android|phone)/i,
  ];
  for (const re of cuts) {
    const m = re.exec('\n' + t);
    if (m) t = ('\n' + t).slice(0, m.index).trimStart();
  }
  t = t
    .split('\n')
    .filter((l) => !/^\s*>/.test(l))
    .join('\n');
  return t.trim();
}

/**
 * Unread mail since `sinceDate`, but only from `fromAddresses` (the campaign's
 * creators and managers). Nothing else in the mailbox is downloaded or touched.
 */
export async function fetchInbox(
  sinceDate: Date,
  fromAddresses: string[] = [],
  maxMessages = 25,
): Promise<{ mails: InboundMail[]; markSeen: (uids: number[]) => Promise<void>; close: () => Promise<void> }> {
  const senders = [...new Set(fromAddresses.map((a) => a.trim().toLowerCase()).filter(Boolean))].slice(0, 60);
  if (!mailConfigured() || !senders.length) return { mails: [], markSeen: async () => {}, close: async () => {} };
  const client = new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: { user: process.env.GMAIL_USER!.trim(), pass: appPassword() },
    logger: false,
  });
  await client.connect();
  const lock = await client.getMailboxLock('INBOX');
  const mails: InboundMail[] = [];
  try {
    const fromFilter = senders.length === 1 ? { from: senders[0] } : { or: senders.map((f) => ({ from: f })) };
    const uids = (await client.search({ seen: false, since: sinceDate, ...fromFilter }, { uid: true })) || [];
    const pick = (uids as number[]).slice(-maxMessages);
    if (pick.length) {
      for await (const msg of client.fetch(pick, { uid: true, source: true }, { uid: true })) {
        if (!msg.source) continue;
        const parsed = await simpleParser(msg.source);
        const fromAddr = parsed.from?.value?.[0]?.address?.toLowerCase() || '';
        const refs = Array.isArray(parsed.references) ? parsed.references : parsed.references ? [parsed.references] : [];
        mails.push({
          uid: msg.uid,
          messageId: parsed.messageId || `uid-${msg.uid}`,
          from: fromAddr,
          subject: parsed.subject || '',
          text: stripQuoted(parsed.text || ''),
          inReplyTo: parsed.inReplyTo || undefined,
          references: refs,
          date: (parsed.date || new Date()).toISOString(),
        });
      }
    }
  } catch (e) {
    lock.release();
    await client.logout().catch(() => {});
    throw e;
  }
  return {
    mails,
    markSeen: async (seenUids: number[]) => {
      if (seenUids.length) await client.messageFlagsAdd(seenUids, ['\\Seen'], { uid: true });
    },
    close: async () => {
      lock.release();
      await client.logout().catch(() => {});
    },
  };
}
