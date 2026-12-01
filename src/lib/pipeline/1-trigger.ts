// Stage 1 — Trigger: normalise every way work can enter the system
// (workbook upload, creator reply, no-reply timeout, manager decision).
import type { CampaignEvent, EventType } from '../types';

const TYPE_ALIASES: Record<string, EventType> = {
  reply: 'REPLY',
  creatorreply: 'REPLY',
  inbound: 'REPLY',
  message: 'REPLY',
  response: 'REPLY',
  timeout: 'TIMEOUT',
  noreply: 'TIMEOUT',
  noresponse: 'TIMEOUT',
  reminder: 'TIMEOUT',
  managerresolve: 'MANAGER_RESOLVE',
  resolve: 'MANAGER_RESOLVE',
  managerdecision: 'MANAGER_RESOLVE',
  decision: 'MANAGER_RESOLVE',
};

function pickString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string') return v;
    if (typeof v === 'number') return String(v);
  }
  return undefined;
}

export type TriggerResult = { ok: true; event: CampaignEvent } | { ok: false; error: string };

export function normalizeEvent(raw: unknown): TriggerResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Event payload must be a JSON object.' };
  }
  const obj = raw as Record<string, unknown>;
  const inviteId = pickString(obj, ['inviteId', 'invite_id', 'invitationId', 'invitation_id', 'id'])?.trim();
  const message = pickString(obj, ['message', 'body', 'reply', 'text', 'content', 'replyText']);
  const rawType = pickString(obj, ['type', 'event', 'eventType', 'event_type', 'action']);

  let type: EventType | undefined;
  if (rawType) {
    type = TYPE_ALIASES[rawType.toLowerCase().replace(/[^a-z]/g, '')];
    if (!type) {
      return {
        ok: false,
        error: `Unknown event type "${rawType}". Use one of: REPLY, TIMEOUT, MANAGER_RESOLVE.`,
      };
    }
  } else if (message !== undefined) {
    type = 'REPLY';
  } else {
    return { ok: false, error: 'Event "type" is required (REPLY, TIMEOUT or MANAGER_RESOLVE).' };
  }

  if (!inviteId) return { ok: false, error: '"inviteId" is required.' };

  if (type === 'REPLY') {
    if (!message || !message.trim()) {
      return { ok: false, error: `Reply text is required for REPLY events (inviteId ${inviteId}).` };
    }
    return { ok: true, event: { type, inviteId, message: message.trim() } };
  }

  if (type === 'MANAGER_RESOLVE') {
    const d = (pickString(obj, ['decision', 'resolution', 'outcome']) || '').toUpperCase();
    let decision: 'APPROVE' | 'REJECT' | undefined;
    if (/^(APPROVE|APPROVED|ACCEPT|CONFIRM|YES)/.test(d)) decision = 'APPROVE';
    else if (/^(REJECT|REJECTED|DECLINE|DENY|NO)/.test(d)) decision = 'REJECT';
    if (!decision) return { ok: false, error: 'MANAGER_RESOLVE needs "decision": "APPROVE" or "REJECT".' };
    return { ok: true, event: { type, inviteId, decision } };
  }

  return { ok: true, event: { type, inviteId } };
}
