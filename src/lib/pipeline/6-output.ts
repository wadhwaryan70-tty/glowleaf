// Stage 6 — Output: format every outbound email (creator mails tagged
// [INV-XXX], manager escalations "ESCALATION [INV-XXX]") and the consolidated
// "Creator outreach summary".
import type { CampaignState, EmailMessage, InvitationState } from '../types';
import { TERMINAL_STATUSES } from '../types';
import { senderAddress } from '../mail/transport';

export const SENDER = 'partnerships@glowleaf.in';
export const SUMMARY_SUBJECT = 'Creator outreach summary';

export function creatorSubject(inv: InvitationState): string {
  const product = inv.product && inv.product !== inv.campaign ? ` (${inv.product})` : '';
  return `[${inv.inviteId}] Glowleaf Campaign Collaboration: ${inv.campaign}${product}`;
}

export function escalationSubject(inviteId: string): string {
  return `ESCALATION [${inviteId}]`;
}

/** Guarantee the [INV-XXX] prefix on every creator email (subject audit). */
export function auditCreatorSubject(subject: string, inviteId: string): string {
  return subject.startsWith(`[${inviteId}]`) ? subject : `[${inviteId}] ${subject}`;
}

function firstName(name: string) {
  return (name || 'there').split(/\s+/)[0];
}

function productLine(inv: InvitationState) {
  return inv.product && inv.product !== inv.campaign ? `${inv.product}` : `the ${inv.campaign} range`;
}

const SIGN_OFF = `\n\nWarmly,\nGlowleaf Creator Partnerships\nMumbai`;

export const bodies = {
  initial(inv: InvitationState) {
    return (
      `Hi ${firstName(inv.creatorName)},\n\n` +
      `We're Glowleaf, a Mumbai skincare brand, and we'd love to partner with you on our ${inv.campaign} campaign featuring ${productLine(inv)}.\n\n` +
      `Deliverables: ${inv.deliverables}\n` +
      `Posting deadline: ${inv.postingDeadline}\n` +
      `Fee: ₹${inv.currentOfferedFee}\n\n` +
      `If this works for you, just reply confirming the fee of ₹${inv.currentOfferedFee} and we'll lock it in.` +
      SIGN_OFF
    );
  },
  confirmation(inv: InvitationState, fee: number) {
    return (
      `Hi ${firstName(inv.creatorName)},\n\n` +
      `Wonderful, we're confirmed. Here is what we've locked in for ${inv.campaign}:\n\n` +
      `Deliverables: ${inv.deliverables}\n` +
      `Posting deadline: ${inv.postingDeadline}\n` +
      `Agreed fee: ₹${fee}\n\n` +
      `We'll share product shipping details and the creative brief shortly. Thank you for collaborating with Glowleaf.` +
      SIGN_OFF
    );
  },
  counter(inv: InvitationState) {
    return (
      `Hi ${firstName(inv.creatorName)},\n\n` +
      `Thank you for coming back to us. We truly value your work, but ₹${inv.maxFee} is our maximum approved rate for this campaign.\n\n` +
      `Deliverables: ${inv.deliverables}\n` +
      `Posting deadline: ${inv.postingDeadline}\n` +
      `Fee: ₹${inv.maxFee}\n\n` +
      `If ₹${inv.maxFee} works for you, reply to confirm and we'll lock it in.` +
      SIGN_OFF
    );
  },
  clarification(inv: InvitationState, askForFigure: boolean) {
    const ask = askForFigure
      ? `Could you share the exact fee (in ₹) you have in mind? For reference, our current offer is ₹${inv.currentOfferedFee}.`
      : `Could you please confirm explicitly that you accept the fee of ₹${inv.currentOfferedFee} for these deliverables?`;
    return (
      `Hi ${firstName(inv.creatorName)},\n\n` +
      `Thanks for your reply! Just to make sure we're aligned before we lock anything in:\n\n` +
      `Deliverables: ${inv.deliverables}\n` +
      `Posting deadline: ${inv.postingDeadline}\n` +
      `Fee: ₹${inv.currentOfferedFee}\n\n` +
      ask +
      SIGN_OFF
    );
  },
  reminder(inv: InvitationState) {
    return (
      `Hi ${firstName(inv.creatorName)},\n\n` +
      `A gentle reminder about our ${inv.campaign} collaboration invitation. We're offering ₹${inv.currentOfferedFee} for ${inv.deliverables}, to be posted by ${inv.postingDeadline}.\n\n` +
      `We'd love to hear from you either way.` +
      SIGN_OFF
    );
  },
  declineClose(inv: InvitationState, reason: 'above_max' | 'unclear' | 'manager') {
    const line =
      reason === 'above_max'
        ? `We understand your rate is above our approved budget of ₹${inv.maxFee} for this campaign, so we'll close this one out for now.`
        : reason === 'unclear'
          ? `As we weren't able to confirm the details, we'll close this invitation for now.`
          : `After review, we're unable to accommodate the additional terms you requested, so we'll close this invitation for now.`;
    return (
      `Hi ${firstName(inv.creatorName)},\n\n` +
      `Thank you for your time and interest in Glowleaf. ${line}\n\n` +
      `We hope to work together on a future campaign.` +
      SIGN_OFF
    );
  },
  declineAck(inv: InvitationState) {
    return (
      `Hi ${firstName(inv.creatorName)},\n\n` +
      `Thank you for letting us know. We completely understand and have closed this invitation. ` +
      `We'd be glad to reach out about a future campaign if it's a better fit.` +
      SIGN_OFF
    );
  },
  escalation(inv: InvitationState, quote: string, details: string) {
    return (
      `Manager review needed: a creator has asked for terms that are not in the campaign brief.\n` +
      `The system has neither agreed to nor refused these terms. No reply has been sent to the creator.\n\n` +
      `Invite ID: ${inv.inviteId}\n` +
      `Creator: ${inv.creatorName} (${inv.creatorId}) <${inv.creatorEmail}>\n` +
      `Campaign: ${inv.campaign}\n` +
      `Deliverables: ${inv.deliverables}\n` +
      `Posting deadline: ${inv.postingDeadline}\n\n` +
      `Requested out-of-scope terms: ${details}\n` +
      `Fee status: current offer ₹${inv.currentOfferedFee} / max approved ₹${inv.maxFee} (standard ₹${inv.standardFee})\n\n` +
      `Creator's exact words:\n"${quote}"\n\n` +
      `To decide, just reply to this email with APPROVE (confirm the deal at the current fee) or REJECT (politely close the thread). The agent will act on your reply automatically. You can also use the Approve / Reject buttons in the Glowleaf Creator Operations console.`
    );
  },
};

