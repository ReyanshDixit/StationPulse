import { CONFIG, isDemoMode } from '../config.js';
import {
  appendAuditEvent,
  generateId,
  refreshStationStatus,
  safeJsonParse,
  verifyAuditChain,
  verifyAuditHistory,
  withTransaction,
  withAuthorizedClosure,
} from '../db/database.js';
import { APPROVED_CHECKS, APPROVED_CHECK_MAP } from '../shared/catalog.js';
import { assertValid, HUMAN_ROLES, SCHEMAS } from '../shared/schemas.js';
import { ALLOWED_TRANSITIONS, assertTransition, canTransition } from '../shared/state-machine.js';
import { detectHazards, evaluateScopedSafety } from '../domain/safety-gate.js';
import { evaluateClosureGate, evaluateVerificationCheckRecord, evaluateVerificationGate } from '../domain/closure-gate.js';
import { invokeTool, containsCredentialText } from '../agent/tools.js';
import { scopedStreamSafety } from '../agent/streams/boundary.js';
import {
  runDiagnosticsAfterCheck,
  runTriageOrchestration,
  runVerificationStream,
} from '../agent/orchestrator.js';
import {
  computeTelemetryFreshness,
  createHttpError,
  getDriverAlternatives,
  getStationDetail,
  listStations,
} from './station-service.js';

function assertSyntheticPayload(payload) {
  if (containsCredentialText(payload)) throw createHttpError(400, 'SYNTHETIC_DATA_REQUIRED', 'Credential-like or malformed values are not permitted in simulated records');
}

function defaultSeverityForCategory(category) {
  switch (category) {
    case 'THERMAL_ALERT':
      return 'CRITICAL';
    case 'POWER_OUTAGE':
      return 'HIGH';
    case 'NETWORK_OFFLINE':
      return 'LOW';
    default:
      return 'MEDIUM';
  }
}

