export type InviteStatus =
  | 'OUTREACH_SENT'
  | 'AWAITING_CLARIFICATION'
  | 'REMINDER_SENT'
  | 'CONFIRMED'
  | 'DECLINED'
  | 'NO_RESPONSE'
  | 'ESCALATED';

export type ReplyIntent =
  | 'ACCEPT'
  | 'COUNTER_OFFER'
  | 'OUT_OF_SCOPE_TERMS'
  | 'DECLINE'
  | 'OPT_OUT'
  | 'UNCLEAR';

export const TERMINAL_STATUSES: InviteStatus[] = ['CONFIRMED', 'DECLINED', 'NO_RESPONSE', 'ESCALATED'];

export interface CreatorRecord {
  id: string;
  name: string;
  email: string;
  niche: string;
  standardFee: number;
  maxFee: number;
}

export interface InvitationRow {
  inviteId: string;
  creatorRef: string;
  campaign: string;
  product: string;
  deliverables: string;
  postingDeadline: string;
  managerEmail: string;
  rowNumber: number;
}

export interface EmailMessage {
  id: string;
  timestamp: string;
  direction: 'OUTBOUND_CREATOR' | 'INBOUND_CREATOR' | 'OUTBOUND_MANAGER';
  to: string;
  from: string;
  subject: string;
  body: string;
  inviteId?: string;
  kind?:
    | 'INITIAL_OUTREACH'
    | 'CONFIRMATION'
    | 'COUNTER_OFFER'
    | 'CLARIFICATION'
    | 'REMINDER'
    | 'DECLINE_CLOSE'
    | 'DECLINE_ACK'
    | 'ESCALATION'
    | 'SUMMARY'
    | 'CREATOR_REPLY';
}

export interface AiClassification {
  intent: ReplyIntent;
  proposedFee: number | null;
  explicitFeeConfirmed: boolean;
  outOfScopeDetails: string | null;
  reasoning: string;
  source?: 'llm' | 'rules';
}

export interface InvitationState {
  inviteId: string;
  creatorId: string;
  creatorName: string;
  creatorEmail: string;
  niche: string;
  campaign: string;
  product: string;
  deliverables: string;
  postingDeadline: string;
  managerEmail: string;
  standardFee: number;
  maxFee: number;
  currentOfferedFee: number;
  agreedFee: number | null;
  status: InviteStatus;
  counterCount: number;
  clarificationCount: number;
  reminderCount: number;
  doNotContact: boolean;
  escalationReason: string | null;
  lastAiClassification: AiClassification | null;
  thread: EmailMessage[];
}

export interface CampaignState {
  id: string;
  version: number;
  createdAt: string;
  fileName: string;
  invitations: InvitationState[];
  outbox: EmailMessage[];
  summarySent: boolean;
  summaryText: string;
}

export type EventType = 'REPLY' | 'TIMEOUT' | 'MANAGER_RESOLVE';

export interface CampaignEvent {
  type: EventType;
  inviteId: string;
  message?: string;
  decision?: 'APPROVE' | 'REJECT';
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}