let msgSeq = 0;
export function newMessageId(): string {
  msgSeq = (msgSeq + 1) % 1e6;
  return `MSG-${Date.now().toString(36).toUpperCase()}-${msgSeq.toString().padStart(4, '0')}`;
}

export function makeEmail(partial: Omit<EmailMessage, 'id' | 'timestamp'>): EmailMessage {
  return { id: newMessageId(), timestamp: new Date().toISOString(), ...partial };
}

export function isTerminal(inv: InvitationState): boolean {
  return TERMINAL_STATUSES.includes(inv.status);
}

/** One line per invitation in input order: "INV-001 | CONFIRMED | 12000" or "INV-002 | DECLINED | -". */
export function buildSummaryText(invitations: InvitationState[]): string {
  return invitations
    .map((inv) => {
      const fee = inv.status === 'CONFIRMED' && inv.agreedFee !== null ? String(Math.round(inv.agreedFee)) : '-';
      return `${inv.inviteId} | ${inv.status} | ${fee}`;
    })
    .join('\n');
}

/**
 * Refresh summaryText; when every invitation is terminal, send (or re-send if
 * the text changed) the consolidated summary to each distinct manager email.
 */
export function refreshSummary(state: CampaignState): EmailMessage[] {
  const previous = state.summaryText;
  state.summaryText = buildSummaryText(state.invitations);
  const allDone = state.invitations.length > 0 && state.invitations.every(isTerminal);
  if (!allDone) return [];
  if (state.summarySent && previous === state.summaryText) return [];
  const managers = [...new Set(state.invitations.map((i) => i.managerEmail.toLowerCase()))];
  const sent = managers.map((to) =>
    makeEmail({
      direction: 'OUTBOUND_MANAGER',
      to,
      from: senderAddress(),
      subject: SUMMARY_SUBJECT,
      body: state.summaryText,
      kind: 'SUMMARY',
    }),
  );
  state.outbox.push(...sent);
  state.summarySent = true;
  return sent;
}