function allocateNextIncidentCode(db) {
  // Compute max numeric suffix instead of relying on ORDER BY created_at DESC
  // (seeded demo incidents have older timestamps on higher incident codes).
  const rows = db.prepare('SELECT code FROM incidents').iterate();
  let maxNum = 1000;
  for (const r of rows) {
    const match = String(r.code || '').match(/(\d+)$/);
    if (match) {
      const n = Number(match[1]);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  return `INC-${maxNum + 1}`;
}

function hydrateIncident(row) {
  if (!row) return null;
  const affectedBayIds = safeJsonParse(row.affected_bay_ids_json, []);
  const symptoms = safeJsonParse(row.symptoms_json, []);
  const likelyCauses = safeJsonParse(row.likely_causes_json, []);
  const missingInfoQuestions = safeJsonParse(row.missing_info_questions_json, []);
  const recommendedCheckIds = safeJsonParse(row.recommended_check_ids_json, []);
  const safetyFlags = safeJsonParse(row.safety_flags_json, []);

  return {
    id: row.id,
    code: row.code,
    station_id: row.station_id,
    ...(row.station_name ? { station_name: row.station_name } : {}),
    ...(row.station_area ? { station_area: row.station_area } : {}),
    ...(row.station_status ? { station_status: row.station_status } : {}),
    affected_bay_ids: affectedBayIds,
    category: row.category,
    severity: row.severity,
    state: row.state,
    title: row.title,
    description: row.description,
    symptoms,
    reporter_role: row.reporter_role,
    reporter_name: row.reporter_name,
    likely_causes: likelyCauses,
    confidence: row.confidence,
    missing_info_questions: missingInfoQuestions,
    recommended_check_ids: recommendedCheckIds,
    safety_flags: safetyFlags,
    safety_locked: Boolean(row.safety_locked),
    active_handoff_id: row.active_handoff_id,
    affected_capacity_slots: row.affected_capacity_slots,
    duplicate_count: row.duplicate_count,
    is_duplicate_of: row.is_duplicate_of,
    created_at: row.created_at,
    updated_at: row.updated_at,
    first_response_at: row.first_response_at,
    restored_at: row.restored_at,
    closed_at: row.closed_at,
    sim_time_to_restore_min: row.sim_time_to_restore_min,
  };
}

function hydrateEvidence(row) {
  return {
    id: row.id,
    incident_id: row.incident_id,
    type: row.type,
    actor_role: row.actor_role,
    actor_name: row.actor_name,
    summary: row.summary,
    payload: safeJsonParse(row.payload_json, {}),
    created_at: row.created_at,
  };
}

function hydrateVerificationCheck(row, nowMs = Date.now()) {
  if (!row) return null;
  return {
    id: row.id,
    incident_id: row.incident_id,
    station_id: row.station_id,
    bay_ids: safeJsonParse(row.bay_ids_json, []),
    health_ok: Boolean(row.health_ok),
    charge_cycle_ok: Boolean(row.charge_cycle_ok),
    soh_ok: Boolean(row.soh_ok),
    voltage_v: row.voltage_v,
    current_a: row.current_a,
    temp_c: row.temp_c,
    result: row.result,
    verification_mode: row.verification_mode || 'AUTO',
    failure_reasons: safeJsonParse(row.failure_reasons_json, []),
    performed_by_role: row.performed_by_role,
    performed_by_name: row.performed_by_name,
    note: row.note,
    is_simulated: Boolean(row.is_simulated),
    observed_at: row.observed_at,
    expires_at: row.expires_at,
    evaluation: evaluateVerificationCheckRecord(row, { nowMs }),
  };
}

function hydrateConfirmation(row) {
  return {
    id: row.id,
    incident_id: row.incident_id,
    verification_check_id: row.verification_check_id,
    confirmed_by: row.confirmed_by,
    role: row.role,
    decision: row.decision,
    attestation: Boolean(row.attestation),
    note: row.note,
    confirmed_at: row.confirmed_at,
  };
}

function hydrateHandoff(row) {
  if (!row) return null;
  return {
    id: row.id,
    incident_id: row.incident_id,
    priority: row.priority,
    status: row.status,
    reason: row.reason,
    required_skills: safeJsonParse(row.required_skills_json, []),
    safety_precautions: safeJsonParse(row.safety_precautions_json, []),
    dossier: safeJsonParse(row.dossier_json, {}),
    assigned_tech_name: row.assigned_tech_name,
    assigned_by: row.assigned_by,
    eta_minutes: row.eta_minutes,
    created_at: row.created_at,
    assigned_at: row.assigned_at,
    updated_at: row.updated_at,
  };
}

function hydrateAgentRun(row) {
  return {
    id: row.id,
    incident_id: row.incident_id,
    stream: row.stream,
    engine: row.engine,
    confidence: row.confidence,
    summary: row.summary,
    structured_output: safeJsonParse(row.structured_output_json, {}),
    safety_verdict: safeJsonParse(row.safety_verdict_json, {}),
    duration_ms: row.duration_ms,
    created_at: row.created_at,
  };
}

function hydrateToolInvocation(row) {
  return {
    id: row.id,
    agent_run_id: row.agent_run_id,
    incident_id: row.incident_id,
    tool_name: row.tool_name,
    input: safeJsonParse(row.input_json, {}),
    output: safeJsonParse(row.output_json, {}),
    validation_ok: Boolean(row.validation_ok),
    error_message: row.error_message,
    duration_ms: row.duration_ms,
    created_at: row.created_at,
  };
}

function hydrateAuditEvent(row) {
  return {
    seq: row.seq,
    event_id: row.event_id,
    incident_id: row.incident_id,
    event_type: row.event_type,
    from_state: row.from_state,
    to_state: row.to_state,
    actor_role: row.actor_role,
    actor_name: row.actor_name,
    payload: safeJsonParse(row.payload_json, {}),
    prev_hash: row.prev_hash,
    event_hash: row.event_hash,
    created_at: row.created_at,
  };
}

function findIncidentRow(db, idOrCode) {
  const row = db
    .prepare('SELECT i.* FROM incidents i JOIN stations s ON s.id=i.station_id WHERE s.is_simulated=1 AND (i.id=? OR UPPER(i.code)=UPPER(?)) LIMIT 1')
    .get(idOrCode, idOrCode);
  if (!row) {
    throw createHttpError(404, 'INCIDENT_NOT_FOUND', `Incident not found: ${idOrCode}`);
  }
  return row;
}

function computeAffectedCapacitySlots(db, stationId, affectedBayIds) {
  const station = db.prepare('SELECT swaps_per_bay_per_hour FROM stations WHERE id = ?').get(stationId);
  const rate = station?.swaps_per_bay_per_hour ?? CONFIG.SWAPS_PER_BAY_PER_HOUR;
  return rate * affectedBayIds.length;
}

function mergeSafetyFlags(existingFlags, newFlags) {
  const merged = [...(Array.isArray(existingFlags) ? existingFlags : [])];
  const seenCodes = new Set(merged.map((f) => f.code));
  for (const flag of Array.isArray(newFlags) ? newFlags : []) {
    if (!seenCodes.has(flag.code)) {
      merged.push(flag);
      seenCodes.add(flag.code);
    }
  }
  return merged;
}

function applySafetyLockAndEscalate(db, row, flags, actorRole, actorName, reasonText) {
  if (row.state === 'VERIFIED') {
    const time=new Date().toISOString();
    assertTransition(row.state,'IN_REPAIR');
    db.prepare("UPDATE incidents SET state='IN_REPAIR',updated_at=? WHERE id=?").run(time,row.id);
    appendAuditEvent(db,{incidentId:row.id,eventType:'STATE_CHANGED',fromState:'VERIFIED',toState:'IN_REPAIR',actorRole,actorName,payload:{reason:'New hazard invalidates verification'},createdAt:time});
    row=db.prepare('SELECT * FROM incidents WHERE id=?').get(row.id);
  }
  const nowIso = new Date().toISOString();
  const affectedBayIds = safeJsonParse(row.affected_bay_ids_json, []);
  const existingFlags = safeJsonParse(row.safety_flags_json, []);
  const mergedFlags = mergeSafetyFlags(existingFlags, flags);

  const shouldTransition = row.state !== 'ESCALATED' && canTransition(row.state, 'ESCALATED');
  const nextState = shouldTransition ? 'ESCALATED' : row.state;

  db.prepare(`
    UPDATE incidents
    SET state = ?,
        severity = 'CRITICAL',
        safety_locked = 1,
        safety_flags_json = ?,
        recommended_check_ids_json = '[]',
        updated_at = ?
    WHERE id = ?
  `).run(nextState, JSON.stringify(mergedFlags), nowIso, row.id);

  if (affectedBayIds.length > 0) {
    const lockResult=invokeTool(db, {
      toolName: 'update_bay_availability',
      incidentId: row.id,
      input: {
        station_id: row.station_id,
        bay_ids: affectedBayIds,
        status: 'LOCKED_SAFETY',
        reason: `Safety lock: ${flags.map((f) => f.code).join(', ')}`,
      },
    });
    if (!lockResult.ok) throw new Error('Safety lock bay update failed');
  }

  db.prepare(`
    INSERT INTO evidence (id, incident_id, type, actor_role, actor_name, summary, payload_json, created_at)
    VALUES (?, ?, 'SAFETY_LOCK', 'system', 'Safety Gate', ?, ?, ?)
  `).run(
    generateId('ev'),
    row.id,
    `External Safety Gate locked bay(s) ${affectedBayIds.join(', ')} and blocked guided checks: ${flags.map((f) => f.code).join(', ')}.`,
    JSON.stringify({ flags, reason: reasonText }),
    nowIso,
  );

  let handoff = null;
  const existingHandoff = row.active_handoff_id && db.prepare('SELECT * FROM handoffs WHERE id = ? AND incident_id = ?').get(row.active_handoff_id, row.id);
  if (!existingHandoff || existingHandoff.status === 'DRAFT') {
    const hoTool = invokeTool(db, {
      toolName: 'prepare_technician_handoff',
      incidentId: row.id,
      input: {
        incident_id: row.id,
        priority: 'P1_SAFETY',
        reason: reasonText,
        required_skills: ['High-voltage certified technician', 'Thermal imaging camera', 'LOTO kit'],
        safety_precautions: ['Simulated safety lock; human review required'],
      },
    });
    if (!hoTool?.ok || !hoTool.output?.handoff_id) throw createHttpError(409, 'HANDOFF_FAILED', 'Bounded draft creation failed');
    db.prepare('UPDATE incidents SET active_handoff_id = ?, updated_at = ? WHERE id = ?').run(hoTool.output.handoff_id, nowIso, row.id);
    handoff = hydrateHandoff(db.prepare('SELECT * FROM handoffs WHERE id = ?').get(hoTool.output.handoff_id));
  } else {
    handoff = hydrateHandoff(existingHandoff);
  }

  appendAuditEvent(db, {
    incidentId: row.id,
    eventType: 'SAFETY_ESCALATION',
    fromState: row.state,
    toState: nextState,
    actorRole,
    actorName,
    payload: {
      flags: flags.map((f) => f.code),
      auto_dispatched: false,
      handoff_id: handoff?.id || row.active_handoff_id || null,
    },
    createdAt: nowIso,
  });

  return handoff;
}

function isIncidentGateBlocked(db, row, nowMs = Date.now()) {
  if (row.state === 'CLOSED') return false;
  if (row.safety_locked === 1) return true;

  const latestVer = db
    .prepare('SELECT * FROM verification_checks WHERE incident_id = ? ORDER BY rowid DESC LIMIT 1')
    .get(row.id);
  if (latestVer && latestVer.result === 'FAIL') {
    return true;
  }

  if (row.state === 'VERIFIED') {
    const gate = evaluateClosureGate(db, row, { nowMs });
    return !gate.allowed;
  }

  return false;
}

export function listIncidents(db, filters = {}, { nowMs = Date.now() } = {}) {
  const conditions = ['s.is_simulated = 1'];
  const params = [];

  if (filters.state) {
    conditions.push('i.state = ?');
    params.push(filters.state);
  }
  if (filters.station_id) {
    conditions.push('i.station_id = ?');
    params.push(filters.station_id);
  }
  if (filters.category) {
    conditions.push('i.category = ?');
    params.push(filters.category);
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = db
    .prepare(`
      SELECT
        i.*,
        s.name AS station_name,
        s.area AS station_area,
        s.status AS station_status,
        (SELECT COUNT(*) FROM check_executions c WHERE c.incident_id = i.id) AS checks_count,
        (SELECT COUNT(*) FROM evidence e WHERE e.incident_id = i.id) AS evidence_count
      FROM incidents i
      JOIN stations s ON s.id = i.station_id
      ${whereClause}
      ORDER BY
        CASE WHEN i.state = 'CLOSED' THEN 1 ELSE 0 END ASC,
        CASE i.severity
          WHEN 'CRITICAL' THEN 0
          WHEN 'HIGH' THEN 1
          WHEN 'MEDIUM' THEN 2
          ELSE 3
        END ASC,
        i.updated_at DESC
    `)
    .all(...params);

  const latestVerStmt = db.prepare(`
    SELECT * FROM verification_checks
    WHERE incident_id = ?
    ORDER BY rowid DESC
    LIMIT 1
  `);

  return rows.map((row) => {
    const latestVer = latestVerStmt.get(row.id) || null;
    const latestVerEval = latestVer ? evaluateVerificationCheckRecord(latestVer, { nowMs }) : null;
    return {
      ...hydrateIncident(row),
      checks_count: row.checks_count,
      evidence_count: row.evidence_count,
      latest_verification_result: latestVer ? latestVer.result : null,
      latest_verification_fresh: latestVerEval ? latestVerEval.fresh : null,
      gate_blocked: isIncidentGateBlocked(db, row, nowMs),
    };
  });
}

export function getDashboard(db, { nowMs = Date.now() } = {}) {
  const stations = listStations(db, { nowMs });
  const incidents = listIncidents(db, {}, { nowMs });
  const hashStatus = verifyAuditChain(db);
  const replayStatus = verifyAuditHistory(db);
  const auditChain = { ...hashStatus, valid: hashStatus.valid && replayStatus.valid,
    hash_valid: hashStatus.valid, semantic_history: { valid: replayStatus.valid, ...(replayStatus.valid ? { total_incidents: replayStatus.total_incidents } : {}) } };

  const activeIncidents = incidents.filter((i) => i.state !== 'CLOSED');
  const closedIncidents = incidents.filter((i) => i.state === 'CLOSED');
  const criticalEscalated = activeIncidents.filter(
    (i) => i.state === 'ESCALATED' || i.severity === 'CRITICAL' || i.safety_locked,
  );
  const gateBlockedIncidents = activeIncidents.filter((i) => i.gate_blocked);

  const unavailableBays = stations.reduce((acc, s) => acc + s.unavailable_bays_count, 0);
  const totalBays = stations.reduce((acc, s) => acc + s.total_bays, 0);
  const simAffectedSwapsPerHour = activeIncidents.reduce(
    (acc, i) => acc + Number(i.affected_capacity_slots || 0),
    0,
  );

  const ttrValues = closedIncidents
    .map((i) => i.sim_time_to_restore_min)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));
  const avgSimTtrMin = ttrValues.length
    ? Number((ttrValues.reduce((a, b) => a + b, 0) / ttrValues.length).toFixed(1))
    : null;

  const recentAuditRows = visibleAuditRows(db, null, 10).map(hydrateAuditEvent);

  return {
    kpis: {
      active_incidents: activeIncidents.length,
      critical_escalated: criticalEscalated.length,
      closed_incidents: closedIncidents.length,
      unavailable_bays: unavailableBays,
      total_bays: totalBays,
      sim_affected_swaps_per_hour: simAffectedSwapsPerHour,
      avg_sim_ttr_min: avgSimTtrMin,
      gate_blocked_incidents: gateBlockedIncidents.length,
      audit_events_count: auditChain.total_events,
      audit_chain_valid: auditChain.valid,
    },
    stations,
    incidents,
    audit_summary: {
      total_events: auditChain.total_events,
      valid: auditChain.valid,
      hash_valid: auditChain.hash_valid,
      semantic_history: auditChain.semantic_history,
      head_hash: auditChain.head_hash || null,
      broken_at_seq: auditChain.broken_at_seq ?? null,
      recent_events: recentAuditRows,
    },
  };
}

const DISPLAY_HISTORY_BYTES=64*1024;

function recentHistory(db, sql, args, limit, hydrate, {reverse=false,maxBytes=DISPLAY_HISTORY_BYTES}={}) {
  const items=[];
  let bytes=2,truncated=false;
  for(const row of db.prepare(sql).iterate(...args,limit+1)) {
    if(items.length===limit) { truncated=true; break; }
    const item=hydrate(row);
    const size=Buffer.byteLength(JSON.stringify(item),'utf8')+(items.length?1:0);
    if(bytes+size>maxBytes) { truncated=true; break; }
    items.push(item);bytes+=size;
  }
  if(reverse) items.reverse();
  return {items,window:{shown:items.length,limit,max_bytes:maxBytes,bytes,truncated}};
}

export function getIncidentBundle(db, idOrCode, { nowMs = Date.now() } = {}) {
  const row = findIncidentRow(db, idOrCode);
  const incident = hydrateIncident(row);
  const station = getStationDetail(db, row.station_id, { nowMs });
  const affectedSet = new Set(incident.affected_bay_ids);
  const recommendedSet = new Set(incident.recommended_check_ids);

  const bays = station.bays.map((b) => ({
    ...b,
    is_affected: affectedSet.has(b.bay_code),
  }));

  const latestScoped=db.prepare('SELECT * FROM telemetry_snapshots WHERE station_id=? AND bay_code=? ORDER BY observed_at DESC,rowid DESC LIMIT 1');
  const samples=new Map();
  for(const bay of incident.affected_bay_ids) {
    const sample=latestScoped.get(row.station_id,bay);
    if(sample?.is_simulated===1) samples.set(sample.id,sample);
  }
  for(const sample of db.prepare('SELECT * FROM telemetry_snapshots WHERE station_id=? ORDER BY observed_at DESC,rowid DESC LIMIT 20').all(row.station_id)) {
    if(samples.size>=20) break;
    if(sample.is_simulated===1) samples.set(sample.id,sample);
  }
  const telemetry=[...samples.values()].sort((a,b)=>b.observed_at.localeCompare(a.observed_at)).map(t=>{
    const {fresh,age_minutes}=computeTelemetryFreshness(t,nowMs);
    return {...t,is_simulated:true,fresh,age_minutes};
  });
  const history_window={};
  const read=(key,sql,args,limit,hydrate,options)=>{
    const result=recentHistory(db,sql,args,limit,hydrate,options);
    history_window[key]=result.window;
    return result.items;
  };
  const evidence=read('evidence','SELECT * FROM evidence WHERE incident_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?',[row.id],100,hydrateEvidence,{reverse:true});
  const newestCheckRows=read('check_executions',`WITH latest AS (SELECT MAX(rowid) AS rid FROM check_executions WHERE incident_id=? GROUP BY check_id)
    SELECT c.*,c.rowid AS display_rowid FROM check_executions c WHERE c.incident_id=?
    ORDER BY CASE WHEN c.rowid IN (SELECT rid FROM latest) THEN 0 ELSE 1 END,c.observed_at DESC,c.rowid DESC LIMIT ?`,[row.id,row.id],100,x=>x);
  const checkExecutions=newestCheckRows.sort((a,b)=>a.observed_at.localeCompare(b.observed_at)||a.display_rowid-b.display_rowid).map(({display_rowid,...x})=>x);
  const approvedChecks=APPROVED_CHECKS.map(chk=>({...chk,recommended:recommendedSet.has(chk.id),matches_category:chk.categories.includes(row.category)}));
  const verificationChecks=read('verification_checks','SELECT * FROM verification_checks WHERE incident_id=? ORDER BY rowid DESC LIMIT ?',[row.id],100,x=>hydrateVerificationCheck(x,nowMs));
  const humanConfirmations=read('human_confirmations','SELECT * FROM human_confirmations WHERE incident_id=? ORDER BY confirmed_at DESC,rowid DESC LIMIT ?',[row.id],100,hydrateConfirmation);
  const handoffs=read('handoffs','SELECT * FROM handoffs WHERE incident_id=? ORDER BY CASE WHEN id=? THEN 0 ELSE 1 END,created_at DESC,rowid DESC LIMIT ?',[row.id,row.active_handoff_id],32,hydrateHandoff,{maxBytes:128*1024});
  handoffs.sort((a,b)=>b.created_at.localeCompare(a.created_at));
  const agentRuns=read('agent_runs','SELECT * FROM agent_runs WHERE incident_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?',[row.id],32,hydrateAgentRun);
  const toolInvocations=read('tool_invocations','SELECT * FROM tool_invocations WHERE incident_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?',[row.id],32,hydrateToolInvocation);
  const auditEvents=read('audit_events','SELECT * FROM audit_events WHERE incident_id=? ORDER BY seq DESC LIMIT ?',[row.id],100,hydrateAuditEvent,{reverse:true});

  const closureGate = evaluateClosureGate(db, row, { nowMs });
  const verificationGate = evaluateVerificationGate(db, row, { nowMs });
  const alternatives = getDriverAlternatives(db, row.station_id, { nowMs });
  const safety = scopedStreamSafety(db,row);
  const auditValid=verifyAuditChain(db).valid&&verifyAuditHistory(db).valid;
  const validState=['GUIDED_CHECKS','VERIFYING'].includes(row.state);
  const allowed=Boolean(auditValid&&validState&&!row.safety_locked&&!safety.safetyLock&&safety.fresh);
  const guidedCheckGate={allowed,scope_fresh:safety.fresh,safety_lock_required:Boolean(safety.safetyLock),audit_valid:auditValid,
    reason:!auditValid?'Audit integrity requires human review.':safety.safetyLock||row.safety_locked?'A scoped simulated hazard requires human Ops review.':!safety.fresh?'Fresh exact-scope simulated telemetry is required.':!validState?'Guided outcomes are not permitted in this incident state.':'Scoped simulated evidence allows review of catalog outcomes.'};

  return {
    incident: {
      ...incident,
      station_name: station.name,
      station_area: station.area,
      station_status: station.status,
    },
    station,
    bays,
    telemetry,
    evidence,
    check_executions: checkExecutions,
    approved_checks: approvedChecks,
    verification_checks: verificationChecks,
    demo_mode: isDemoMode(),
    human_confirmations: humanConfirmations,
    handoffs,
    agent_runs: agentRuns,
    tool_invocations: toolInvocations,
    audit_events: auditEvents,
    history_window,
    closure_gate: closureGate,
    verification_gate: verificationGate,
    guided_check_gate: guidedCheckGate,
    alternatives,
    allowed_transitions: ALLOWED_TRANSITIONS[row.state] || [],
  };
}

const triageFlights = new WeakMap();

function settleIncidentTriage(db, id, requestId = null) {
  let flights = triageFlights.get(db);
  if (!flights) { flights = new Map(); triageFlights.set(db, flights); }
  if (flights.has(id)) return flights.get(id);
  const flight = (async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = db.prepare('SELECT state FROM incidents WHERE id=?').get(id);
      if (!current || !['REPORTED','TRIAGING','NEEDS_INFO'].includes(current.state)) return null;
      try {
        return await runTriageOrchestration(db,id,{actorRole:'agent',actorName:'StationPulse Orchestrator',requestId});
      } catch (error) {
        if (!['STALE_TRIAGE','STALE_STREAM'].includes(error?.code)) throw error;
        if (attempt === 2) throw error;
      }
    }
    return null;
  })().finally(() => { if (flights.get(id) === flight) flights.delete(id); });
  flights.set(id,flight);
  return flight;
}

