/**
 * Explicit Incident State Machine for StationPulse (Track 3: Station Back in Service).
 * All transitions are deterministic and validated strictly outside the LLM.
 */

export const INCIDENT_STATES = [
  'REPORTED',
  'TRIAGING',
  'NEEDS_INFO',
  'GUIDED_CHECKS',
  'ESCALATED',
  'TECH_ASSIGNED',
  'IN_REPAIR',
  'AWAITING_REPAIR',
  'VERIFYING',
  'VERIFIED',
  'CLOSED',
];

export const TERMINAL_STATES = new Set(['CLOSED']);
export const ACTIVE_STATES = new Set(INCIDENT_STATES.filter((s) => !TERMINAL_STATES.has(s)));

export const ALLOWED_TRANSITIONS = {
  REPORTED: ['TRIAGING', 'ESCALATED'],
  TRIAGING: ['NEEDS_INFO', 'GUIDED_CHECKS', 'ESCALATED'],
  NEEDS_INFO: ['TRIAGING', 'ESCALATED'],
  GUIDED_CHECKS: ['AWAITING_REPAIR', 'ESCALATED', 'VERIFYING', 'NEEDS_INFO'],
  ESCALATED: ['TECH_ASSIGNED', 'AWAITING_REPAIR'],
  TECH_ASSIGNED: ['IN_REPAIR', 'ESCALATED'],
  IN_REPAIR: ['AWAITING_REPAIR', 'VERIFYING', 'ESCALATED'],
  AWAITING_REPAIR: ['IN_REPAIR', 'VERIFYING', 'ESCALATED'],
  VERIFYING: ['VERIFIED', 'IN_REPAIR', 'ESCALATED'],
  VERIFIED: ['CLOSED', 'IN_REPAIR'],
  CLOSED: [],
};

export function canTransition(fromState, toState) {
  const allowed = ALLOWED_TRANSITIONS[fromState];
  if (!allowed) return false;
  return allowed.includes(toState);
}

export function assertTransition(fromState, toState, context = '') {
  if (!INCIDENT_STATES.includes(fromState)) {
    const err = new Error(`Unknown source state: ${fromState}`);
    err.statusCode = 400;
    err.code = 'INVALID_STATE';
    throw err;
  }
  if (!INCIDENT_STATES.includes(toState)) {
    const err = new Error(`Unknown target state: ${toState}`);
    err.statusCode = 400;
    err.code = 'INVALID_STATE';
    throw err;
  }
  if (TERMINAL_STATES.has(fromState)) {
    const err = new Error(`Incident is in terminal state ${fromState}; reopen is prohibited (create a linked incident).`);
    err.statusCode = 409;
    err.code = 'TERMINAL_STATE';
    throw err;
  }
  if (!canTransition(fromState, toState)) {
    const err = new Error(
      `Invalid state transition: ${fromState} -> ${toState}${context ? ` (${context})` : ''}. Allowed: [${(ALLOWED_TRANSITIONS[fromState] || []).join(', ')}]`
    );
    err.statusCode = 409;
    err.code = 'INVALID_TRANSITION';
    err.details = { fromState, toState, allowed: ALLOWED_TRANSITIONS[fromState] || [] };
    throw err;
  }
  return true;
}

export const STATE_LABELS = {
  REPORTED: 'Reported',
  TRIAGING: 'Triaging',
  NEEDS_INFO: 'Needs Info',
  GUIDED_CHECKS: 'Guided Checks',
  ESCALATED: 'Escalated',
  TECH_ASSIGNED: 'Tech Assigned',
  IN_REPAIR: 'In Repair',
  AWAITING_REPAIR: 'Awaiting Repair',
  VERIFYING: 'Verifying',
  VERIFIED: 'Verified',
  CLOSED: 'Closed',
};
