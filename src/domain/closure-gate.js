import { CONFIG, isDemoMode } from '../config.js';
import { HUMAN_ROLES } from '../shared/schemas.js';
import { APPROVED_CHECK_MAP } from '../shared/catalog.js';
import { detectHazards, evaluateScopedSafety } from './safety-gate.js';
import { isKeyed, validVerificationMac } from '../db/provenance.js';

const SKEW_MS = 60000;
const flag = (value) => value === true || value === 1;
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const timestamp = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value ? Date.parse(value) : NaN;
const decode = (value) => { try { return JSON.parse(value); } catch { return null; } };

export function sameBayScope(expected, actual) {
  const a = typeof expected === 'string' ? decode(expected) : expected;
  const b = typeof actual === 'string' ? decode(actual) : actual;
  return Array.isArray(a) && Array.isArray(b) && a.length > 0 && a.length === b.length &&
    a.every(x => typeof x === 'string' && x.length > 0) && b.every(x => typeof x === 'string' && x.length > 0) &&
    new Set(a).size === a.length && new Set(b).size === b.length && a.every(x => b.includes(x));
}

function technicalReasons(check) {
  if (!check || typeof check !== 'object') return ['No verification check record provided.'];
  const reasons = [];
  for (const field of ['health_ok','charge_cycle_ok','soh_ok']) if (!flag(check[field])) reasons.push(`${field} is not OK.`);
  if (check.result !== 'PASS') reasons.push('Verification result is not PASS.');
  if (!finite(check.voltage_v) || check.voltage_v < CONFIG.MIN_PASSING_CHARGE_VOLTAGE_V) reasons.push('Invalid or below-threshold charge voltage.');
  if (!finite(check.current_a) || check.current_a < CONFIG.MIN_PASSING_CHARGE_CURRENT_A) reasons.push('Invalid or below-threshold charge current.');
  if (!finite(check.temp_c) || check.temp_c > CONFIG.MAX_SAFE_TEMP_C) reasons.push('Invalid or above-threshold temperature.');
  return reasons;
}

export function evaluateVerificationCheckRecord(check, {nowMs = Date.now(), maxAgeMs = CONFIG.MAX_VERIFICATION_CHECK_AGE_MS, minObservedAfterIso = null} = {}) {
  const reasons = technicalReasons(check);
  const observed = timestamp(check?.observed_at);
  const age = nowMs - observed;
  const fresh = finite(nowMs) && finite(maxAgeMs) && maxAgeMs > 0 && finite(observed) && age >= -SKEW_MS && age <= maxAgeMs;
  if (!fresh) reasons.push('Verification timestamp is invalid, stale or too far in the future.');
  if (minObservedAfterIso !== null && (!finite(timestamp(minObservedAfterIso)) || !(observed > timestamp(minObservedAfterIso)))) reasons.push('Verification must be strictly newer than valid repair evidence.');
  return {passed: reasons.length === 0, fresh, reasons, age_minutes: finite(age) ? Math.round(age / 6000) / 10 : Infinity};
}

