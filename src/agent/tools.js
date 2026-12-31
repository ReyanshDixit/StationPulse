/**
 * Bounded Agent Tools with strict schema validation and audit logging.
 * Every invocation (including schema validation failures) is persisted to tool_invocations.
 */

import { CONFIG, isDemoMode } from '../config.js';
import { driverEligibility } from '../services/driver-eligibility.js';
import { createHash } from 'node:crypto';
import recoveryContract from '../../docs/recovery-contract.json' with { type: 'json' };
import { SCHEMAS, validateSchema } from '../shared/schemas.js';
import { APPROVED_CHECKS, APPROVED_CHECK_MAP } from '../shared/catalog.js';
import {
  generateId,
  refreshStationStatus,
  safeJsonParse,
  withTransaction,
  onTransactionRollback,
  isTransactionActive,
  hasTrustedTransactionAudit,
  verifyAuditChain,
  verifyAuditHistory,
  isClosureAuthorized,
  appendAuditEvent,
  withVerificationInsertPermit,
} from '../db/database.js';
import { verificationMac } from '../db/provenance.js';
import { evaluateVerificationCheckRecord, sameBayScope } from '../domain/closure-gate.js';
import { evaluateScopedSafety, detectHazards, validateAgentTextSafety } from '../domain/safety-gate.js';
import { scopedStreamSafety } from './streams/boundary.js';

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
  if (!Number.isFinite(obsMs) || new Date(obsMs).toISOString() !== telemetry.observed_at || telemetry.is_simulated !== 1) {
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

function readStationTelemetryHandler(db, input, { incidentId }) {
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

  if (telemetry && telemetry.is_simulated !== 1) { telemetry=null; bayMatched=false; }
  const { fresh, age_minutes } = computeTelemetryFreshness(telemetry);
  const scope = incidentId ? safeJsonParse(db.prepare('SELECT affected_bay_ids_json FROM incidents WHERE id=?').get(incidentId)?.affected_bay_ids_json,[]) : null;
  const inScope = !scope || !bay_id || scope.includes(normalizeBayCode(station_id,bay_id));

  return {
    station_id,
    station_name: station.name,
    station_status: station.status,
    bay_requested: bay_id || null,
    bay_matched: bayMatched,
    telemetry: telemetry ? (({ provenance_source, ...rest }) => rest)(telemetry) : null,
    fresh: fresh && (!bay_id || bayMatched) && inScope,
    age_minutes,
    max_age_minutes: round1(CONFIG.MAX_TELEMETRY_AGE_MS / 60000),
  };
}

function getApprovedChecksHandler(db, input, { incidentId }) {
  const { category } = input;
  if (incidentId) {
    const incident = db.prepare('SELECT * FROM incidents WHERE id=?').get(incidentId);
    if (!incident || incident.state === 'CLOSED' || incident.safety_locked || incident.category !== category) throw new Error('Guided checks are outside active incident scope');
    const safety = scopedStreamSafety(db,incident);
    if (safety.safetyLock || !safety.fresh || safety.samples.some(sample=>!sample || sample.is_simulated!==1 || (sample.bay_code!==null && !computeTelemetryFreshness(sample).fresh))) throw new Error('Current simulated evidence does not permit scoped guided checks');
  }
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
  const safety=scopedStreamSafety(db,incident,note||'');
  if(safety.safetyLock||!safety.fresh||safety.samples.some(sample=>!sample || sample.is_simulated!==1 || (sample.bay_code!==null && !computeTelemetryFreshness(sample).fresh))) throw new Error('Current scoped safety evidence does not permit guided check');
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
  if (!target || (target.state === 'CLOSED' && status !== 'AVAILABLE') || target.station_id!==station_id || !normalized.every(x=>safeJsonParse(target.affected_bay_ids_json,[]).includes(x))) throw new Error('Bay update outside incident scope');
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
    .prepare('SELECT * FROM stations WHERE id != ? AND is_simulated=1')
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

    const eligibility = driverEligibility(db, st, bays, batteries, nowMs);
    const meetsRequirement = eligibility.eligible_ready_count >= min_charged_batteries && eligibility.eligible_bay_count > 0;
    const recommended = fresh && meetsRequirement;
    const readyBatteriesCount = recommended ? eligibility.eligible_ready_count : eligibility.ready_count;
    const availableBaysCount = recommended ? eligibility.eligible_bay_count : eligibility.available_count;
    const distanceKm = round2(haversineKm(origin.lat, origin.lng, st.lat, st.lng));
    const etaMinutes = Math.max(2, Math.round(distanceKm * 3.5 + 1));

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
      recommended,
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

function prepareTechnicianHandoffHandler(db, input, { incidentId }) {
  const {
    incident_id,
    priority: requestedPriority,
    reason,
    required_skills: requestedSkills = ['EV swap station simulated fault review'],
    safety_precautions: requestedPrecautions = [],
  } = input;

  const incident = db.prepare('SELECT * FROM incidents WHERE id = ?').get(incident_id);
  if (!incident) {
    const err = new Error(`Incident not found: ${incident_id}`);
    err.code = 'INCIDENT_NOT_FOUND';
    throw err;
  }

  if (incidentId !== incident.id || incident.state === 'CLOSED') throw new Error('Handoff requires an active scoped incident');
  if (!validateAgentTextSafety([reason,...requestedSkills,...requestedPrecautions].join(' ')).safe) throw new Error('Unsafe handoff text');
  const skillsByCategory = {THERMAL_ALERT:'Thermal fault review',POWER_OUTAGE:'Power-fault review',CONNECTOR_ISSUE:'Connector fault review',CHARGER_FAULT:'Charger fault review',BATTERY_NOT_CHARGING:'Battery charging fault review',NETWORK_OFFLINE:'Network fault review'};
  const required_skills = ['Authorized simulated station fault review',skillsByCategory[incident.category] || 'Station diagnostics review'];
  const safety_precautions = ['Simulation only. No equipment action. Human Ops review required.'];
  const active = incident.active_handoff_id
    ? db.prepare('SELECT * FROM handoffs WHERE id=? AND incident_id=?').get(incident.active_handoff_id, incident.id)
    : null;
  if (incident.active_handoff_id && (!active || active.status !== 'DRAFT')) throw new Error('An active non-draft handoff cannot be replaced');
  const drafts = db.prepare("SELECT * FROM handoffs WHERE incident_id=? AND status='DRAFT' ORDER BY rowid DESC LIMIT 2").all(incident.id);
  if (drafts.length > 1 || (active && drafts[0]?.id !== active.id)) throw new Error('Ambiguous draft handoff state');
  const draft = active || drafts[0] || null;
  if (db.prepare("SELECT id FROM handoffs WHERE incident_id=? AND status IN ('ASSIGNED','IN_PROGRESS') LIMIT 1").get(incident.id)) throw new Error('A dispatched handoff cannot be replaced');
  const priorityOrder = ['P1_SAFETY', 'P2_URGENT', 'P3_STANDARD'];
  const scopedSafety = scopedStreamSafety(db,incident,reason);
  const priority = scopedSafety.safetyLock ? 'P1_SAFETY' : priorityOrder[Math.min(priorityOrder.indexOf(requestedPriority), draft ? priorityOrder.indexOf(draft.priority) : 2)];
  if (!priority || (draft && (draft.assigned_tech_name!==null || draft.assigned_by!==null || draft.assigned_at!==null))) throw new Error('Invalid draft handoff state');

  const station = db.prepare('SELECT * FROM stations WHERE id = ?').get(incident.station_id);
  const affectedBays = safeJsonParse(incident.affected_bay_ids_json, []);
  const telemetry = affectedBays.length===1
    ? db.prepare('SELECT * FROM telemetry_snapshots WHERE station_id=? AND bay_code=? ORDER BY observed_at DESC,rowid DESC LIMIT 1').get(incident.station_id,affectedBays[0])
    : null;
  const checks = db
    .prepare(
      'SELECT check_id, title, outcome, actor_name, note, observed_at FROM check_executions WHERE incident_id = ? ORDER BY observed_at DESC,rowid DESC LIMIT 50'
    )
    .all(incident_id);
  const evidence = db
    .prepare(
      'SELECT type, actor_role, actor_name, summary, created_at FROM evidence WHERE incident_id = ? ORDER BY created_at DESC LIMIT 8'
    )
    .all(incident_id);

  const safetyFlags = scopedSafety.flags;

  const dossier = {
    incident_code: incident.code,
    station_name: station ? `${station.name} (${station.id})` : incident.station_id,
    affected_bays: affectedBays,
    category: incident.category,
    severity: incident.severity,
    safety_flags: safetyFlags,
    telemetry_snapshot: telemetry?.is_simulated === 1
      ? {
          id: telemetry.id,
          mains_voltage_v: telemetry.mains_voltage_v,
          output_voltage_v: telemetry.output_voltage_v,
          output_current_a: telemetry.output_current_a,
          pack_temp_c: telemetry.pack_temp_c,
          error_code: containsCredentialText(telemetry.error_code)?'[REDACTED]':telemetry.error_code,
          observed_at: telemetry.observed_at,
        }
      : null,
    attempted_checks: checks.map(row=>({...row, actor_name:containsCredentialText(row.actor_name)?'[REDACTED]':row.actor_name,note:containsCredentialText(row.note)?'[REDACTED]':row.note})),
    recent_evidence: evidence.map(row=>({...row, actor_name:containsCredentialText(row.actor_name)?'[REDACTED]':row.actor_name,summary:containsCredentialText(row.summary)?'[REDACTED]':row.summary})),
    note: 'DRAFT ONLY — Human Ops approval required before technician dispatch.',
  };

  const nowIso = new Date().toISOString();
  const handoffId = draft?.id || generateId('ho');
  const createdAt = draft?.created_at || nowIso;
  const skillsJson = JSON.stringify(required_skills);
  const precautionsJson = JSON.stringify(safety_precautions);
  const dossierJson = JSON.stringify(dossier);

  if (draft) {
    if (draft.priority !== priority || draft.reason !== reason || draft.required_skills_json !== skillsJson || draft.safety_precautions_json !== precautionsJson || draft.dossier_json !== dossierJson) {
      db.prepare("UPDATE handoffs SET priority=?,reason=?,required_skills_json=?,safety_precautions_json=?,dossier_json=?,updated_at=? WHERE id=? AND status='DRAFT'")
        .run(priority,reason,skillsJson,precautionsJson,dossierJson,nowIso,handoffId);
    }
  } else {
    db.prepare(`
      INSERT INTO handoffs (
        id, incident_id, priority, status, reason,
        required_skills_json, safety_precautions_json, dossier_json,
        assigned_tech_name, assigned_by, eta_minutes, created_at, assigned_at, updated_at
      ) VALUES (?, ?, ?, 'DRAFT', ?, ?, ?, ?, NULL, NULL, NULL, ?, NULL, ?)
    `).run(handoffId, incident_id, priority, reason, skillsJson, precautionsJson, dossierJson, createdAt, nowIso);
  }
  if (incident.active_handoff_id !== handoffId) {
    db.prepare('UPDATE incidents SET active_handoff_id = ?, updated_at = ? WHERE id = ?').run(handoffId,nowIso,incident_id);
  }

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
    created_at: createdAt,
  };
}

function runHealthVerificationCheckHandler(db, input, { incidentId, actorRole }) {
  const { incident_id, station_id, bay_ids, mode = 'AUTO' } = input;
  if (mode !== 'AUTO' && !isDemoMode()) {
    const err = new Error('Forced verification modes require explicit offline demo mode');
    err.code = 'VERIFICATION_MODE_REQUIRES_DEMO';
    throw err;
  }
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
    const scoped = evaluateScopedSafety(db,incident);
    const safe = scoped.fresh && !scoped.safetyLock && scoped.samples.every(t=>t?.is_simulated===1 && computeTelemetryFreshness(t,nowMs).fresh) && samples.every(t => t && computeTelemetryFreshness(t,nowMs).fresh && [t.pack_temp_c,t.mains_voltage_v,t.output_voltage_v,t.output_current_a].every(Number.isFinite) && t.pack_temp_c <= CONFIG.MAX_SAFE_TEMP_C && t.mains_voltage_v >= CONFIG.MIN_SAFE_VOLTAGE_V && t.mains_voltage_v <= CONFIG.MAX_SAFE_VOLTAGE_V && t.output_voltage_v >= CONFIG.MIN_PASSING_CHARGE_VOLTAGE_V && t.output_current_a >= CONFIG.MIN_PASSING_CHARGE_CURRENT_A && !t.error_code);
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
  withVerificationInsertPermit(db, () => db.prepare(`
    INSERT INTO verification_checks (
      id, incident_id, station_id, bay_ids_json,
      health_ok, charge_cycle_ok, soh_ok,
      voltage_v, current_a, temp_c,
      result, failure_reasons_json,
      performed_by_role, performed_by_name, note,
      is_simulated, verification_mode, provenance_mac, observed_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'agent', 'Verification Stream', ?, 1, ?, ?, ?, ?)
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
    mode,
    verificationMac(db, { id: checkId, incident_id, station_id, bay_ids_json: JSON.stringify(bay_ids), health_ok: healthOk, charge_cycle_ok: chargeCycleOk, soh_ok: sohOk, voltage_v: voltageV, current_a: currentA, temp_c: tempC, result, failure_reasons_json: JSON.stringify(failureReasons), performed_by_role: 'agent', performed_by_name: 'Verification Stream', note, is_simulated: 1, verification_mode: mode, observed_at: observedAt, expires_at: expiresAt }),
    observedAt,
    expiresAt
  ));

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

const INTERNAL_DEFINITIONS = [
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

const TOOL_CONTRACT = recoveryContract.tools;
const LOG_LIMIT = recoveryContract.bounds.invocation_input_output_max_utf8_bytes_each;
const ERROR_LIMIT = recoveryContract.bounds.tool_error_max_chars;
const TOOL_MAP = new Map(INTERNAL_DEFINITIONS.map((t) => [t.name, t]));
const deepFreeze = (value) => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
};
deepFreeze(TOOL_CONTRACT);

export const TOOL_DEFINITIONS = Object.freeze(INTERNAL_DEFINITIONS.map(({name, description, sideEffect}) =>
  Object.freeze({name, description, sideEffect,
    inputSchema: TOOL_CONTRACT[name].input,
    outputSchema: TOOL_CONTRACT[name].success,
    failureSchema: TOOL_CONTRACT[name].failure,
    handler: (db,input,context={}) => {
      const safeContext=readEnvelope(context,['incidentId','agentRunId','actorRole','requestId']);
      return invokeTool(db,safeContext ? {...safeContext,toolName:name,input} : null);
    }
  })
));

const SAFE_ERRORS = {
  STATION_NOT_FOUND: 'Station not found',
  INCIDENT_NOT_FOUND: 'Incident not found',
  BAY_NOT_FOUND: 'Bay not found',
  UNAPPROVED_CHECK_ID: 'Check ID not in approved non-invasive catalog',
  VERIFICATION_REQUIRED_FOR_AVAILABLE: 'Refused bay restoration without trusted closure authorization',
  INVALID_TOOL: 'Unknown tool',
  INVALID_INPUT: 'Tool input validation failed',
  INVALID_CONTEXT: 'Invalid or mismatched tool invocation context',
  CREDENTIAL_TEXT: 'Credential-looking text rejected from synthetic mutation',
  INVALID_OUTPUT: 'Tool output validation failed',
  TOOL_REJECTED: 'Tool execution rejected',
  TOOL_LOG_FAILED: 'Tool invocation log unavailable',
  AUDIT_INVALID: 'Tool mutation denied by audit integrity gate',
  NOT_SIMULATED: 'Tool denied for non-simulated station',
  TRANSACTION_ROLLED_BACK: 'Tool result discarded after transaction rolled back',
  VERIFICATION_MODE_REQUIRES_DEMO: 'Forced verification modes require explicit offline demo mode'
};
function toolError(code) {
  const error = new Error(SAFE_ERRORS[code]);
  error.code = code;
  return error;
}
function safeError(err) {
  let code;
  try { code = err && Object.getOwnPropertyDescriptor(err,'code')?.value; } catch {}
  return (typeof code === 'string' && Object.hasOwn(SAFE_ERRORS,code) ? SAFE_ERRORS[code] : SAFE_ERRORS.TOOL_REJECTED).slice(0,ERROR_LIMIT);
}

function encodedStringBytes(value) {
  let bytes = Buffer.byteLength(value,'utf8') + 2;
  for (let i=0; i<value.length; i++) {
    const code=value.charCodeAt(i);
    if (code === 34 || code === 92 || [8,9,10,12,13].includes(code)) bytes++;
    else if (code < 32) bytes += 5;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next=value.charCodeAt(i+1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else bytes+=3;
    } else if (code >= 0xdc00 && code <= 0xdfff) bytes+=3;
  }
  return bytes;
}

function inspectJson(value, maxNodes = 12000) {
  let nodes = 0, bytes = 0, chars = 0;
  const seen = new Set();
  const string = (v) => {
    chars += v.length;
    if (chars > 262144) return false;
    bytes += encodedStringBytes(v);
    return true;
  };
  const invalid = Symbol('invalid');
  const walk = (v, depth) => {
    if (++nodes > maxNodes || depth > 32) return invalid;
    if (v === null) { bytes+=4; return null; }
    if (typeof v === 'string') return string(v) ? v : invalid;
    if (typeof v === 'boolean') { bytes+=v?4:5; return v; }
    if (typeof v === 'number') { if (!Number.isFinite(v)) return invalid; bytes+=String(v).length; return v; }
    if (typeof v !== 'object' || seen.has(v)) return invalid;
    const proto = Object.getPrototypeOf(v);
    const array = Array.isArray(v);
    const keys = Reflect.ownKeys(v);
    if (array) {
      if (proto !== Array.prototype || v.length > maxNodes || keys.length !== v.length + 1) return invalid;
      if (keys.some((k,i)=>i<v.length&&k!==String(i))) return invalid;
    } else if (proto !== null && proto !== Object.prototype) return invalid;
    seen.add(v);
    bytes += 2;
    let count=0;
    const copy=array?[]:Object.create(null);
    for (const key of keys) {
      if (array && key === 'length') continue;
      if (++count > maxNodes || typeof key !== 'string' || ['__proto__','prototype','constructor','toJSON'].includes(key)) return invalid;
      if (count > 1) bytes++;
      if (!array) { if (!string(key)) return invalid; bytes++; }
      const d = Object.getOwnPropertyDescriptor(v,key);
      if (!d || !d.enumerable || !Object.hasOwn(d,'value')) return invalid;
      const item=walk(d.value,depth+1);
      if (item===invalid) return invalid;
      copy[key]=item;
    }
    seen.delete(v);
    return copy;
  };
  let copy=invalid;
  try { copy=walk(value,0); } catch {}
  const valid=copy!==invalid;
  return {valid,bytes:valid?bytes:null,value:valid?copy:null};
}

export function containsCredentialText(value) {
  const inspection=inspectJson(value);
  if (!inspection.valid) return true;
  const normalize=text=>text.normalize('NFKC').replace(/[​-‏‪-‮⁠-⁯﻿]/gu,'');
  const sensitiveField=/^(?:api[-_\s]?key|secret|password|access[-_\s]?token|refresh[-_\s]?token|client[-_\s]?secret|private[-_\s]?key|token|authorization|credential)$/i;
  const scanText=text=>{
    const normalized=normalize(text);
    return /\b(?:api[-_\s]?key|secret|password|access[-_\s]?token|authorization|credential)\s*[:=]\s*\S+/i.test(normalized) ||
      /\bbearer\s+[a-z0-9._~+/=-]{6,}/i.test(normalized) ||
      /\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|AIza[a-z0-9_-]{20,})\b/i.test(normalized) ||
      /-----BEGIN [A-Z ]*PRIVATE KEY-----/i.test(normalized);
  };
  const nonempty=v=>v!==null&&(typeof v==='string'?normalize(v).trim().length>0:typeof v==='object'?Object.keys(v).length>0:true);
  const scan=v=>{
    if (typeof v==='string') return scanText(v);
    return v!==null && typeof v==='object' && Object.entries(v).some(([key,child])=>
      scanText(key)||(sensitiveField.test(normalize(key).trim())&&nonempty(child))||scan(child));
  };
  return scan(inspection.value);
}

function summarizeJson(value, schema, inspection) {
  if (!inspection.valid) return {redacted:true,truncated:true,original_length:null,reason:'not_bounded_json'};
  if (value === null) return null;
  const originalLength = inspection.bytes;
  if (originalLength > LOG_LIMIT || !schema) return {redacted:true,truncated:originalLength > LOG_LIMIT,original_length:originalLength};
  const redact = (v, sc) => {
    if (v === null) return null;
    if (!sc) return '[REDACTED]';
    if (typeof v === 'string') return (sc.enum?.includes(v) || sc.const === v) ? v : '[REDACTED]';
    if (typeof v === 'number' || typeof v === 'boolean') return (sc.type===typeof v|| (sc.type==='integer'&&Number.isInteger(v))) ? v : '[REDACTED]';
    if (Array.isArray(v)) return v.map(x=>redact(x,sc.items));
    const result = Object.create(null);
    for (const [key,item] of Object.entries(sc.properties||{})) {
      if (Object.hasOwn(v,key)) result[key]=redact(v[key],item);
    }
    const removed = Object.keys(v).filter(key=>!Object.hasOwn(sc.properties||{},key)).length;
    if (removed) result.redacted_unknown_fields = removed;
    return result;
  };
  const redacted = redact(value,schema);
  if (Buffer.byteLength(JSON.stringify(redacted),'utf8') > LOG_LIMIT) return {redacted:true,truncated:true,original_length:originalLength};
  return redacted;
}

function invalidReference(value) {
  if (typeof value !== 'string') return {invalid:true,type:typeof value};
  if (value.length > LOG_LIMIT) return {invalid:true,original_length:Buffer.byteLength(value,'utf8')};
  return {invalid:true,sha256:createHash('sha256').update(value).digest('hex')};
}

function diagnostic(invocationId, toolName, status) {
  console.error(JSON.stringify({event:'tool_invocation_diagnostic',invocation_id:invocationId,tool_name:toolName,status}));
}

function readEnvelope(value, allowedKeys) {
  try {
    if (!value || typeof value!=='object' || Array.isArray(value)) return null;
    const proto=Object.getPrototypeOf(value);
    if (proto!==Object.prototype && proto!==null) return null;
    const keys=Reflect.ownKeys(value);
    if (keys.length>allowedKeys.length) return null;
    const result=Object.create(null);
    for (const key of keys) {
      if (typeof key!=='string' || !allowedKeys.includes(key)) return null;
      const descriptor=Object.getOwnPropertyDescriptor(value,key);
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor,'value')) return null;
      result[key]=descriptor.value;
    }
    return result;
  } catch { return null; }
}

export function invokeTool(db, envelope) {
  const outer=readEnvelope(envelope,['toolName','input','incidentId','agentRunId','actorRole','requestId']);
  let {toolName,input,incidentId=null,agentRunId=null,actorRole=null,requestId=null}=outer||Object.create(null);
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(requestId)) requestId = null;
  const startMs = Date.now();
  const createdAt = new Date(startMs).toISOString();
  const invocationId = generateId('ti');
  const toolDef = typeof toolName === 'string' ? TOOL_MAP.get(toolName) : null;
  const name = toolDef?.name || 'unknown';
  const contract = TOOL_CONTRACT[name];
  const inputInspection = inspectJson(input);
  input = inputInspection.value;
  let incident = null;
  let agentRun = null;
  let contextLookupFailed = false;
  try {
    if (typeof incidentId === 'string' && incidentId.length <= 60) incident = db.prepare('SELECT * FROM incidents WHERE id=?').get(incidentId) || null;
    if (typeof agentRunId === 'string' && agentRunId.length <= 60) agentRun = db.prepare('SELECT id,incident_id FROM agent_runs WHERE id=?').get(agentRunId) || null;
  } catch {
    contextLookupFailed = true;
  }
  const inputSummary = summarizeJson(input,contract?.input,inputInspection);
  const invalidRefs = {};
  if (incidentId !== null && !incident) invalidRefs.incident_id = invalidReference(incidentId);
  if (agentRunId !== null && (!agentRun || agentRun.incident_id !== incidentId)) invalidRefs.agent_run_id = invalidReference(agentRunId);
  const logInput = Object.keys(invalidRefs).length ? {input:inputSummary,invalid_references:invalidRefs} : inputSummary;
  let inputJson = JSON.stringify(logInput);
  if (Buffer.byteLength(inputJson,'utf8') > LOG_LIMIT) inputJson = JSON.stringify({redacted:true,truncated:true,original_length:Buffer.byteLength(inputJson,'utf8'),invalid_references:invalidRefs});
  const failure = (error) => ({ok:false,tool_name:name,output:null,validation_ok:false,error:error.slice(0,ERROR_LIMIT)});

  function persistResult(result) {
    const outputSummary = result.ok ? summarizeJson(result.output,contract.success.properties.output,inspectJson(result.output)) : null;
    const args = [invocationId, agentRun && agentRun.incident_id === incidentId ? agentRun.id : null,
      incident?.id || null, name, inputJson, JSON.stringify(outputSummary), result.ok ? 1 : 0,
      result.ok ? null : result.error, Math.max(0,Date.now()-startMs), requestId, createdAt];
    const insert = () => db.prepare(`
      INSERT INTO tool_invocations
        (id,agent_run_id,incident_id,tool_name,input_json,output_json,validation_ok,error_message,duration_ms,request_id,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
    `).run(...args);
    function afterRollback() {
      if (result.ok) {
        args[6] = 0;
        args[5] = 'null';
        args[7] = SAFE_ERRORS.TRANSACTION_ROLLED_BACK;
      }
      try {
        const rolledBackRefs={};
        if (args[1] && !db.prepare('SELECT id FROM agent_runs WHERE id=?').get(args[1])) {
          rolledBackRefs.agent_run_id=invalidReference(args[1]); args[1]=null;
        }
        if (args[2] && !db.prepare('SELECT id FROM incidents WHERE id=?').get(args[2])) {
          rolledBackRefs.incident_id=invalidReference(args[2]); args[2]=null;
        }
        if (Object.keys(rolledBackRefs).length) {
          const combined=JSON.stringify({input:JSON.parse(args[4]),rolled_back_references:rolledBackRefs});
          args[4]=Buffer.byteLength(combined,'utf8') <= LOG_LIMIT ? combined : JSON.stringify({redacted:true,truncated:true,original_length:Buffer.byteLength(combined,'utf8'),rolled_back_references:rolledBackRefs});
        }
        insert();
        onTransactionRollback(db,afterRollback);
      } catch { diagnostic(invocationId,name,'ROLLBACK_LOG_FAILED'); }
    }
    try {
      insert();
      onTransactionRollback(db,afterRollback);
    } catch {
      throw toolError('TOOL_LOG_FAILED');
    }
  }

  try {
    if (!outer || !toolDef) throw toolError('INVALID_TOOL');
    if (!inputInspection.valid || inputInspection.bytes > LOG_LIMIT || !validateSchema(contract.input,input).ok || !validateSchema(SCHEMAS.tools[name],input).ok) throw toolError('INVALID_INPUT');
    if (contextLookupFailed || Object.keys(invalidRefs).length || (actorRole !== null && !['partner','ops','technician','driver','agent','system'].includes(actorRole))) throw toolError('INVALID_CONTEXT');
    if (incident && ((input.incident_id !== undefined && input.incident_id !== incident.id) ||
        (input.station_id !== undefined && input.station_id !== incident.station_id) ||
        (input.origin_station_id !== undefined && input.origin_station_id !== incident.station_id))) throw toolError('INVALID_CONTEXT');
    if (toolDef.sideEffect === 'WRITE_SIMULATED' && !incident) throw toolError('INVALID_CONTEXT');
    if (toolDef.sideEffect === 'WRITE_SIMULATED' && containsCredentialText(input)) throw toolError('CREDENTIAL_TEXT');
    const outerActive=isTransactionActive(db);
    return withTransaction(db, () => {
      const stationId = incident?.station_id || input.station_id || input.origin_station_id;
      if (stationId) {
        const station = db.prepare('SELECT is_simulated FROM stations WHERE id=?').get(stationId);
        if (station && station.is_simulated!==1) throw toolError('NOT_SIMULATED');
      }
      if (toolDef.sideEffect==='WRITE_SIMULATED' && (!verifyAuditChain(db).valid || (outerActive ? !hasTrustedTransactionAudit(db) : !verifyAuditHistory(db).valid))) throw toolError('AUDIT_INVALID');
      const output = toolDef.handler(db,input,{incidentId,agentRunId,actorRole,requestId});
      const result = {ok:true,tool_name:name,output,validation_ok:true};
      if (!inspectJson(result).valid || !validateSchema(contract.success,result).ok) throw toolError('INVALID_OUTPUT');
      persistResult(result);
      return result;
    });
  } catch (err) {
    try {
      const prior = db.prepare('SELECT validation_ok,error_message FROM tool_invocations WHERE id=?').get(invocationId);
      if (prior?.validation_ok===0 && prior.error_message===SAFE_ERRORS.TRANSACTION_ROLLED_BACK) return failure(SAFE_ERRORS.TRANSACTION_ROLLED_BACK);
    } catch {}
    const result = failure(safeError(err));
    if (contract && !validateSchema(contract.failure,result).ok) throw new Error('Invalid internal failure envelope');
    try {
      persistResult(result);
    } catch {
      diagnostic(invocationId,name,'LOG_UNAVAILABLE');
      return failure(SAFE_ERRORS.TOOL_LOG_FAILED);
    }
    if (name === 'run_health_verification_check' && ['FORCE_PASS','FORCE_FAIL','FORCE_STALE'].includes(input?.mode) && !isDemoMode()) {
      const eventId = `evt_reject_${invocationId.slice(3)}`;
      const appendRejection = () => {
        if (db.prepare('SELECT event_id FROM audit_events WHERE event_id=?').get(eventId)) return;
        const current = incident ? db.prepare('SELECT state FROM incidents WHERE id=?').get(incident.id) : null;
        appendAuditEvent(db, {
          eventId,
          incidentId: current ? incident.id : null,
          eventType: 'VERIFICATION_MODE_REJECTED',
          fromState: current?.state ?? null,
          toState: current?.state ?? null,
          actorRole: ['partner','ops','technician','driver','agent','system'].includes(actorRole) ? actorRole : 'agent',
          actorName: 'Verification Stream',
          payload: { mode: input?.mode || null, incident_id: typeof input?.incident_id === 'string' ? input.incident_id.slice(0, 60) : null, request_id: requestId, tool_invocation_id: invocationId, reason: 'FORCE_MODE_REQUIRES_DEMO' },
        });
        if (isTransactionActive(db)) onTransactionRollback(db, appendRejection);
      };
      try {
        appendRejection();
      } catch { diagnostic(invocationId,name,'REJECTION_AUDIT_FAILED'); return failure(SAFE_ERRORS.TOOL_LOG_FAILED); }
    }
    return result;
  }
}