function reserveReportedBays(db, row, reason) {
  const requested = safeJsonParse(row.affected_bay_ids_json, []);
  const bays = db.prepare('SELECT bay_code,status FROM bays WHERE station_id=?').all(row.station_id);
  const pending = bays.filter(b=>requested.includes(b.bay_code) && !['UNAVAILABLE','LOCKED_SAFETY'].includes(b.status)).map(b=>b.bay_code);
  if (!pending.length) return;
  const result=invokeTool(db,{toolName:'update_bay_availability',incidentId:row.id,input:{station_id:row.station_id,bay_ids:pending,status:'UNAVAILABLE',reason}});
  if(!result.ok) throw createHttpError(409,'LOCK_FAILED','Pending incident bay isolation failed');
}

export async function createIncident(db, payload, { requestId = null } = {}) {
  assertValid(SCHEMAS.createIncident, payload, 'createIncident');
  assertSyntheticPayload(payload);
  const admission=withTransaction(db,()=>{
  if (!verifyAuditChain(db).valid || !verifyAuditHistory(db).valid) throw createHttpError(409,'AUDIT_CHAIN_INVALID','Audit integrity or semantic history check failed');

  const station = db.prepare('SELECT * FROM stations WHERE id = ?').get(payload.station_id);
  if (!station || station.is_simulated !== 1) {
    throw createHttpError(404, 'STATION_NOT_FOUND', `Station not found: ${payload.station_id}`);
  }

  const bayIds = [...new Set(payload.affected_bay_ids.map((b) => b.trim()).filter(Boolean))];
  if (!bayIds.length || bayIds.length!==payload.affected_bay_ids.length) throw createHttpError(400,'INVALID_BAY','Empty or duplicate bay identifiers');
  const stationBays = db
    .prepare('SELECT bay_code FROM bays WHERE station_id = ?')
    .all(station.id)
    .map((b) => b.bay_code);
  const validBaySet = new Set(stationBays);
  const invalidBays = bayIds.filter((b) => !validBaySet.has(b));
  if (invalidBays.length > 0) {
    throw createHttpError(
      400,
      'INVALID_BAY',
      `Bay(s) not found on station ${station.id}: ${invalidBays.join(', ')}`,
      { valid_bays: stationBays, invalid_bays: invalidBays },
    );
  }

  const nowIso = new Date().toISOString();

  // Duplicate report detection within CONFIG.DUPLICATE_REPORT_WINDOW_MS
  if (payload.force_new !== true) {
    const cutoffIso = new Date(Date.now() - CONFIG.DUPLICATE_REPORT_WINDOW_MS).toISOString();
    const candidates = db
      .prepare(`
        SELECT * FROM incidents
        WHERE station_id = ? AND category = ? AND state != 'CLOSED' AND created_at >= ?
        ORDER BY created_at DESC
      `)
      .iterate(station.id, payload.category, cutoffIso);

    const baySet = new Set(bayIds);
    let duplicate=null;
    for(const cand of candidates) {
      const candBays=safeJsonParse(cand.affected_bay_ids_json,[]);
      if(candBays.some(b=>baySet.has(b))) {duplicate=cand;break;}
    }

    if (duplicate) {
      const existing=safeJsonParse(duplicate.affected_bay_ids_json,[]);
      const union=[...new Set([...existing,...bayIds])];
      const expanded=union.filter(b=>!existing.includes(b));
      db.prepare('UPDATE incidents SET duplicate_count=duplicate_count+1,affected_bay_ids_json=?,affected_capacity_slots=?,updated_at=? WHERE id=?').run(JSON.stringify(union),computeAffectedCapacitySlots(db,station.id,union),nowIso,duplicate.id);
      db.prepare(`
        INSERT INTO evidence (id, incident_id, type, actor_role, actor_name, summary, payload_json, created_at)
        VALUES (?, ?, 'DUPLICATE_REPORT', ?, ?, ?, ?, ?)
      `).run(
        generateId('ev'),
        duplicate.id,
        payload.reporter_role,
        payload.reporter_name,
        `Duplicate report linked from ${payload.reporter_name}: ${payload.title}`,
        JSON.stringify({
          title: payload.title,
          description: payload.description,
          affected_bay_ids: bayIds,
          symptoms: payload.symptoms || [],
          merged: true,
        }),
        nowIso,
      );

      appendAuditEvent(db, {
        incidentId: duplicate.id,
        eventType: 'DUPLICATE_REPORT_LINKED',
        fromState: duplicate.state,
        toState: duplicate.state,
        actorRole: payload.reporter_role,
        actorName: payload.reporter_name,
        payload: {
          title: payload.title,
          station_id: station.id,
          category: payload.category,
          overlapping_bays: bayIds,
        },
        createdAt: nowIso,
      });

      let current=db.prepare('SELECT * FROM incidents WHERE id=?').get(duplicate.id);
      const scoped = scopedStreamSafety(db,current,payload.title+' '+payload.description);
      const reported = detectHazards({text:payload.title+' '+payload.description,symptoms:payload.symptoms||[]});
      const hazards = {safetyLock:scoped.safetyLock || reported.safetyLock,flags:mergeSafetyFlags(scoped.flags,reported.flags)};
      if (hazards.safetyLock || current.safety_locked) {
        applySafetyLockAndEscalate(db,current,hazards.flags,payload.reporter_role,payload.reporter_name,'Hazard or active safety lock in duplicate report');
      } else if (expanded.length) {
        if (current.state==='VERIFIED') {
          db.prepare("UPDATE incidents SET state='IN_REPAIR',updated_at=? WHERE id=?").run(nowIso,current.id);
          appendAuditEvent(db,{incidentId:current.id,eventType:'STATE_CHANGED',fromState:'VERIFIED',toState:'IN_REPAIR',actorRole:payload.reporter_role,actorName:payload.reporter_name,payload:{reason:'Affected bay scope expanded'},createdAt:nowIso});
        }
        const changed=invokeTool(db,{toolName:'update_bay_availability',incidentId:current.id,input:{station_id:station.id,bay_ids:expanded,status:'UNAVAILABLE',reason:'Expanded duplicate incident scope'}});
        if (!changed.ok) throw new Error('Duplicate bay isolation failed');
      }
      return {duplicate:true,id:duplicate.id};
    }
  }

  const id = generateId('inc');
  const code = allocateNextIncidentCode(db);
  const severity = payload.severity || defaultSeverityForCategory(payload.category);
  const symptoms = payload.symptoms || [];
  const affectedCapacitySlots = computeAffectedCapacitySlots(db, station.id, bayIds);

  db.prepare(`
    INSERT INTO incidents (
      id, code, station_id, affected_bay_ids_json, category, severity, state,
      title, description, symptoms_json, reporter_role, reporter_name,
      affected_capacity_slots, duplicate_count, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'REPORTED', ?, ?, ?, ?, ?, ?, 0, ?, ?)
  `).run(
    id,
    code,
    station.id,
    JSON.stringify(bayIds),
    payload.category,
    severity,
    payload.title,
    payload.description,
    JSON.stringify(symptoms),
    payload.reporter_role,
    payload.reporter_name,
    affectedCapacitySlots,
    nowIso,
    nowIso,
  );

  db.prepare(`
    INSERT INTO evidence (id, incident_id, type, actor_role, actor_name, summary, payload_json, created_at)
    VALUES (?, ?, 'FAULT_REPORT', ?, ?, ?, ?, ?)
  `).run(
    generateId('ev'),
    id,
    payload.reporter_role,
    payload.reporter_name,
    `Initial fault report (${payload.category}) on bay(s) ${bayIds.join(', ')}: ${payload.title}`,
    JSON.stringify({
      affected_bay_ids: bayIds,
      symptoms,
      force_new: Boolean(payload.force_new),
      force_reason: payload.force_reason || null,
    }),
    nowIso,
  );

  appendAuditEvent(db, {
    incidentId: id,
    eventType: 'INCIDENT_CREATED',
    fromState: null,
    toState: 'REPORTED',
    actorRole: payload.reporter_role,
    actorName: payload.reporter_name,
    payload: {
      code,
      station_id: station.id,
      category: payload.category,
      severity,
      bays: bayIds,
      affected_capacity_slots: affectedCapacitySlots,
      force_new: Boolean(payload.force_new),
      ...(payload.force_new===true && typeof payload.force_reason==='string' && payload.force_reason.trim() ? {force_reason:payload.force_reason} : {}),
    },
    createdAt: nowIso,
  });

  const reportedRow=db.prepare('SELECT * FROM incidents WHERE id=?').get(id);
  const safety=scopedStreamSafety(db,reportedRow);
  if (safety.safetyLock) {
    db.prepare('UPDATE incidents SET first_response_at=COALESCE(first_response_at,?) WHERE id=?').run(nowIso,id);
    applySafetyLockAndEscalate(db,reportedRow,safety.flags,'system','Safety Gate','Critical simulated hazard detected at incident admission');
  } else {
    reserveReportedBays(db,reportedRow,'New simulated incident awaiting triage');
  }
  return {duplicate:false,id};
  });

  const current=db.prepare('SELECT state FROM incidents WHERE id=?').get(admission.id);
  const orchestration=(!admission.duplicate||['REPORTED','TRIAGING'].includes(current.state)) ? await settleIncidentTriage(db,admission.id,requestId) : null;
  const updated=db.prepare('SELECT * FROM incidents WHERE id=?').get(admission.id);
  return {duplicate:admission.duplicate,incident:hydrateIncident(updated),...(!admission.duplicate?{orchestration}:{})};
}