function repairStatus(db, incident, check) {
  const latest = db.prepare("SELECT * FROM evidence WHERE incident_id=? AND type='REPAIR_LOG' ORDER BY rowid DESC LIMIT 1").get(incident.id);
  const lock = db.prepare("SELECT * FROM evidence WHERE incident_id=? AND type='SAFETY_LOCK' ORDER BY rowid DESC LIMIT 1").get(incident.id);
  const assigned = incident.active_handoff_id ? db.prepare('SELECT assigned_tech_name,incident_id,assigned_at FROM handoffs WHERE id=?').get(incident.active_handoff_id) : null;
  const checkTime = timestamp(check?.observed_at);
  const payload = latest ? decode(latest.payload_json) : null;
  const completed = Boolean(latest && payload?.ready_for_verification === true && payload?.phase !== 'STARTED' && sameBayScope(incident.affected_bay_ids_json,payload.affected_bay_ids) && HUMAN_ROLES.includes(latest.actor_role) && finite(timestamp(latest.created_at)));
  const latestChecks=new Map();
  for (const row of db.prepare("SELECT check_id,outcome FROM check_executions WHERE incident_id=? ORDER BY rowid DESC").iterate(incident.id)) if (!latestChecks.has(row.check_id) && Object.hasOwn(APPROVED_CHECK_MAP,row.check_id) && APPROVED_CHECK_MAP[row.check_id].categories.includes(incident.category)) latestChecks.set(row.check_id,row.outcome);
  const applicable=[...latestChecks];
  const guided = !latest && !lock && !flag(incident.safety_locked) && !assigned && !incident.active_handoff_id && applicable.length>0 && applicable.every(([,outcome])=>outcome==='PASS');
  let allRepairRowsPrior = true;
  if(completed) for(const r of db.prepare("SELECT created_at FROM evidence WHERE incident_id=? AND type='REPAIR_LOG'").iterate(incident.id)) {
    if(!finite(timestamp(r.created_at)) || checkTime<=timestamp(r.created_at)) {allRepairRowsPrior=false;break;}
  }
  const ordered = finite(checkTime) && (guided || (completed && checkTime > timestamp(latest.created_at) && allRepairRowsPrior));
  const technician = completed && latest.actor_role === 'technician' && assigned?.incident_id === incident.id && Boolean(assigned.assigned_tech_name) && assigned.assigned_tech_name === latest.actor_name && finite(timestamp(assigned.assigned_at)) && timestamp(latest.created_at) >= timestamp(assigned.assigned_at);
  const lockReleasedByEvidence = !flag(incident.safety_locked) && !lock || Boolean(lock && technician && finite(timestamp(lock.created_at)) && timestamp(latest.created_at) > timestamp(lock.created_at) && ordered);
  return {ordered:Boolean(ordered), lockReleasedByEvidence:Boolean(lockReleasedByEvidence)};
}

function newerScopedUnsafeTelemetry(db,incident,check,nowMs,scanHistory) {
  if(!check)return false;
  const checkTime=timestamp(check.observed_at),bays=decode(incident.affected_bay_ids_json);
  if(!finite(checkTime)||!Array.isArray(bays))return false;
  const inScope=bay=>bay===null||bays.includes(bay);
  const unsafe=sample=>sample.is_simulated!==1||!finite(timestamp(sample.observed_at))||detectHazards({telemetry:sample}).hasHazard;
  if(evaluateScopedSafety(db,incident,{nowMs}).samples.some(sample=>sample&&(!finite(timestamp(sample.observed_at))||(timestamp(sample.observed_at)>checkTime&&unsafe(sample)))))return true;
  if(!scanHistory)return false;
  for(const sample of db.prepare('SELECT * FROM telemetry_snapshots WHERE station_id=? AND observed_at>?').iterate(incident.station_id,check.observed_at)) {
    if(inScope(sample.bay_code)&&unsafe(sample))return true;
  }
  let anchor=null;
  for(const event of db.prepare("SELECT seq,payload_json FROM audit_events WHERE incident_id=? AND event_type IN ('VERIFICATION_REQUEST_RECORDED','VERIFICATION_PASSED','VERIFICATION_FAILED') ORDER BY seq DESC").iterate(incident.id)){
    if(decode(event.payload_json)?.verification_check_id===check.id){anchor=event.seq;break;}
  }
  const events=anchor===null
    ?db.prepare("SELECT payload_json FROM audit_events WHERE event_type='SIM_TELEMETRY_INJECTED' AND created_at>=?").iterate(check.observed_at)
    :db.prepare("SELECT payload_json FROM audit_events WHERE seq>? AND event_type='SIM_TELEMETRY_INJECTED'").iterate(anchor);
  for(const event of events){
    const observation=decode(event.payload_json);
    if(observation?.station_id===incident.station_id&&inScope(observation.bay_code)&&(observation.fresh!==true||observation.preset!=='HEALTHY'||!finite(timestamp(observation.observed_at))))return true;
  }
  return false;
}

