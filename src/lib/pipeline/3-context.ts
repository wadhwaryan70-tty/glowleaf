// Stage 3 — Context: assemble everything the AI is allowed to see for one
// invitation: the campaign brief, the fee position, the negotiation counters
// and the full email thread so far.
import type { InvitationState } from '../types';

export interface InvitationContext {
  inviteId: string;
  creatorName: string;
  niche: string;
  brief: {
    campaign: string;
    product: string;
    deliverables: string;
    postingDeadline: string;
  };
  fees: {
    currentOfferedFee: number;
    standardFee: number;
    maxFee: number;
  };
  negotiation: {
    status: InvitationState['status'];
    counterCount: number;
    clarificationCount: number;
    reminderCount: number;
  };
  /** Terms that are inside the brief. Anything else is out of scope. */
  inScopeTerms: string[];
  threadHistory: string;
  latestReply: string;
}

export function buildContext(inv: InvitationState, latestReply: string): InvitationContext {
  const threadHistory = inv.thread
    .map((m) => {
      const who = m.direction === 'INBOUND_CREATOR' ? `CREATOR (${inv.creatorName})` : 'GLOWLEAF';
      return `--- ${who} · ${m.timestamp}\nSubject: ${m.subject}\n${m.body}`;
    })
    .join('\n\n');

  return {
    inviteId: inv.inviteId,
    creatorName: inv.creatorName,
    niche: inv.niche,
    brief: {
      campaign: inv.campaign,
      product: inv.product,
      deliverables: inv.deliverables,
      postingDeadline: inv.postingDeadline,
    },
    fees: {
      currentOfferedFee: inv.currentOfferedFee,
      standardFee: inv.standardFee,
      maxFee: inv.maxFee,
    },
    negotiation: {
      status: inv.status,
      counterCount: inv.counterCount,
      clarificationCount: inv.clarificationCount,
      reminderCount: inv.reminderCount,
    },
    inScopeTerms: [
      `Deliverables: ${inv.deliverables}`,
      `Posting deadline: ${inv.postingDeadline}`,
      `One-time creator fee in INR`,
      `Organic posting on the creator's own channels`,
    ],
    threadHistory,
    latestReply,
  };
}