export async function submitInfo(db, idOrCode, payload) {
  assertValid(SCHEMAS.submitInfo, payload, 'submitInfo');
  assertSyntheticPayload(payload);
  if (!verifyAuditChain(db).valid || !verifyAuditHistory(db).valid) throw createHttpError(409,'AUDIT_CHAIN_INVALID','Audit integrity or semantic history check failed');
  const row = findIncidentRow(db, idOrCode);
  if (row.state === 'CLOSED') {
    throw createHttpError(409, 'TERMINAL_STATE', 'Cannot submit info for a CLOSED incident.');
  }

  const nowIso = new Date().toISOString();
  const answerPairs = Object.entries(payload.answers || {})
    .filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== '')
    .map(([k, v]) => `${k}: ${String(v).trim()}`);
  const summary = answerPairs.length
    ? `Partner follow-up info: ${answerPairs.join('; ')}`
    : 'Partner submitted follow-up info update.';
  const combinedText = answerPairs.join(' ');

  const {hazardResult,handoff,shouldRetriage}=withTransaction(db,()=>{
  db.prepare(`
    INSERT INTO evidence (id, incident_id, type, actor_role, actor_name, summary, payload_json, created_at)
    VALUES (?, ?, 'PARTNER_INFO', ?, ?, ?, ?, ?)
  `).run(
    generateId('ev'),
    row.id,
    payload.actor_role,
    payload.actor_name,
    summary,
    JSON.stringify({ answers: payload.answers }),
    nowIso,
  );

  db.prepare('UPDATE incidents SET updated_at = ? WHERE id = ?').run(nowIso, row.id);

  appendAuditEvent(db, {
    incidentId: row.id,
    eventType: 'PARTNER_INFO_SUBMITTED',
    fromState: row.state,
    toState: row.state,
    actorRole: payload.actor_role,
    actorName: payload.actor_name,
    payload: { answers: payload.answers },
    createdAt: nowIso,
  });

  const hazardResult = scopedStreamSafety(db,row,combinedText);

  let shouldRetriage=false;
  let handoff=null;

  if (hazardResult.hasHazard && hazardResult.safetyLock) {
    handoff = applySafetyLockAndEscalate(
      db,
      row,
      hazardResult.flags,
      payload.actor_role,
      payload.actor_name,
      `Hazard detected in partner follow-up info: ${hazardResult.flags.map((f) => f.message).join(' ')}`,
    );
  } else if (row.state === 'NEEDS_INFO') {
    assertTransition(row.state, 'TRIAGING', 're-triage after partner info');
    db.prepare('UPDATE incidents SET state = ?, updated_at = ? WHERE id = ?').run('TRIAGING', nowIso, row.id);
    appendAuditEvent(db, {
      incidentId: row.id,
      eventType: 'STATE_CHANGED',
      fromState: 'NEEDS_INFO',
      toState: 'TRIAGING',
      actorRole: payload.actor_role,
      actorName: payload.actor_name,
      payload: { reason: 'Partner submitted missing diagnostic details' },
      createdAt: nowIso,
    });
    shouldRetriage=true;
  } else if (row.state === 'TRIAGING') {
    shouldRetriage=true;
  }

  return {hazardResult,handoff,shouldRetriage};
  });
  const orchestration=shouldRetriage ? await settleIncidentTriage(db,row.id):null;

  const updated = db.prepare('SELECT * FROM incidents WHERE id = ?').get(row.id);
  return {
    incident: hydrateIncident(updated),
    hazard_result: hazardResult,
    orchestration,
    ...(handoff ? { handoff } : {}),
  };
}