function evidenceStatus(db,incident,{nowMs=Date.now(),maxAgeMs=CONFIG.MAX_VERIFICATION_CHECK_AGE_MS}={}) {
  const latest=db.prepare('SELECT * FROM verification_checks WHERE incident_id=? ORDER BY rowid DESC LIMIT 1').get(incident.id)||null;
  let stale=0;
  for(const attempt of db.prepare('SELECT observed_at FROM verification_checks WHERE incident_id=?').iterate(incident.id)) {
    const observed=timestamp(attempt.observed_at),age=nowMs-observed;
    if(!(finite(nowMs)&&finite(maxAgeMs)&&maxAgeMs>0&&finite(observed)&&age>=-SKEW_MS&&age<=maxAgeMs)) stale++;
  }
  const tech=technicalReasons(latest);
  const scope=Boolean(latest && latest.incident_id===incident.id && latest.station_id===incident.station_id && sameBayScope(incident.affected_bay_ids_json, latest.bay_ids_json) && latest.is_simulated===1);
  if (!scope) tech.push('Verification evidence does not match the complete simulated incident scope.');
  if (latest && latest.verification_mode && latest.verification_mode !== 'AUTO' && !isDemoMode()) tech.push('Forced verification evidence is not valid outside explicit offline demo mode.');
  if (latest) {
    const provenance = db.prepare(`SELECT payload_json FROM audit_events WHERE incident_id=? AND event_type IN ('VERIFICATION_REQUEST_RECORDED','VERIFICATION_PASSED')`).all(incident.id)
      .some(row => { const payload = decode(row.payload_json); return payload?.verification_check_id === latest.id && payload?.mode === (latest.verification_mode || 'AUTO'); });
    if (!provenance) tech.push('Verification evidence has no matching audited verification request.');
    if (isKeyed(db) && !validVerificationMac(db, latest)) tech.push('Verification evidence has no valid keyed provenance.');
  }
  const record=evaluateVerificationCheckRecord(latest,{nowMs,maxAgeMs});
  const expires=timestamp(latest?.expires_at);
  const fresh=record.fresh && finite(expires) && expires>=nowMs && expires>timestamp(latest?.observed_at);
  const repair=repairStatus(db,incident,latest);
  const newerHazard=tech.length===0&&newerScopedUnsafeTelemetry(db,incident,latest,nowMs,fresh&&repair.ordered&&repair.lockReleasedByEvidence&&incident.state!=='CLOSED');
  if(newerHazard) tech.push('Newer unsafe or invalid telemetry invalidates passing verification.');
  const reasons=[...tech];
  if (!fresh) reasons.push('Verification is missing, stale, expired or invalid.');
  if (!repair.ordered) reasons.push('Verification requires qualifying completed repair or a safe guided resolution, and correct evidence ordering.');
  if (!repair.lockReleasedByEvidence) reasons.push('Safety lock requires later assigned technician completed repair and verification in the same incident scope.');
  const passed=tech.length===0;
  return {latest,passed,fresh,ordered:repair.ordered,lockClear:repair.lockReleasedByEvidence && (flag(incident.safety_locked) ? passed && fresh : true),reasons,stale};
}

export function evaluateVerificationGate(db,incident,options={}) {
  const e=evidenceStatus(db,incident,options);
  return {allowed:Boolean(e.latest && e.passed && e.fresh && e.ordered && e.lockClear),reasons:e.reasons,latest_check:e.latest,is_fresh:e.fresh,stale_checks_ignored:e.stale};
}

export function evaluateClosureGate(db,incident,options={}) {
  const e=evidenceStatus(db,incident,options);
  const confirmation=db.prepare('SELECT * FROM human_confirmations WHERE incident_id=? ORDER BY rowid DESC LIMIT 1').get(incident.id)||null;
  const confTime=timestamp(confirmation?.confirmed_at),checkTime=timestamp(e.latest?.observed_at);
  const confirmed=Boolean(confirmation && e.latest && confirmation.verification_check_id===e.latest.id && HUMAN_ROLES.includes(confirmation.role) && confirmation.decision==='APPROVE' && flag(confirmation.attestation) && finite(confTime) && finite(checkTime) && confTime>=checkTime && confTime<=(options.nowMs??Date.now())+SKEW_MS);
  const checks={verification_present:Boolean(e.latest),verification_passed:e.passed,verification_fresh:e.fresh,verification_newer_than_repair:e.ordered,no_safety_lock:e.lockClear,state_ready_to_close:incident.state==='VERIFIED',human_confirmation_approved:confirmed};
  const reasons=[...e.reasons];
  if (!checks.state_ready_to_close) reasons.push('Incident must be VERIFIED before closure.');
  if (!confirmed) reasons.push('Human approval with attestation must reference the exact latest verification.');
  return {allowed:Object.values(checks).every(Boolean),reasons,checks,latest_check:e.latest,latest_confirmation:confirmation};
}
