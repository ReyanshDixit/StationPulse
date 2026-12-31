/**
 * StationPulse Multi-Stream Agent Orchestrator.
 * Coordinates triage, driver impact, diagnostics, escalation, and verification
 * streams while enforcing strict FSM transitions, deterministic safety gates,
 * and append-only hash-chained audit logging.
 */

import { generateId, appendAuditEvent, withTransaction, verifyAuditChain, verifyAuditHistory } from '../db/database.js';
import { canTransition, assertTransition } from '../shared/state-machine.js';
import { shouldEscalate } from '../domain/safety-gate.js';
import { runTriageStream,persistTriageRun,markTriageAborted } from './streams/triage-stream.js';
import { runDriverImpactStream } from './streams/driver-stream.js';
import { runDiagnosticsStream } from './streams/diagnostics-stream.js';
import { runEscalationStream } from './streams/escalation-stream.js';
import { runVerificationStreamCore } from './streams/verification-stream.js';
import { triageBasis,assertCurrentIncident,streamError } from './streams/boundary.js';

function loadIncidentOrThrow(db, incidentId) {
  const incident = db.prepare('SELECT * FROM incidents WHERE id = ?').get(incidentId);
  if (!incident) {
    const err = new Error(`Incident not found: ${incidentId}`);
    err.statusCode = 404;
    err.code = 'INCIDENT_NOT_FOUND';
    throw err;
  }
  return incident;
}

/**
 * Execute triage -> driver_impact -> (escalation | guided_checks | needs_info).
 */
