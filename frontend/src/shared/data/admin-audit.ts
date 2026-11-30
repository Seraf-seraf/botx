import type {AdminState, AuditEvent} from './admin-contracts';

function copyEvent(event: AuditEvent): AuditEvent {
  return {...event, before: {...event.before}, after: {...event.after}};
}

export function appendAuditEvent(state: AdminState, event: AuditEvent): AdminState {
  if (state.auditStatus === 'error') throw new Error('Audit history is unavailable');
  if (!event.id.trim() || !event.requestId.trim() || !event.reason.trim()) throw new Error('Audit event requires an id, request id and reason');
  if (state.auditEvents.some((item) => item.id === event.id || item.requestId === event.requestId)) throw new Error('Duplicate audit event id or request id');
  return {...state, auditEvents: [...state.auditEvents, copyEvent(event)]};
}

export function selectAuditEvents(state: AdminState): readonly AuditEvent[] {
  return state.auditEvents.map(copyEvent);
}

export function selectAuditEvent(state: AdminState, id: string): AuditEvent | undefined {
  const event = state.auditEvents.find((item) => item.id === id);
  return event ? copyEvent(event) : undefined;
}