export function executeCheck(db,idOrCode,payload) {
  const result=withTransaction(db,()=>{ if (!verifyAuditChain(db).valid || !verifyAuditHistory(db).valid) throw createHttpError(409,'AUDIT_CHAIN_INVALID','Audit integrity or semantic history check failed'); return executeCheckInternal(db,idOrCode,payload); });
  if(result.safety_denial) throw createHttpError(409,'SAFETY_LOCKED','New critical hazard locked the incident before guided check');
  return result;
}

function executeCheckInternal(db, idOrCode, payload) {
  assertValid(SCHEMAS.executeCheck, payload, 'executeCheck');
  assertSyntheticPayload(payload);

  const checkDef = APPROVED_CHECK_MAP[payload.check_id];
  if (!Object.hasOwn(APPROVED_CHECK_MAP, payload.check_id)) {
    throw createHttpError(
      400,
      'UNAPPROVED_CHECK',
      `Check ID "${payload.check_id}" is not in the approved non-invasive diagnostic catalog.`,
      { approved_check_ids: APPROVED_CHECKS.map((c) => c.id) },
    );
  }

  const row = findIncidentRow(db, idOrCode);
  if (row.state === 'CLOSED') {
    throw createHttpError(409, 'TERMINAL_STATE', 'Cannot execute diagnostic checks on a CLOSED incident.');
  }
  if (row.safety_locked === 1) {
    throw createHttpError(
      409,
      'SAFETY_LOCKED',
      'Guided partner checks are blocked because this incident is under an active Safety Lock.',
      { safety_flags: safeJsonParse(row.safety_flags_json, []) },
    );
  }

  if (!checkDef.categories.includes(row.category) || !['GUIDED_CHECKS','VERIFYING'].includes(row.state)) throw createHttpError(409,'CHECK_SCOPE_DENIED','Check is not applicable to incident category or state');
  const safety=scopedStreamSafety(db,row,payload.note||'');
  if(safety.safetyLock){applySafetyLockAndEscalate(db,row,safety.flags,payload.actor_role,payload.actor_name,'Critical hazard detected before guided check');return {safety_denial:true};}
  if(!safety.fresh) throw createHttpError(409,'TELEMETRY_NOT_FRESH','Fresh scoped telemetry is required before guided checks');
  const recorded = invokeTool(db, {
    toolName: 'record_check_result', incidentId: row.id, actorRole: payload.actor_role,
    input: { incident_id: row.id, check_id: checkDef.id, outcome: payload.outcome,
      actor_role: payload.actor_role, actor_name: payload.actor_name, ...(payload.note === undefined ? {} : { note: payload.note }) },
  });
  if (!recorded.ok) throw createHttpError(409, 'CHECK_RECORD_FAILED', 'Bounded simulated check recording failed');
  const checkExecId = recorded.output.id;
  const nowIso = recorded.output.observed_at;
  const checkExecution = db.prepare('SELECT * FROM check_executions WHERE id = ?').get(checkExecId);

  db.prepare('UPDATE incidents SET updated_at = ? WHERE id = ?').run(nowIso, row.id);

  appendAuditEvent(db, {
    incidentId: row.id,
    eventType: 'CHECK_EXECUTED',
    fromState: row.state,
    toState: row.state,
    actorRole: payload.actor_role,
    actorName: payload.actor_name,
    payload: {
      check_execution_id: checkExecId,
      check_id: checkDef.id,
      outcome: payload.outcome,
      note: payload.note || '',
    },
    createdAt: nowIso,
  });

  // Safety gate scan on free-text check note
  const noteHazards = detectHazards({ text: payload.note || '', symptoms: [], telemetry: null });
  if (noteHazards.hasHazard && noteHazards.safetyLock) {
    const handoff = applySafetyLockAndEscalate(
      db,
      row,
      noteHazards.flags,
      payload.actor_role,
      payload.actor_name,
      `Hazard reported during guided check ${checkDef.id}: ${noteHazards.flags.map((f) => f.message).join(' ')}`,
    );
    const updated = db.prepare('SELECT * FROM incidents WHERE id = ?').get(row.id);
    return {
      check_execution: checkExecution,
      diagnostics: { escalate: true, recommended_next_state: 'ESCALATED', reason: 'Safety hazard in check note' },
      handoff,
      incident: hydrateIncident(updated),
    };
  }

  const diagnostics = runDiagnosticsAfterCheck(db, row.id, checkExecution);
  const afterRow = db.prepare('SELECT * FROM incidents WHERE id = ?').get(row.id);
  const recState = diagnostics?.recommended_next_state;

  if (recState && recState !== afterRow.state && canTransition(afterRow.state, recState)) {
    const transitionTime = new Date().toISOString();
    assertTransition(afterRow.state, recState, 'diagnostics after check');
    db.prepare('UPDATE incidents SET state = ?, updated_at = ? WHERE id = ?').run(recState, transitionTime, afterRow.id);

    if (recState === 'ESCALATED' && !afterRow.active_handoff_id) {
      const hoTool = invokeTool(db, {
        toolName: 'prepare_technician_handoff',
        incidentId: afterRow.id,
        input: {
          incident_id: afterRow.id,
          priority: afterRow.severity === 'CRITICAL' ? 'P1_SAFETY' : 'P2_URGENT',
          reason: diagnostics.reason || `Escalated after guided check ${checkDef.id} (${payload.outcome})`,
          required_skills: ['Station charger diagnostics', 'Field repair kit'],
          safety_precautions: ['Human review required; no external dispatch'],
        },
      });
      if (!hoTool?.ok || !hoTool.output?.handoff_id) throw createHttpError(409, 'HANDOFF_FAILED', 'Bounded draft creation failed');
      db.prepare('UPDATE incidents SET active_handoff_id = ?, updated_at = ? WHERE id = ?').run(hoTool.output.handoff_id, transitionTime, afterRow.id);
    }

    appendAuditEvent(db, {
      incidentId: afterRow.id,
      eventType: recState === 'ESCALATED' ? 'INCIDENT_ESCALATED' : 'STATE_CHANGED',
      fromState: afterRow.state,
      toState: recState,
      actorRole: 'agent',
      actorName: 'Diagnostics Stream',
      payload: {
        trigger_check_id: checkDef.id,
        outcome: payload.outcome,
        reason: diagnostics.reason || '',
      },
      createdAt: transitionTime,
    });
  }

  const finalRow = db.prepare('SELECT * FROM incidents WHERE id = ?').get(row.id);
  return {
    check_execution: checkExecution,
    diagnostics,
    incident: hydrateIncident(finalRow),
  };
}

export function escalateIncident(db,idOrCode,payload) {
  return withTransaction(db,()=>{ if (!verifyAuditChain(db).valid || !verifyAuditHistory(db).valid) throw createHttpError(409,'AUDIT_CHAIN_INVALID','Audit integrity or semantic history check failed'); return escalateIncidentInternal(db,idOrCode,payload); });
}