export async function runTriageOrchestration(
  db,
  incidentId,
  { actorRole = 'agent', actorName = 'StationPulse Orchestrator', requestId = null, logger = null } = {}
) {
  if (!verifyAuditChain(db).valid || !verifyAuditHistory(db).valid) throw Object.assign(new Error('Audit integrity or semantic history check failed'),{statusCode:409,code:'AUDIT_CHAIN_INVALID'});
  let incident = loadIncidentOrThrow(db, incidentId);
  if (incident.state === 'CLOSED') throw Object.assign(new Error('Incident is terminal'),{statusCode:409,code:'TERMINAL_STATE'});
  if (!['REPORTED','NEEDS_INFO','TRIAGING'].includes(incident.state)) throw streamError('STREAM_STATE_DENIED','Triage is not permitted in the current incident state.');
  assertCurrentIncident(db,incident,['REPORTED','NEEDS_INFO','TRIAGING']);
  const nowIso = new Date().toISOString();

  // Move REPORTED / NEEDS_INFO -> TRIAGING when permitted
  if (incident.state === 'REPORTED' || incident.state === 'NEEDS_INFO') {
    withTransaction(db,()=>{
    assertTransition(incident.state, 'TRIAGING', 'start triage orchestration');
    const prevState = incident.state;
    db.prepare(
      `UPDATE incidents
       SET state = 'TRIAGING', first_response_at = COALESCE(first_response_at, ?), updated_at = ?
       WHERE id = ?`
    ).run(nowIso, nowIso, incident.id);

    appendAuditEvent(db, {
      incidentId: incident.id,
      eventType: 'STATE_CHANGED',
      fromState: prevState,
      toState: 'TRIAGING',
      actorRole,
      actorName,
      payload: { reason: 'Triage orchestration started' },
      createdAt: nowIso,
    });

    });
    incident = loadIncidentOrThrow(db, incidentId);
  }

  // 1. Triage stream
  const basis=triageBasis(db,incident);
  const triage = await runTriageStream(db, incident,{persist:false,requestId,logger});
  try { return withTransaction(db,()=>{
  const current=loadIncidentOrThrow(db,incidentId);
  if (JSON.stringify(current)!==JSON.stringify(incident) || triageBasis(db,current)!==basis || !verifyAuditChain(db).valid || !verifyAuditHistory(db).valid) throw streamError('STALE_TRIAGE','Incident evidence, scoped telemetry, bay state, freshness or audit changed during triage.');
  persistTriageRun(db,triage.agent_run);
  const safetyResult=triage.safety_result;
  const telemetryData = triage.telemetry_result;
  const telemetry = telemetryData?.telemetry || null;
  const telemetryFresh = Boolean(telemetryData?.fresh);
  const telemetryAgeMinutes = telemetryData?.age_minutes ?? null;

  // Record TELEMETRY_REF evidence if a snapshot was read
  if (telemetry) {
    db.prepare(`
      INSERT INTO evidence (id, incident_id, type, actor_role, actor_name, summary, payload_json, created_at)
      VALUES (?, ?, 'TELEMETRY_REF', ?, ?, ?, ?, ?)
    `).run(
      generateId('ev'),
      incident.id,
      actorRole,
      actorName,
      `${telemetryFresh ? 'Fresh' : 'Stale'} telemetry snapshot read: mains ${telemetry.mains_voltage_v}V, output ${telemetry.output_voltage_v}V / ${telemetry.output_current_a}A, pack temp ${telemetry.pack_temp_c}°C${telemetry.error_code ? `, ${telemetry.error_code}` : ''}.`,
      JSON.stringify({
        telemetry_id: telemetry.id,
        fresh: telemetryFresh,
        age_minutes: telemetryAgeMinutes,
      }),
      new Date().toISOString()
    );
  }

  // 2. Driver impact stream (marks bays UNAVAILABLE/LOCKED_SAFETY & ranks backups)
  const driverImpact = runDriverImpactStream(db, incident, {
    safetyLock: safetyResult.safetyLock,
    reason: safetyResult.safetyLock
      ? `${incident.code}: Safety lock — ${safetyResult.flags.map((f) => f.code).join(', ')}`
      : `${incident.code}: Bay marked unavailable pending triage/checks`,
  });

  // 3. Deterministic escalation evaluation
  const failedChecksCount = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM check_executions WHERE incident_id = ? AND outcome = 'FAIL'`
    )
    .get(incident.id).cnt;
  const failedVerificationsCount = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM verification_checks WHERE incident_id = ? AND result = 'FAIL'`
    )
    .get(incident.id).cnt;

  const escalationCheck = shouldEscalate({
    confidence: triage.output.confidence,
    failedChecksCount,
    failedVerificationsCount,
    safetyResult,
    telemetryFresh,
    category: incident.category,
    telemetryAgeMinutes,
  });

  let nextState = incident.state;
  let escalation = null;
  let safetyLockedFlag = incident.safety_locked ? 1 : 0;

  if (escalationCheck.escalate) {
    nextState = 'ESCALATED';
    const escalationReason = escalationCheck.reasons.join(' ');
    escalation = runEscalationStream(db, incident, {
      priority: escalationCheck.priority,
      reason: escalationReason,
      safetyFlags: safetyResult.flags,
    });

    if (safetyResult.safetyLock) {
      safetyLockedFlag = 1;
      db.prepare(`
        INSERT INTO evidence (id, incident_id, type, actor_role, actor_name, summary, payload_json, created_at)
        VALUES (?, ?, 'SAFETY_LOCK', 'system', 'Safety Gate', ?, ?, ?)
      `).run(
        generateId('ev'),
        incident.id,
        `External Safety Gate locked affected bay(s) and blocked guided checks due to ${safetyResult.flags.map((f) => f.code).join(', ')}.`,
        JSON.stringify({ flags: safetyResult.flags }),
        new Date().toISOString()
      );
    }
  } else if (!triage.guidance_allowed) {
    nextState = 'NEEDS_INFO';
  } else {
    nextState = 'GUIDED_CHECKS';
  }

  // Upgrade severity to CRITICAL if safety lock triggered
  const updatedSeverity = safetyResult.safetyLock
    ? 'CRITICAL'
    : escalationCheck.priority === 'P2_URGENT' && incident.severity === 'LOW'
      ? 'MEDIUM'
      : incident.severity;

  const prevState = incident.state;
  const finalState =
    prevState === nextState
      ? prevState
      : canTransition(prevState, nextState)
        ? nextState
        : prevState;

  if (finalState !== prevState) {
    assertTransition(prevState, finalState, 'triage orchestration outcome');
  }

  const updateTime = new Date().toISOString();
  db.prepare(`
    UPDATE incidents
    SET state = ?,
        severity = ?,
        likely_causes_json = ?,
        confidence = ?,
        missing_info_questions_json = ?,
        recommended_check_ids_json = ?,
        safety_flags_json = ?,
        safety_locked = ?,
        affected_capacity_slots = ?,
        first_response_at = COALESCE(first_response_at, ?),
        updated_at = ?
    WHERE id = ?
  `).run(
    finalState,
    updatedSeverity,
    JSON.stringify(triage.output.likely_causes),
    triage.output.confidence,
    JSON.stringify(triage.output.missing_info_questions),
    JSON.stringify(safetyResult.safetyLock ? [] : triage.output.recommended_check_ids),
    JSON.stringify(safetyResult.flags),
    safetyLockedFlag,
    driverImpact.affected_capacity_slots,
    updateTime,
    updateTime,
    incident.id
  );

  appendAuditEvent(db, {
    incidentId: incident.id,
    eventType: escalationCheck.escalate && safetyResult.safetyLock ? 'SAFETY_ESCALATION' : 'STATE_CHANGED',
    fromState: prevState,
    toState: finalState,
    actorRole: safetyResult.safetyLock ? 'system' : actorRole,
    actorName: safetyResult.safetyLock ? 'Safety Gate' : actorName,
    payload: {
      engine: triage.engine,
      ...(triage.output.model_trace ? { model_advisory:triage.output.model_trace } : {}),
      confidence: triage.output.confidence,
      recommended_checks: safetyResult.safetyLock ? [] : triage.output.recommended_check_ids,
      safety_flags: safetyResult.flags.map((f) => f.code),
      escalated: escalationCheck.escalate,
      escalation_reasons: escalationCheck.reasons,
      auto_dispatched: false,
      handoff_id: escalation?.handoff?.handoff_id || null,
    },
    createdAt: updateTime,
  });

  return {
    incident_id: incident.id,
    engine: triage.engine,
    triage,
    driver_impact: driverImpact,
    escalation,
    next_state: finalState,
    safety_result: safetyResult,
  };
  }); } catch(err) { markTriageAborted(db,triage.agent_run.id); throw err; }
}

