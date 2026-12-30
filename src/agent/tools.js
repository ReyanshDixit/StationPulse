/**
 * Bounded Agent Tools with strict schema validation and audit logging.
 * Every invocation (including schema validation failures) is persisted to tool_invocations.
 */

import { CONFIG } from '../config.js';
import { SCHEMAS, validateSchema } from '../shared/schemas.js';
import { APPROVED_CHECKS, APPROVED_CHECK_MAP } from '../shared/catalog.js';
import {
  generateId,
  refreshStationStatus,
  safeJsonParse,
  withTransaction,
  isClosureAuthorized,
} from '../db/database.js';
import { evaluateVerificationCheckRecord, sameBayScope } from '../domain/closure-gate.js';
import { evaluateScopedSafety } from '../domain/safety-gate.js';

function round2(n) {
  return Math.round(n * 100) / 100;
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function computeTelemetryFreshness(telemetry, nowMs = Date.now()) {
  if (!telemetry) {
    return { fresh: false, age_minutes: null };
  }
  const obsMs = Date.parse(telemetry.observed_at);
  if (!Number.isFinite(obsMs)) {
    return { fresh: false, age_minutes: null };
  }
  const ageMs = nowMs - obsMs;
  return {
    fresh: ageMs >= -60000 && ageMs <= CONFIG.MAX_TELEMETRY_AGE_MS,
    age_minutes: round1(ageMs / 60000),
  };
}

function normalizeBayCode(stationId, bayRef) {
  if (!bayRef) return '';
  const prefix = `${stationId}:`;
  return bayRef.startsWith(prefix) ? bayRef.slice(prefix.length) : bayRef;
}

function readStationTelemetryHandler(db, input) {
  const { station_id, bay_id } = input;
  const station = db.prepare('SELECT * FROM stations WHERE id = ?').get(station_id);
  if (!station) {
    const err = new Error(`Station not found: ${station_id}`);
    err.code = 'STATION_NOT_FOUND';
    throw err;
  }

  let telemetry = null;
  let bayMatched = false;

  if (bay_id) {
    const bayCode = normalizeBayCode(station_id, bay_id);
    telemetry = db
      .prepare(
        `SELECT * FROM telemetry_snapshots
         WHERE station_id = ? AND bay_code = ?
         ORDER BY observed_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(station_id, bayCode);
    if (telemetry) bayMatched = true;
  }

  if (!telemetry) {
    telemetry = db
      .prepare(
        `SELECT * FROM telemetry_snapshots
         WHERE station_id = ?
         ORDER BY observed_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(station_id);
  }

  const { fresh, age_minutes } = computeTelemetryFreshness(telemetry);

  return {
    station_id,
    station_name: station.name,
    station_status: station.status,
    bay_requested: bay_id || null,
    bay_matched: bayMatched,
    telemetry: telemetry || null,
    fresh,
    age_minutes,
    max_age_minutes: round1(CONFIG.MAX_TELEMETRY_AGE_MS / 60000),
  };
}

function getApprovedChecksHandler(_db, input) {
  const { category } = input;
  const checks = APPROVED_CHECKS.filter((c) => c.categories.includes(category)).map((c) => ({
    id: c.id,
    title: c.title,
    instruction: c.instruction,
    safety_level: c.safety_level,
    estimated_minutes: c.estimated_minutes,
    expected_pass: c.expected_pass,
  }));

  return {
    category,
    checks,
    check_ids: checks.map((c) => c.id),
  };
}

function recordCheckResultHandler(db, input, {incidentId,actorRole}) {
  const { incident_id, check_id, outcome, actor_name, actor_role, note = null } = input;
  const checkDef = APPROVED_CHECK_MAP[check_id];
  if (!Object.hasOwn(APPROVED_CHECK_MAP, check_id)) {
    const err = new Error(`Check ID "${check_id}" is not in the approved non-invasive catalog.`);
    err.code = 'UNAPPROVED_CHECK_ID';
    throw err;
  }

  const incident = db.prepare('SELECT * FROM incidents WHERE id = ?').get(incident_id);
  if (!incident) {
    const err = new Error(`Incident not found: ${incident_id}`);
    err.code = 'INCIDENT_NOT_FOUND';
    throw err;
  }

  if (incidentId!==incident.id || actorRole!==actor_role || !['partner','ops','technician'].includes(actorRole) || incident.safety_locked || !['GUIDED_CHECKS','VERIFYING'].includes(incident.state) || !checkDef.categories.includes(incident.category)) throw new Error('Guided check not permitted for incident state, safety or category');
  const safety=evaluateScopedSafety(db,incident,{text:note||''});
  if(safety.safetyLock||!safety.fresh) throw new Error('Current scoped safety evidence does not permit guided check');
  const nowIso = new Date().toISOString();
  const execId = generateId('chk');
  const evidenceId = generateId('ev');

  db.prepare(`
    INSERT INTO check_executions
      (id, incident_id, check_id, title, instruction, outcome, actor_role, actor_name, note, observed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    execId,
    incident_id,
    check_id,
    checkDef.title,
    checkDef.instruction,
    outcome,
    actor_role,
    actor_name,
    note,
    nowIso
  );

  db.prepare(`
    INSERT INTO evidence
      (id, incident_id, type, actor_role, actor_name, summary, payload_json, created_at)
    VALUES (?, ?, 'CHECK_RESULT', ?, ?, ?, ?, ?)
  `).run(
    evidenceId,
    incident_id,
    actor_role,
    actor_name,
    `Guided check ${check_id} (${checkDef.title}): ${outcome}${note ? ` — ${note}` : ''}`,
    JSON.stringify({ check_execution_id: execId, check_id, outcome, note }),
    nowIso
  );

  return {
    id: execId,
    incident_id,
    check_id,
    title: checkDef.title,
    outcome,
    actor_role,
    actor_name,
    note,
    observed_at: nowIso,
    evidence_id: evidenceId,
  };
}

function updateBayAvailabilityHandler(db, input, { incidentId }) {
  const { station_id, bay_ids, status, reason, verification_passed } = input;

  if (status === 'AVAILABLE' && !isClosureAuthorized(db, incidentId, station_id, bay_ids)) {
    const err = new Error(
      'Refused to mark bay(s) AVAILABLE without trusted closure authorization.'
    );
    err.code = 'VERIFICATION_REQUIRED_FOR_AVAILABLE';
    throw err;
  }

  const target=incidentId && db.prepare('SELECT * FROM incidents WHERE id=?').get(incidentId);
  const normalized=bay_ids.map(x=>normalizeBayCode(station_id,x));
  if (!target || target.station_id!==station_id || !normalized.every(x=>safeJsonParse(target.affected_bay_ids_json,[]).includes(x))) throw new Error('Bay update outside incident scope');
  const station = db.prepare('SELECT id FROM stations WHERE id = ?').get(station_id);
  if (!station) {
    const err = new Error(`Station not found: ${station_id}`);
    err.code = 'STATION_NOT_FOUND';
    throw err;
  }

  const nowIso = new Date().toISOString();
  const updatedBays = [];
  if (new Set(bay_ids.map(x=>normalizeBayCode(station_id,x))).size !== bay_ids.length) throw new Error('Duplicate bay identifiers');
  const selectBay = db.prepare(
    'SELECT * FROM bays WHERE station_id = ? AND (bay_code = ? OR id = ?)'
  );
  const updateBay = db.prepare(
    'UPDATE bays SET status = ?, status_reason = ?, updated_at = ? WHERE id = ?'
  );

  for (const rawRef of bay_ids) {
    const bayCode = normalizeBayCode(station_id, rawRef);
    const bay = selectBay.get(station_id, bayCode, rawRef);
    if (!bay) {
      const err = new Error(`Bay ${rawRef} not found at station ${station_id}`);
      err.code = 'BAY_NOT_FOUND';
      throw err;
    }
    updateBay.run(status, reason, nowIso, bay.id);
    updatedBays.push({
      id: bay.id,
      bay_code: bay.bay_code,
      previous_status: bay.status,
      new_status: status,
    });
  }

  refreshStationStatus(db, station_id, nowIso);
  const refreshedStation = db.prepare('SELECT status FROM stations WHERE id = ?').get(station_id);

  return {
    station_id,
    station_status: refreshedStation ? refreshedStation.status : 'ONLINE',
    updated_count: updatedBays.length,
    updated_bays: updatedBays,
    reason,
    updated_at: nowIso,
  };
}

function findDriverAlternativesHandler(db, input) {
  const { origin_station_id, min_charged_batteries = 1 } = input;
  const origin = db.prepare('SELECT * FROM stations WHERE id = ?').get(origin_station_id);
  if (!origin) {
    const err = new Error(`Origin station not found: ${origin_station_id}`);
    err.code = 'STATION_NOT_FOUND';
    throw err;
  }

  const nowMs = Date.now();
  const others = db
    .prepare('SELECT * FROM stations WHERE id != ?')
    .all(origin_station_id);

  const selectLatestTelemetry = db.prepare(
    'SELECT * FROM telemetry_snapshots WHERE station_id = ? ORDER BY observed_at DESC, rowid DESC LIMIT 1'
  );
  const selectBatteries = db.prepare('SELECT * FROM batteries WHERE station_id = ?');
  const selectBays = db.prepare('SELECT * FROM bays WHERE station_id = ?');

  const alternatives = others.map((st) => {
    const telemetry = selectLatestTelemetry.get(st.id);
    const { fresh, age_minutes } = computeTelemetryFreshness(telemetry, nowMs);
    const batteries = selectBatteries.all(st.id);
    const bays = selectBays.all(st.id);

    const readyBatteriesCount = batteries.filter(
      (b) => b.status === 'READY' && b.soc_pct >= 80
    ).length;
    const availableBaysCount = bays.filter(
      (b) => b.status === 'AVAILABLE' || b.status === 'CHARGING'
    ).length;
    const distanceKm = round2(haversineKm(origin.lat, origin.lng, st.lat, st.lng));
    const etaMinutes = Math.max(2, Math.round(distanceKm * 3.5 + 1));
    const meetsRequirement =
      readyBatteriesCount >= min_charged_batteries &&
      availableBaysCount > 0 &&
      st.status !== 'OFFLINE';

    return {
      station_id: st.id,
      name: st.name,
      area: st.area,
      city: st.city,
      status: st.status,
      distance_km: distanceKm,
      eta_minutes: etaMinutes,
      ready_batteries_count: readyBatteriesCount,
      available_bays_count: availableBaysCount,
      total_bays: st.total_bays,
      telemetry_fresh: fresh,
      telemetry_age_minutes: age_minutes,
      stale_warning: !fresh
        ? `Telemetry stale (${age_minutes ?? 'unknown'} min old) — availability not guaranteed.`
        : null,
      meets_requirement: meetsRequirement,
      recommended: fresh && meetsRequirement,
    };
  });

  alternatives.sort((a, b) => {
    const tier = (x) => {
      if (x.telemetry_fresh && x.meets_requirement) return 0;
      if (x.telemetry_fresh && x.status !== 'OFFLINE') return 1;
      if (x.meets_requirement) return 2;
      return 3;
    };
    const tDiff = tier(a) - tier(b);
    if (tDiff !== 0) return tDiff;
    if (a.eta_minutes !== b.eta_minutes) return a.eta_minutes - b.eta_minutes;
    return b.ready_batteries_count - a.ready_batteries_count;
  });

  return {
    origin_station_id,
    origin_name: origin.name,
    min_charged_batteries,
    alternatives,
    top_recommendation: alternatives.find((a) => a.recommended) || null,
  };
}

function prepareTechnicianHandoffHandler(db, input) {
  const {
    incident_id,
    priority,
    reason,
    required_skills = ['EV swap charger diagnostics', 'Multimeter / load check'],
    safety_precautions = ['Follow station isolation SOP before touching internal components'],
  } = input;

  const incident = db.prepare('SELECT * FROM incidents WHERE id = ?').get(incident_id);
  if (!incident) {
    const err = new Error(`Incident not found: ${incident_id}`);
    err.code = 'INCIDENT_NOT_FOUND';
    throw err;
  }

  const station = db.prepare('SELECT * FROM stations WHERE id = ?').get(incident.station_id);
  const telemetry = db
    .prepare(
      'SELECT * FROM telemetry_snapshots WHERE station_id = ? ORDER BY observed_at DESC, rowid DESC LIMIT 1'
    )
    .get(incident.station_id);
  const checks = db
    .prepare(
      'SELECT check_id, title, outcome, actor_name, note, observed_at FROM check_executions WHERE incident_id = ? ORDER BY observed_at ASC'
    )
    .all(incident_id);
  const evidence = db
    .prepare(
      'SELECT type, actor_role, actor_name, summary, created_at FROM evidence WHERE incident_id = ? ORDER BY created_at DESC LIMIT 8'
    )
    .all(incident_id);

  const affectedBays = safeJsonParse(incident.affected_bay_ids_json, []);
  const safetyFlags = safeJsonParse(incident.safety_flags_json, []);

  const dossier = {
    incident_code: incident.code,
    station_name: station ? `${station.name} (${station.id})` : incident.station_id,
    affected_bays: affectedBays,
    category: incident.category,
    severity: incident.severity,
    safety_flags: safetyFlags,
    telemetry_snapshot: telemetry
      ? {
          id: telemetry.id,
          mains_voltage_v: telemetry.mains_voltage_v,
          output_voltage_v: telemetry.output_voltage_v,
          output_current_a: telemetry.output_current_a,
          pack_temp_c: telemetry.pack_temp_c,
          error_code: telemetry.error_code,
          observed_at: telemetry.observed_at,
        }
      : null,
    attempted_checks: checks,
    recent_evidence: evidence,
    note: 'DRAFT ONLY — Human Ops approval required before technician dispatch.',
  };

  const nowIso = new Date().toISOString();
  const handoffId = generateId('ho');

  // Strict policy: ALWAYS DRAFT, never auto-dispatch.
  db.prepare(`
    INSERT INTO handoffs (
      id, incident_id, priority, status, reason,
      required_skills_json, safety_precautions_json, dossier_json,
      assigned_tech_name, assigned_by, eta_minutes, created_at, assigned_at, updated_at
    ) VALUES (?, ?, ?, 'DRAFT', ?, ?, ?, ?, NULL, NULL, NULL, ?, NULL, ?)
  `).run(
    handoffId,
    incident_id,
    priority,
    reason,
    JSON.stringify(required_skills),
    JSON.stringify(safety_precautions),
    JSON.stringify(dossier),
    nowIso,
    nowIso
  );

  db.prepare('UPDATE incidents SET active_handoff_id = ?, updated_at = ? WHERE id = ?').run(
    handoffId,
    nowIso,
    incident_id
  );

  return {
    handoff_id: handoffId,
    incident_id,
    priority,
    status: 'DRAFT',
    auto_dispatched: false,
    reason,
    required_skills,
    safety_precautions,
    dossier,
    created_at: nowIso,
  };
}

function runHealthVerificationCheckHandler(db, input, { incidentId, actorRole }) {
  const { incident_id, station_id, bay_ids, mode = 'AUTO' } = input;
  const incident = db.prepare('SELECT * FROM incidents WHERE id = ?').get(incident_id);
  if (!incident) {
    const err = new Error(`Incident not found: ${incident_id}`);
    err.code = 'INCIDENT_NOT_FOUND';
    throw err;
  }

  if (incidentId !== incident.id || incident.station_id !== station_id || !sameBayScope(incident.affected_bay_ids_json,bay_ids) || incident.state !== 'VERIFYING') throw new Error('Verification requires exact active incident and complete bay scope');
  if (mode !== 'AUTO' && !['partner','ops','technician'].includes(actorRole)) throw new Error('Explicit simulation modes require a human operator context');
  const nowMs = Date.now();
  let observedAt = new Date(nowMs).toISOString();
  let expiresAt = new Date(nowMs + CONFIG.MAX_VERIFICATION_CHECK_AGE_MS).toISOString();

  let healthOk = 1;
  let chargeCycleOk = 1;
  let sohOk = 1;
  let voltageV = 58.2;
  let currentA = 14.2;
  let tempC = 31.2;
  let note = 'Simulated post-repair health and charge-cycle check.';

  if (mode === 'FORCE_PASS') {
    healthOk = 1;
    chargeCycleOk = 1;
    sohOk = 1;
    voltageV = 58.2;
    currentA = 14.4;
    tempC = 31.2;
    note = 'Simulated FORCE_PASS fresh health & charge-cycle verification check.';
  } else if (mode === 'FORCE_FAIL') {
    healthOk = 1;
    chargeCycleOk = 0;
    sohOk = 1;
    voltageV = 53.8;
    currentA = 4.1;
    tempC = 38.4;
    note = 'Simulated FORCE_FAIL verification check — voltage sag & low charge current.';
  } else if (mode === 'FORCE_STALE') {
    const staleMs = nowMs - 45 * 60 * 1000;
    observedAt = new Date(staleMs).toISOString();
    expiresAt = new Date(staleMs + CONFIG.MAX_VERIFICATION_CHECK_AGE_MS).toISOString();
    healthOk = 1;
    chargeCycleOk = 1;
    sohOk = 1;
    voltageV = 58.0;
    currentA = 13.9;
    tempC = 31.0;
    note = 'Simulated FORCE_STALE check (45 min old) — must be rejected by freshness gate.';
  } else {
    const samples = bay_ids.map(bay => db.prepare('SELECT * FROM telemetry_snapshots WHERE station_id=? AND bay_code=? ORDER BY observed_at DESC,rowid DESC LIMIT 1').get(station_id,bay));
    const safe = samples.every(t => t && computeTelemetryFreshness(t,nowMs).fresh && [t.pack_temp_c,t.mains_voltage_v,t.output_voltage_v,t.output_current_a].every(Number.isFinite) && t.pack_temp_c <= CONFIG.MAX_SAFE_TEMP_C && t.mains_voltage_v >= CONFIG.MIN_SAFE_VOLTAGE_V && t.mains_voltage_v <= CONFIG.MAX_SAFE_VOLTAGE_V && t.output_voltage_v >= CONFIG.MIN_PASSING_CHARGE_VOLTAGE_V && t.output_current_a >= CONFIG.MIN_PASSING_CHARGE_CURRENT_A && !t.error_code);
    if (!safe) {
      healthOk=0; chargeCycleOk=0; voltageV=0; currentA=0; tempC=0;
      note='AUTO simulation cannot establish verification: missing, stale, mismatched or unhealthy scoped telemetry.';
    } else {
      voltageV=Math.min(...samples.map(t=>t.output_voltage_v));
      currentA=Math.min(...samples.map(t=>t.output_current_a));
      tempC=Math.max(...samples.map(t=>t.pack_temp_c));
      note='AUTO simulated measurement passed from fresh scoped telemetry.';
    }
  }

  const candidate = {
    health_ok: healthOk,
    charge_cycle_ok: chargeCycleOk,
    soh_ok: sohOk,
    voltage_v: voltageV,
    current_a: currentA,
    temp_c: tempC,
    result: 'PASS',
    observed_at: observedAt,
  };

  // Validate technical thresholds (ignore stale reason when setting record result flag)
  const techEval = evaluateVerificationCheckRecord(candidate, {
    nowMs: mode === 'FORCE_STALE' ? Date.parse(observedAt) : nowMs,
  });
  const result = techEval.passed ? 'PASS' : 'FAIL';
  const failureReasons = techEval.reasons;

  const checkId = generateId('ver');
  db.prepare(`
    INSERT INTO verification_checks (
      id, incident_id, station_id, bay_ids_json,
      health_ok, charge_cycle_ok, soh_ok,
      voltage_v, current_a, temp_c,
      result, failure_reasons_json,
      performed_by_role, performed_by_name, note,
      is_simulated, observed_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'agent', 'Verification Stream', ?, 1, ?, ?)
  `).run(
    checkId,
    incident_id,
    station_id,
    JSON.stringify(bay_ids),
    healthOk,
    chargeCycleOk,
    sohOk,
    voltageV,
    currentA,
    tempC,
    result,
    JSON.stringify(failureReasons),
    note,
    observedAt,
    expiresAt
  );

  return {
    id: checkId,
    incident_id,
    station_id,
    bay_ids,
    health_ok: healthOk,
    charge_cycle_ok: chargeCycleOk,
    soh_ok: sohOk,
    voltage_v: voltageV,
    current_a: currentA,
    temp_c: tempC,
    result,
    failure_reasons: failureReasons,
    performed_by_role: 'agent',
    performed_by_name: 'Verification Stream',
    note,
    is_simulated: 1,
    observed_at: observedAt,
    expires_at: expiresAt,
    mode,
  };
}

export const TOOL_DEFINITIONS = [
  {
    name: 'read_station_telemetry',
    description: 'Read latest simulated telemetry snapshot for a station/bay with freshness metadata.',
    inputSchema: SCHEMAS.tools.read_station_telemetry,
    sideEffect: 'READ',
    handler: readStationTelemetryHandler,
  },
  {
    name: 'get_approved_checks',
    description: 'Retrieve approved non-invasive diagnostic checks for a fault category.',
    inputSchema: SCHEMAS.tools.get_approved_checks,
    sideEffect: 'READ',
    handler: getApprovedChecksHandler,
  },
  {
    name: 'record_check_result',
    description: 'Persist an approved non-invasive guided check execution result and evidence row.',
    inputSchema: SCHEMAS.tools.record_check_result,
    sideEffect: 'WRITE_SIMULATED',
    handler: recordCheckResultHandler,
  },
  {
    name: 'update_bay_availability',
    description: 'Update simulated bay status. AVAILABLE requires trusted closure authorization.',
    inputSchema: SCHEMAS.tools.update_bay_availability,
    sideEffect: 'WRITE_SIMULATED',
    handler: updateBayAvailabilityHandler,
  },
  {
    name: 'find_driver_alternatives',
    description: 'Rank nearby swap stations by freshness, ready batteries (SOC >= 80%), and ETA.',
    inputSchema: SCHEMAS.tools.find_driver_alternatives,
    sideEffect: 'READ',
    handler: findDriverAlternativesHandler,
  },
  {
    name: 'prepare_technician_handoff',
    description: 'Create a DRAFT technician escalation dossier. Never auto-dispatches technicians.',
    inputSchema: SCHEMAS.tools.prepare_technician_handoff,
    sideEffect: 'WRITE_SIMULATED',
    handler: prepareTechnicianHandoffHandler,
  },
  {
    name: 'run_health_verification_check',
    description: 'Execute a simulated post-repair health and charge-cycle verification check.',
    inputSchema: SCHEMAS.tools.run_health_verification_check,
    sideEffect: 'WRITE_SIMULATED',
    handler: runHealthVerificationCheckHandler,
  },
];

const TOOL_MAP = Object.fromEntries(TOOL_DEFINITIONS.map((t) => [t.name, t]));

/**
 * Invoke a bounded tool with strict input schema validation and mandatory
 * logging to tool_invocations (including validation failures).
 */
export function invokeTool(db, { toolName, input, incidentId = null, agentRunId = null, actorRole = null }) {
  const startMs = Date.now();
  const createdAt = new Date(startMs).toISOString();
  const invocationId = generateId('ti');

  const logRow = ({ output, validationOk, errorMessage = null }) => {
    const durationMs = Date.now() - startMs;
    try {
      db.prepare(`
        INSERT INTO tool_invocations
          (id, agent_run_id, incident_id, tool_name, input_json, output_json, validation_ok, error_message, duration_ms, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        invocationId,
        agentRunId && db.prepare('SELECT id FROM agent_runs WHERE id=?').get(agentRunId) ? agentRunId : null,
        incidentId && db.prepare('SELECT id FROM incidents WHERE id=?').get(incidentId) ? incidentId : null,
        String(toolName || 'unknown'),
        JSON.stringify(input ?? null),
        JSON.stringify(output ?? null),
        validationOk ? 1 : 0,
        errorMessage,
        durationMs,
        createdAt
      );
    } catch (err) {
      if (validationOk) throw err;
    }
  };

  const toolDef = typeof toolName === 'string' && Object.hasOwn(TOOL_MAP, toolName) ? TOOL_MAP[toolName] : null;
  if (!toolDef) {
    const error = `Unknown tool: ${toolName}`;
    logRow({ output: null, validationOk: false, errorMessage: error });
    return { ok: false, tool_name: toolName, output: null, validation_ok: false, error };
  }

  const schema = SCHEMAS.tools[toolName] || toolDef.inputSchema;
  const validation = validateSchema(schema, input, `tools.${toolName}`);
  if (!validation.ok) {
    const error = `Validation failed: ${validation.errors.join('; ')}`;
    logRow({ output: null, validationOk: false, errorMessage: error });
    return { ok: false, tool_name: toolName, output: null, validation_ok: false, error };
  }

  try {
    return withTransaction(db, () => {
      const output = toolDef.handler(db, input, {incidentId,agentRunId,actorRole});
      logRow({output,validationOk:true});
      return {ok:true,tool_name:toolName,output,validation_ok:true};
    });
  } catch (err) {
    const error = err?.message || 'Tool execution failed';
    logRow({ output: null, validationOk: false, errorMessage: error });
    return { ok: false, tool_name: toolName, output: null, validation_ok: false, error };
  }
}