function escalateIncidentInternal(db, idOrCode, payload) {
  assertValid(SCHEMAS.escalateIncident, payload, 'escalateIncident');
  assertSyntheticPayload(payload);
  const row = findIncidentRow(db, idOrCode);
  if (row.state === 'CLOSED') {
    throw createHttpError(409, 'TERMINAL_STATE', 'Cannot escalate a CLOSED incident.');
  }

  if (row.state !== 'ESCALATED') {
    assertTransition(row.state, 'ESCALATED', 'escalateIncident');
  }

  const nowIso = new Date().toISOString();
  const priority = payload.priority || (payload.safety_flag ? 'P1_SAFETY' : row.severity === 'CRITICAL' ? 'P1_SAFETY' : 'P2_URGENT');
  const safetyLocked = payload.safety_flag ? 1 : row.safety_locked;
  const severity = payload.safety_flag || priority === 'P1_SAFETY' ? 'CRITICAL' : row.severity;

  const existingFlags = safeJsonParse(row.safety_flags_json, []);
  const newFlags = payload.safety_flag
    ? mergeSafetyFlags(existingFlags, [
        { code: 'MANUAL_SAFETY_FLAG', severity: 'CRITICAL', message: payload.reason },
      ])
    : existingFlags;

  db.prepare(`
    UPDATE incidents
    SET state = 'ESCALATED',
        severity = ?,
        safety_locked = ?,
        safety_flags_json = ?,
        ${payload.safety_flag ? "recommended_check_ids_json = '[]'," : ''}
        updated_at = ?
    WHERE id = ?
  `).run(severity, safetyLocked, JSON.stringify(newFlags), nowIso, row.id);

  const affectedBayIds = safeJsonParse(row.affected_bay_ids_json, []);
  if (payload.safety_flag && affectedBayIds.length > 0) {
    const lockResult = invokeTool(db, {
      toolName: 'update_bay_availability',
      incidentId: row.id,
      input: {
        station_id: row.station_id,
        bay_ids: affectedBayIds,
        status: 'LOCKED_SAFETY',
        reason: 'Manual simulated safety escalation',
      },
    });
    if (!lockResult.ok) throw createHttpError(409, 'LOCK_FAILED', 'Bounded simulated bay lock failed');
    db.prepare(`
      INSERT INTO evidence (id, incident_id, type, actor_role, actor_name, summary, payload_json, created_at)
      VALUES (?, ?, 'SAFETY_LOCK', ?, ?, ?, ?, ?)
    `).run(
      generateId('ev'),
      row.id,
      payload.actor_role,
      payload.actor_name,
      `Safety lock applied during escalation: ${payload.reason}`,
      JSON.stringify({ priority, safety_flag: true }),
      nowIso,
    );
  }

  let handoff = row.active_handoff_id && hydrateHandoff(db.prepare('SELECT * FROM handoffs WHERE id = ? AND incident_id = ?').get(row.active_handoff_id, row.id));
  let toolResult = null;
  if (!handoff || handoff.status === 'DRAFT') {
    toolResult = invokeTool(db, {
      toolName: 'prepare_technician_handoff', incidentId: row.id,
      input: { incident_id: row.id, priority, reason: payload.reason,
        required_skills: ['Simulated station review'], safety_precautions: ['Human review required; no external dispatch'] },
    });
    if (!toolResult?.ok || !toolResult.output?.handoff_id) throw createHttpError(409, 'HANDOFF_FAILED', 'Bounded draft creation failed');
    handoff = hydrateHandoff(db.prepare('SELECT * FROM handoffs WHERE id = ? AND incident_id = ?').get(toolResult.output.handoff_id, row.id));
    if (handoff?.status !== 'DRAFT') throw createHttpError(409, 'HANDOFF_FAILED', 'Expected a valid simulated draft');
  } else if (!['ASSIGNED', 'IN_PROGRESS'].includes(handoff.status)) {
    throw createHttpError(409, 'HANDOFF_FAILED', 'Existing handoff is not active');
  }
  db.prepare('UPDATE incidents SET active_handoff_id = ?, updated_at = ? WHERE id = ?').run(handoff.id, nowIso, row.id);

  appendAuditEvent(db, {
    incidentId: row.id,
    eventType: payload.safety_flag ? 'SAFETY_ESCALATION' : 'INCIDENT_ESCALATED',
    fromState: row.state,
    toState: 'ESCALATED',
    actorRole: payload.actor_role,
    actorName: payload.actor_name,
    payload: {
      reason: payload.reason,
      priority,
      safety_flag: Boolean(payload.safety_flag),
      auto_dispatched: false,
      handoff_id: handoff?.id || null,
    },
    createdAt: nowIso,
  });

  const updated = db.prepare('SELECT * FROM incidents WHERE id = ?').get(row.id);
  return {
    incident: hydrateIncident(updated),
    handoff,
    tool_result: toolResult,
  };
}

export function assignTechnician(db,idOrCode,payload) {
  return withTransaction(db,()=>{ if (!verifyAuditChain(db).valid || !verifyAuditHistory(db).valid) throw createHttpError(409,'AUDIT_CHAIN_INVALID','Audit integrity or semantic history check failed'); return assignTechnicianInternal(db,idOrCode,payload); });
}

function assignTechnicianInternal(db, idOrCode, payload) {
  assertValid(SCHEMAS.assignTechnician, payload, 'assignTechnician');
  assertSyntheticPayload(payload);
  if (payload.assigned_by_role !== 'ops') {
    throw createHttpError(403, 'FORBIDDEN_ROLE', 'Only human ops operators may assign technicians.');
  }

  const row = findIncidentRow(db, idOrCode);
  assertTransition(row.state, 'TECH_ASSIGNED', 'assignTechnician');

  const nowIso = new Date().toISOString();
  const etaMinutes = payload.eta_minutes ?? 30;
  let draftRow = row.active_handoff_id && db.prepare('SELECT * FROM handoffs WHERE id = ? AND incident_id = ?').get(row.active_handoff_id, row.id);
  if (!draftRow) {
    const draft = invokeTool(db, {
      toolName: 'prepare_technician_handoff', incidentId: row.id,
      input: { incident_id: row.id, priority: row.safety_locked || row.severity === 'CRITICAL' ? 'P1_SAFETY' : 'P2_URGENT',
        reason: 'Simulated human Ops assignment', required_skills: ['Field technician'], safety_precautions: ['Simulated review only'] },
    });
    if (!draft.ok) throw createHttpError(409, 'HANDOFF_FAILED', 'Bounded draft creation failed');
    draftRow = db.prepare('SELECT * FROM handoffs WHERE id = ? AND incident_id = ?').get(draft.output.handoff_id, row.id);
  }
  if (!draftRow || !['DRAFT', 'ASSIGNED'].includes(draftRow.status)) throw createHttpError(409, 'HANDOFF_FAILED', 'No assignable simulated handoff');
  const handoffId = draftRow.id;
  db.prepare(`
    UPDATE handoffs SET status = 'ASSIGNED', assigned_tech_name = ?, assigned_by = ?, eta_minutes = ?, assigned_at = ?, updated_at = ? WHERE id = ?
  `).run(payload.technician_name, payload.assigned_by, etaMinutes, nowIso, nowIso, handoffId);

  db.prepare(`
    UPDATE incidents
    SET state = 'TECH_ASSIGNED',
        active_handoff_id = ?,
        updated_at = ?
    WHERE id = ?
  `).run(handoffId, nowIso, row.id);

  db.prepare(`
    INSERT INTO evidence (id, incident_id, type, actor_role, actor_name, summary, payload_json, created_at)
    VALUES (?, ?, 'SYSTEM_NOTE', 'ops', ?, ?, ?, ?)
  `).run(
    generateId('ev'),
    row.id,
    payload.assigned_by,
    `Ops assigned technician ${payload.technician_name} (ETA ${etaMinutes} min).${payload.notes ? ` Note: ${payload.notes}` : ''}`,
    JSON.stringify({ handoff_id: handoffId, technician_name: payload.technician_name, eta_minutes: etaMinutes }),
    nowIso,
  );

  appendAuditEvent(db, {
    incidentId: row.id,
    eventType: 'TECH_ASSIGNED',
    fromState: row.state,
    toState: 'TECH_ASSIGNED',
    actorRole: 'ops',
    actorName: payload.assigned_by,
    payload: {
      handoff_id: handoffId,
      technician_name: payload.technician_name,
      eta_minutes: etaMinutes,
      notes: payload.notes || '',
    },
    createdAt: nowIso,
  });

  const updated = db.prepare('SELECT * FROM incidents WHERE id = ?').get(row.id);
  const handoff = hydrateHandoff(db.prepare('SELECT * FROM handoffs WHERE id = ?').get(handoffId));
  return { incident: hydrateIncident(updated), handoff };
}

export function startRepair(db,idOrCode,payload) {
  return withTransaction(db,()=>{ if (!verifyAuditChain(db).valid || !verifyAuditHistory(db).valid) throw createHttpError(409,'AUDIT_CHAIN_INVALID','Audit integrity or semantic history check failed'); return startRepairInternal(db,idOrCode,payload); });
}