/**
 * Evaluate guided check outcomes via the diagnostics stream + safety gate.
 */
export function runDiagnosticsAfterCheck(db, incidentId, checkExecution) {
  return withTransaction(db,()=>{
  const incident = loadIncidentOrThrow(db, incidentId);
  const diag = runDiagnosticsStream(db, incident, checkExecution);

  if (diag.escalate && !incident.active_handoff_id) {
    runEscalationStream(db, incident, {
      priority: diag.priority,
      reason: diag.reason,
      safetyFlags: diag.safety_result.flags,
    });
  }

  return {
    recommended_next_state: diag.recommended_next_state,
    escalate: diag.escalate,
    reason: diag.reason,
    agent_run: diag.agent_run,
    priority: diag.priority,
    safety_result: diag.safety_result,
  };
  });
}

/**
 * Execute the verification stream (invokes run_health_verification_check tool
 * and evaluates evaluateVerificationGate).
 */
export function runVerificationStream(
  db,
  incidentId,
  { actorRole = 'agent', actorName = 'Verification Stream', mode = 'AUTO', note = '', requestId = null } = {}
) {
  const incident = loadIncidentOrThrow(db, incidentId);
  assertCurrentIncident(db,incident,['VERIFYING']);
  const result = runVerificationStreamCore(db, incident, {
    actorRole,
    actorName,
    mode,
    note,
    requestId,
  });

  return {
    verification_check: result.verification_check,
    gate: result.gate,
    recommended_next_state: result.recommended_next_state,
    agent_run: result.agent_run,
  };
}