function startRepairInternal(db, idOrCode, payload) {
  assertValid(SCHEMAS.startRepair, payload, 'startRepair');
  assertSyntheticPayload(payload);
  const row = findIncidentRow(db, idOrCode);
  assertTransition(row.state, 'IN_REPAIR', 'startRepair');

  const nowIso = new Date().toISOString();
  db.prepare("UPDATE incidents SET state = 'IN_REPAIR', updated_at = ? WHERE id = ?").run(nowIso, row.id);

  let handoff = null;
  if (row.active_handoff_id) {
    db.prepare("UPDATE handoffs SET status = 'IN_PROGRESS', updated_at = ? WHERE id = ?").run(
      nowIso,
      row.active_handoff_id,
    );
    handoff = hydrateHandoff(db.prepare('SELECT * FROM handoffs WHERE id = ?').get(row.active_handoff_id));
  }

  if (payload.note) {
    db.prepare(`
      INSERT INTO evidence (id, incident_id, type, actor_role, actor_name, summary, payload_json, created_at)
      VALUES (?, ?, 'REPAIR_LOG', ?, ?, ?, ?, ?)
    `).run(
      generateId('ev'),
      row.id,
      payload.actor_role,
      payload.actor_name,
      `Repair started: ${payload.note}`,
      JSON.stringify({ phase: 'STARTED', note: payload.note }),
      nowIso,
    );
  }

  appendAuditEvent(db, {
    incidentId: row.id,
    eventType: 'REPAIR_STARTED',
    fromState: row.state,
    toState: 'IN_REPAIR',
    actorRole: payload.actor_role,
    actorName: payload.actor_name,
    payload: { note: payload.note || '' },
    createdAt: nowIso,
  });

  const updated = db.prepare('SELECT * FROM incidents WHERE id = ?').get(row.id);
  return { incident: hydrateIncident(updated), handoff };
}

export function recordRepairEvidence(db,idOrCode,payload) {
  return withTransaction(db,()=>{ if (!verifyAuditChain(db).valid || !verifyAuditHistory(db).valid) throw createHttpError(409,'AUDIT_CHAIN_INVALID','Audit integrity or semantic history check failed'); return recordRepairEvidenceInternal(db,idOrCode,payload); });
}

function recordRepairEvidenceInternal(db, idOrCode, payload) {
  assertValid(SCHEMAS.recordRepairEvidence, payload, 'recordRepairEvidence');
  assertSyntheticPayload(payload);
  const row = findIncidentRow(db, idOrCode);
  if (row.state === 'CLOSED') {
    throw createHttpError(409, 'TERMINAL_STATE', 'Cannot record repair evidence on a CLOSED incident.');
  }

  const nowIso = new Date().toISOString();
  let nextState = row.state;

  if (payload.ready_for_verification === true && row.state !== 'VERIFYING') {
    assertTransition(row.state, 'VERIFYING', 'recordRepairEvidence ready_for_verification');
    nextState = 'VERIFYING';
  }

  if (row.safety_locked && payload.ready_for_verification === true) {
    const assigned=row.active_handoff_id && db.prepare('SELECT assigned_tech_name FROM handoffs WHERE id=? AND incident_id=?').get(row.active_handoff_id,row.id);
    if (payload.actor_role!=='technician' || !assigned?.assigned_tech_name || payload.actor_name!==assigned.assigned_tech_name) throw createHttpError(409,'TECHNICIAN_EVIDENCE_REQUIRED','Assigned technician completion required');
  }
  const evId = generateId('ev');
  db.prepare(`
    INSERT INTO evidence (id, incident_id, type, actor_role, actor_name, summary, payload_json, created_at)
    VALUES (?, ?, 'REPAIR_LOG', ?, ?, ?, ?, ?)
  `).run(
    evId,
    row.id,
    payload.actor_role,
    payload.actor_name,
    payload.summary,
    JSON.stringify({
      parts_replaced: payload.parts_replaced || [],
      photo_ref: payload.photo_ref || null,
      ready_for_verification: Boolean(payload.ready_for_verification),
      phase: payload.ready_for_verification === true ? 'COMPLETED' : 'IN_PROGRESS',
      affected_bay_ids: safeJsonParse(row.affected_bay_ids_json,[]),
    }),
    nowIso,
  );

  db.prepare('UPDATE incidents SET state = ?, updated_at = ? WHERE id = ?').run(nextState, nowIso, row.id);

  appendAuditEvent(db, {
    incidentId: row.id,
    eventType: 'REPAIR_LOGGED',
    fromState: row.state,
    toState: nextState,
    actorRole: payload.actor_role,
    actorName: payload.actor_name,
    payload: {
      evidence_id: evId,
      parts_replaced: payload.parts_replaced || [],
      photo_ref: payload.photo_ref || null,
      ready_for_verification: Boolean(payload.ready_for_verification),
    },
    createdAt: nowIso,
  });

  const evidence = hydrateEvidence(db.prepare('SELECT * FROM evidence WHERE id = ?').get(evId));
  const updated = db.prepare('SELECT * FROM incidents WHERE id = ?').get(row.id);
  return { evidence, incident: hydrateIncident(updated) };
}

export function runVerification(db,idOrCode,payload,{requestId=null}={}) {
  return withTransaction(db,()=>{ if (!verifyAuditChain(db).valid || !verifyAuditHistory(db).valid) throw createHttpError(409,'AUDIT_CHAIN_INVALID','Audit integrity or semantic history check failed'); return runVerificationInternal(db,idOrCode,payload,{requestId}); });
}

function runVerificationInternal(db, idOrCode, payload, {requestId=null}={}) {
  assertValid(SCHEMAS.runVerification, payload, 'runVerification');
  assertSyntheticPayload(payload);
  const row = findIncidentRow(db, idOrCode);
  if (row.state === 'CLOSED') {
    throw createHttpError(409, 'TERMINAL_STATE', 'Cannot run verification on a CLOSED incident.');
  }

  const transitionNow = new Date().toISOString();
  if (row.state !== 'VERIFYING') {
    assertTransition(row.state, 'VERIFYING', 'runVerification');
    db.prepare("UPDATE incidents SET state = 'VERIFYING', updated_at = ? WHERE id = ?").run(transitionNow, row.id);
    appendAuditEvent(db, {
      incidentId: row.id,
      eventType: 'STATE_CHANGED',
      fromState: row.state,
      toState: 'VERIFYING',
      actorRole: payload.actor_role,
      actorName: payload.actor_name,
      payload: { reason: 'Entering verification before health/charge check' },
      createdAt: transitionNow,
    });
  }

  const streamResult = runVerificationStream(db, row.id, {
    actorRole: payload.actor_role,
    actorName: payload.actor_name,
    mode: payload.mode || 'AUTO',
    note: payload.note || '',
    requestId,
  });

  const afterRow = db.prepare('SELECT * FROM incidents WHERE id = ?').get(row.id);
  const gate = streamResult?.gate || evaluateVerificationGate(db, afterRow);
  const failedCountRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM verification_checks WHERE incident_id = ? AND result = 'FAIL'")
    .get(row.id);
  const failedCount = failedCountRow?.cnt ?? 0;

  let targetState;
  if (gate.allowed && gate.is_fresh) {
    targetState = 'VERIFIED';
  } else if (
    (streamResult?.recommended_next_state === 'ESCALATED' || failedCount >= CONFIG.MAX_FAILED_VERIFICATIONS) &&
    canTransition(afterRow.state, 'ESCALATED')
  ) {
    targetState = 'ESCALATED';
  } else {
    targetState = 'IN_REPAIR';
  }

  const nowIso = new Date().toISOString();
  if (afterRow.state !== targetState) {
    assertTransition(afterRow.state, targetState, 'verification gate');
    db.prepare('UPDATE incidents SET state = ?, updated_at = ? WHERE id = ?').run(targetState, nowIso, afterRow.id);

    appendAuditEvent(db, {
      incidentId: afterRow.id,
      eventType: targetState === 'VERIFIED' ? 'VERIFICATION_PASSED' : 'VERIFICATION_FAILED',
      fromState: afterRow.state,
      toState: targetState,
      actorRole: payload.actor_role,
      actorName: payload.actor_name,
      payload: {
        verification_check_id: streamResult?.verification_check?.id || null,
        result: streamResult?.verification_check?.result || null,
        mode: payload.mode || 'AUTO',
        is_fresh: gate.is_fresh,
        reasons: gate.reasons,
        stale_checks_ignored: gate.stale_checks_ignored,
        ...(payload.note ? { simulation_request_note: payload.note } : {}),
      },
      createdAt: nowIso,
    });
  } else if (targetState === 'VERIFIED' || targetState === 'IN_REPAIR') {
    db.prepare('UPDATE incidents SET updated_at = ? WHERE id = ?').run(nowIso, afterRow.id);
  }

  const finalRow = db.prepare('SELECT * FROM incidents WHERE id = ?').get(row.id);
  const closureGate = evaluateClosureGate(db, finalRow);
  const checkRow = streamResult?.verification_check?.id
    ? db.prepare('SELECT * FROM verification_checks WHERE id = ?').get(streamResult.verification_check.id)
    : null;

  return {
    verification_check: checkRow ? hydrateVerificationCheck(checkRow) : streamResult?.verification_check || null,
    gate,
    agent_run: streamResult?.agent_run || null,
    incident: hydrateIncident(finalRow),
    closure_gate: closureGate,
  };
}

export function confirmClosure(db,idOrCode,payload) {
  return withTransaction(db,()=>{ if (!verifyAuditChain(db).valid || !verifyAuditHistory(db).valid) throw createHttpError(409,'AUDIT_CHAIN_INVALID','Audit integrity or semantic history check failed'); return confirmClosureInternal(db,idOrCode,payload); });
}

function confirmClosureInternal(db, idOrCode, payload) {
  assertValid(SCHEMAS.confirmClosure, payload, 'confirmClosure');
  assertSyntheticPayload(payload);
  if (payload.role === 'agent' || !HUMAN_ROLES.includes(payload.role)) {
    throw createHttpError(
      403,
      'AGENT_CANNOT_CONFIRM',
      'Only human roles (partner, ops, technician) may confirm or reject incident closure.',
    );
  }

  const row = findIncidentRow(db, idOrCode);
  if (row.state === 'CLOSED') {
    throw createHttpError(409, 'TERMINAL_STATE', 'Incident is already CLOSED.');
  }
  if (row.state !== 'VERIFIED') {
    throw createHttpError(
      409,
      'INVALID_STATE_FOR_CONFIRMATION',
      `Human closure confirmation requires VERIFIED state (current state: ${row.state}).`,
    );
  }
  if (payload.decision === 'APPROVE' && payload.attestation !== true) {
    throw createHttpError(
      400,
      'ATTESTATION_REQUIRED',
      'Approving closure requires explicit human attestation (attestation: true).',
    );
  }

  const verificationGate=evaluateVerificationGate(db,row);
  const latestPassingCheck=verificationGate.latest_check;
  if (!latestPassingCheck || latestPassingCheck.id !== payload.verification_check_id || (payload.decision==='APPROVE' && !verificationGate.allowed)) throw createHttpError(409,'STALE_CONFIRMATION','Review the exact current valid verification check before confirming');

  const nowIso = new Date().toISOString();
  const confirmationId = generateId('cnf');

  db.prepare(`
    INSERT INTO human_confirmations (
      id, incident_id, verification_check_id, confirmed_by, role, decision, attestation, note, confirmed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    confirmationId,
    row.id,
    latestPassingCheck?.id || null,
    payload.confirmed_by,
    payload.role,
    payload.decision,
    payload.attestation ? 1 : 0,
    payload.note || null,
    nowIso,
  );

  let nextState = row.state;
  if (payload.decision === 'REJECT') {
    assertTransition(row.state, 'IN_REPAIR', 'human rejected closure');
    nextState = 'IN_REPAIR';
  }

  db.prepare('UPDATE incidents SET state = ?, updated_at = ? WHERE id = ?').run(nextState, nowIso, row.id);

  appendAuditEvent(db, {
    incidentId: row.id,
    eventType: payload.decision === 'APPROVE' ? 'CLOSURE_CONFIRMED' : 'CLOSURE_REJECTED',
    fromState: row.state,
    toState: nextState,
    actorRole: payload.role,
    actorName: payload.confirmed_by,
    payload: {
      confirmation_id: confirmationId,
      decision: payload.decision,
      attestation: payload.attestation,
      verification_check_id: latestPassingCheck?.id || null,
      note: payload.note || '',
    },
    createdAt: nowIso,
  });

  const confirmation = hydrateConfirmation(
    db.prepare('SELECT * FROM human_confirmations WHERE id = ?').get(confirmationId),
  );
  const finalRow = db.prepare('SELECT * FROM incidents WHERE id = ?').get(row.id);
  const closureGate = evaluateClosureGate(db, finalRow);

  return {
    confirmation,
    incident: hydrateIncident(finalRow),
    closure_gate: closureGate,
  };
}

export function closeIncident(db, idOrCode, payload) {
  assertValid(SCHEMAS.closeIncident, payload, 'closeIncident');
  assertSyntheticPayload(payload);
  if (payload.actor_role === 'agent' || !HUMAN_ROLES.includes(payload.actor_role)) {
    throw createHttpError(403, 'AGENT_CANNOT_CLOSE', 'Only human roles may close an incident.');
  }

  const row = findIncidentRow(db, idOrCode);
  if (row.state === 'CLOSED') {
    throw createHttpError(409, 'TERMINAL_STATE', 'Incident is already in terminal state CLOSED.');
  }

  const gate = evaluateClosureGate(db, row);
  if (!gate.allowed) {
    appendAuditEvent(db, {
      incidentId: row.id,
      eventType: 'CLOSURE_GATE_BLOCKED',
      fromState: row.state,
      toState: row.state,
      actorRole: payload.actor_role,
      actorName: payload.actor_name,
      payload: {
        reasons: gate.reasons,
        checks: gate.checks,
      },
    });
    throw createHttpError(
      409,
      'CLOSURE_GATE_BLOCKED',
      `Closure blocked by deterministic Closure Gate: ${gate.reasons.join('; ')}`,
      { gate },
    );
  }

  return withAuthorizedClosure(db,row.id,() => {
  assertTransition(row.state, 'CLOSED', 'closure gate passed');

  const nowIso = new Date().toISOString();
  const createdMs = Date.parse(row.created_at);
  const simTtrMin = Number.isNaN(createdMs)
    ? 0
    : Number(Math.max(0.1, (Date.parse(nowIso) - createdMs) / 60000).toFixed(1));

  db.prepare(`
    UPDATE incidents
    SET state = 'CLOSED',
        safety_locked = 0,
        restored_at = ?,
        closed_at = ?,
        sim_time_to_restore_min = ?,
        updated_at = ?
    WHERE id = ?
  `).run(nowIso, nowIso, simTtrMin, nowIso, row.id);

  const affectedBayIds = safeJsonParse(row.affected_bay_ids_json, []);
  if (affectedBayIds.length > 0) {
    const toolRes = invokeTool(db, {
      toolName: 'update_bay_availability',
      incidentId: row.id,
      input: {
        station_id: row.station_id,
        bay_ids: affectedBayIds,
        status: 'AVAILABLE',
        reason: `Incident ${row.code} verified & closed by ${payload.actor_name}`,
        verification_passed: true,
      },
    });
    if (!toolRes?.ok) {
      throw createHttpError(409,'RESTORE_FAILED','Atomic simulated bay restoration failed');
    }
  }

  if (row.active_handoff_id) {
    db.prepare("UPDATE handoffs SET status = 'RESOLVED', updated_at = ? WHERE id = ?").run(
      nowIso,
      row.active_handoff_id,
    );
  }

  appendAuditEvent(db, {
    incidentId: row.id,
    eventType: 'INCIDENT_CLOSED',
    fromState: row.state,
    toState: 'CLOSED',
    actorRole: payload.actor_role,
    actorName: payload.actor_name,
    payload: {
      sim_time_to_restore_min: simTtrMin,
      verification_check_id: gate.latest_check?.id || null,
      confirmation_id: gate.latest_confirmation?.id || null,
      restored_bays: affectedBayIds,
      note: payload.note || '',
    },
    createdAt: nowIso,
  });

  const finalRow = db.prepare('SELECT * FROM incidents WHERE id = ?').get(row.id);
  return {
    incident: hydrateIncident(finalRow),
    closure_gate: gate,
    sim_time_to_restore_min: simTtrMin,
  };
  });
}

function visibleAuditRows(db, incidentId, limit) {
  return db.prepare(`
    SELECT a.* FROM audit_events a
    LEFT JOIN incidents i ON i.id=a.incident_id
    LEFT JOIN stations s ON s.id=i.station_id
    WHERE (? IS NULL OR a.incident_id=?) AND (
      (a.incident_id IS NOT NULL AND s.is_simulated=1) OR
      (a.incident_id IS NULL AND CASE WHEN json_valid(a.payload_json) THEN
        json_extract(a.payload_json,'$.station_id') IS NULL OR EXISTS (
          SELECT 1 FROM stations gs WHERE gs.id=json_extract(a.payload_json,'$.station_id') AND gs.is_simulated=1
        ) ELSE 0 END)
    ) ORDER BY a.seq DESC LIMIT ?
  `).all(incidentId,incidentId,limit);
}

export function listAuditEvents(db, { incidentId = null, limit = 100 } = {}) {
  const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
  const incident = incidentId && db.prepare('SELECT id FROM incidents WHERE id=? OR UPPER(code)=UPPER(?) LIMIT 1').get(incidentId,incidentId);
  const rows = visibleAuditRows(db, incident?.id || incidentId, safeLimit);
  const hash = verifyAuditChain(db);
  const history = verifyAuditHistory(db);
  return {
    events: rows.map(hydrateAuditEvent),
    chain_status: { ...hash, valid: hash.valid && history.valid, hash_valid: hash.valid,
      semantic_history: { valid: history.valid, ...(history.valid ? { total_incidents:history.total_incidents } : {}) } },
  };
}
