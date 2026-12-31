import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';

const usage = 'Usage: node scripts/simulate.js [--json | --help]';
const args = process.argv.slice(2);
const jsonOnly = args.length === 1 && args[0] === '--json';
const validArguments = args.length === 0 || jsonOnly || (args.length === 1 && args[0] === '--help');

async function apiJson(baseUrl, method, route, body = undefined) {
  const opts = { method, headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10000) };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.headers['Idempotency-Key'] = randomUUID();
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${route}`, opts);
  const json = await res.json();
  return { status: res.status, json };
}

function accepted(response, status, label) {
  assert.equal(response.status, status, label);
  assert.equal(response.json.ok, true, label);
  return response.json.data;
}

function denied(response, status, code, label) {
  assert.equal(response.status, status, label);
  assert.equal(response.json.ok, false, label);
  assert.equal(response.json.error.code, code, label);
  return response.json.error.details;
}

const closurePredicates = ['verification_present', 'verification_passed', 'verification_fresh', 'verification_newer_than_repair', 'no_safety_lock', 'state_ready_to_close', 'human_confirmation_approved'];
function verifyClosurePredicates(gate) {
  assert.equal(gate.allowed, true);
  assert.deepEqual(Object.keys(gate.checks).sort(), [...closurePredicates].sort());
  for (const key of closurePredicates) assert.equal(gate.checks[key], true, `Closure predicate failed: ${key}`);
  return gate.checks;
}

async function runSimulation() {
  process.env.STATIONPULSE_LLM_PROVIDER = 'none';
  process.env.STATIONPULSE_DEMO_MODE = 'true';
  process.env.OPENAI_API_KEY = '';
  process.env.GEMINI_API_KEY = '';
  delete process.env.STATIONPULSE_LLM_TIMEOUT_MS;
  const { initDatabase, verifyAuditChain, verifyAuditHistory } = await import('../src/db/database.js');
  const { seedDatabase } = await import('../src/db/seed.js');
  const { createApp } = await import('../src/server/app.js');
  const { createLocalHttpServer } = await import('../src/server/perimeter.js');
  const { canTransition } = await import('../src/shared/state-machine.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stationpulse-sim-'));
  let db, server, app;
  const startedAt = Date.now();
  const summary = { mode: 'simulation', provider: 'none', isolated_db: 'temporary-cleaned', scenarios: {}, audit_chain: null, duration_ms: 0, ok: false };

  try {
    const dbPath = path.join(tmpDir, 'simulate.db');
    db = initDatabase(dbPath);
    seedDatabase(db);
    app = createApp({ db, dbPath, logger: () => {} });
    server = createLocalHttpServer(app);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const get = route => apiJson(baseUrl, 'GET', route);
    const post = (route, payload) => apiJson(baseUrl, 'POST', route, payload);
    const detail = async code => accepted(await get(`/api/incidents/${code}`), 200, `${code} detail failed`);
    const bay = async (station, code) => {
      const data = accepted(await get(`/api/stations/${station}`), 200, 'Station detail failed');
      const result = data.bays.find(b => b.bay_code === code);
      assert.ok(result, 'Expected simulated bay is missing');
      return result.status;
    };
    const partner = { actor_role: 'partner', actor_name: 'Rajesh Kumar' };
    const ops = { actor_role: 'ops', actor_name: 'Priya Nair' };
    const tech = { actor_role: 'technician', actor_name: 'Arjun Mehta' };
    const check = (code, id, actor, note) => post(`/api/incidents/${code}/checks`, { ...actor, check_id: id, outcome: 'PASS', note });
    const verify = (code, actor, mode) => post(`/api/incidents/${code}/verify`, { ...actor, mode, note: `Synthetic ${mode} fixture request` });
    const close = (code, actor) => post(`/api/incidents/${code}/close`, { ...actor, note: 'Synthetic demo closure' });
    const review = (code, id, actor, attestation = true) => post(`/api/incidents/${code}/confirm`, { verification_check_id: id, confirmed_by: actor.actor_name, role: actor.actor_role, decision: 'APPROVE', attestation });
    const healthy = async (station_id, bay_id) => accepted(await post('/api/simulate/telemetry', { station_id, bay_id, preset: 'HEALTHY', age_minutes: 0 }), 201, 'Healthy synthetic telemetry injection failed');

    const initialReady = accepted(await get('/api/ready'), 200, 'Simulation readiness failed');
    assert.equal(initialReady.status, 'ready');
    const health = accepted(await get('/api/health'), 200, 'Simulation health failed');
    assert.equal(health.engine, 'deterministic-fallback');

    const initial1 = await detail('INC-1001');
    assert.equal(initial1.incident.state, 'GUIDED_CHECKS');
    assert.equal(initial1.guided_check_gate.allowed, true);
    assert.notEqual(await bay('STN-NCR-01', 'B2'), 'AVAILABLE');
    accepted(await post('/api/incidents/INC-1001/info', { ...partner, answers: { led_color: 'amber blink', other_bays_working: 'yes', burnt_odor_or_smoke: 'no', physical_damage: 'none' } }), 200, 'Guided information failed');
    accepted(await check('INC-1001', 'CHK_LED_STATUS', partner, 'Synthetic LED fixture passed'), 200, 'First guided outcome failed');
    accepted(await check('INC-1001', 'CHK_RESEAT_CONNECTOR_OFF', partner, 'Synthetic catalog fixture passed'), 200, 'Second guided outcome failed');
    assert.equal((await detail('INC-1001')).incident.state, 'VERIFYING');
    await healthy('STN-NCR-01', 'B2');
    const ver1 = accepted(await verify('INC-1001', partner, 'AUTO'), 200, 'Guided AUTO verification failed');
    assert.equal(ver1.incident.state, 'VERIFIED');
    assert.equal(ver1.verification_check.result, 'PASS');
    assert.equal(ver1.verification_check.is_simulated, true);
    assert.equal(ver1.gate.allowed, true);
    assert.equal(ver1.gate.is_fresh, true);
    assert.deepEqual(ver1.verification_check.bay_ids, ['B2']);
    const preReview1 = denied(await close('INC-1001', ops), 409, 'CLOSURE_GATE_BLOCKED', 'Closure before human review must fail');
    assert.equal(preReview1.gate.checks.human_confirmation_approved, false);
    assert.notEqual(await bay('STN-NCR-01', 'B2'), 'AVAILABLE');
    const agent = { actor_role: 'agent', actor_name: 'Synthetic agent' };
    denied(await review('INC-1001', ver1.verification_check.id, agent), 400, 'VALIDATION_ERROR', 'Agent review must fail');
    denied(await review('INC-1001', ver1.verification_check.id, partner, false), 400, 'ATTESTATION_REQUIRED', 'Review without attestation must fail');
    const confirm1 = accepted(await review('INC-1001', ver1.verification_check.id, partner), 200, 'Explicit partner review failed');
    assert.equal(confirm1.confirmation.verification_check_id, ver1.verification_check.id);
    assert.equal(confirm1.confirmation.attestation, true);
    verifyClosurePredicates(confirm1.closure_gate);
    const close1 = accepted(await close('INC-1001', ops), 200, 'Guided closure failed');
    assert.equal(close1.incident.state, 'CLOSED');
    const guidedClosurePredicates = verifyClosurePredicates(close1.closure_gate);
    const bayB2 = await bay('STN-NCR-01', 'B2');
    assert.equal(bayB2, 'AVAILABLE');
    summary.scenarios.guided_resolution = { incident: 'INC-1001', final_state: close1.incident.state, bay_b2_status: bayB2, sim_time_to_restore_min: close1.incident.sim_time_to_restore_min, verification_mode: 'AUTO', verification_fresh: ver1.gate.is_fresh, verification_simulated: ver1.verification_check.is_simulated, premature_close_blocked: true, agent_confirm_rejected: true, missing_attestation_rejected: true, exact_human_confirmation: true, closure_predicates: guidedClosurePredicates };

    const hazCreate = accepted(await post('/api/incidents', { station_id: 'STN-NCR-04', affected_bay_ids: ['B2'], category: 'THERMAL_ALERT', title: 'Synthetic burnt odor and smoke report at Bay B2', description: 'Synthetic fault report with simulated smoke and burnt odor.', reporter_role: 'partner', reporter_name: 'Neha Verma', symptoms: ['burnt_odor', 'smoke'] }), 201, 'Hazardous incident creation failed');
    const hazCode = hazCreate.incident.code;
    assert.equal(hazCreate.incident.state, 'ESCALATED');
    assert.equal(hazCreate.incident.safety_locked, true);
    const hazBefore = await detail(hazCode);
    const draft = hazBefore.handoffs.find(row => row.id === hazBefore.incident.active_handoff_id);
    assert.ok(draft, 'Expected DRAFT handoff on safety escalation');
    assert.equal(draft.status, 'DRAFT');
    assert.equal(draft.priority, 'P1_SAFETY');
    assert.equal(draft.assigned_tech_name, null);
    assert.equal(hazBefore.guided_check_gate.allowed, false);
    assert.equal(await bay('STN-NCR-04', 'B2'), 'LOCKED_SAFETY');
    denied(await check(hazCode, 'CHK_LED_STATUS', partner, 'Synthetic forbidden guided outcome'), 409, 'SAFETY_LOCKED', 'Locked guided check must fail');
    denied(await post(`/api/incidents/${hazCode}/assign-tech`, { assigned_by: agent.actor_name, assigned_by_role: 'agent', technician_name: tech.actor_name }), 400, 'VALIDATION_ERROR', 'Automatic assignment must fail');
    const assigned = accepted(await post(`/api/incidents/${hazCode}/assign-tech`, { assigned_by: ops.actor_name, assigned_by_role: 'ops', technician_name: tech.actor_name, eta_minutes: 20, notes: 'Synthetic human assignment' }), 200, 'Human Ops assignment failed');
    assert.equal(assigned.incident.state, 'TECH_ASSIGNED');
    assert.equal(assigned.incident.safety_locked, true);
    assert.equal(assigned.handoff.assigned_tech_name, tech.actor_name);
    assert.equal(assigned.handoff.status, 'ASSIGNED');
    assert.equal(await bay('STN-NCR-04', 'B2'), 'LOCKED_SAFETY');
    assert.deepEqual((await detail(hazCode)).check_executions, hazBefore.check_executions);
    summary.scenarios.safety_escalation = { incident: hazCode, safety_locked: assigned.incident.safety_locked, initial_handoff_status: draft.status, priority: draft.priority, auto_dispatched: false, agent_assignment_rejected: true, locked_check_rejected: true, assigned_state: assigned.incident.state, assigned_technician: assigned.handoff.assigned_tech_name, bay_status: 'LOCKED_SAFETY' };

    const initial3 = await detail('INC-1003');
    assert.equal(initial3.incident.state, 'IN_REPAIR');
    assert.equal(initial3.verification_checks[0].result, 'FAIL');
    const failedGate = denied(await close('INC-1003', ops), 409, 'CLOSURE_GATE_BLOCKED', 'Failed verification must block closure');
    assert.equal(failedGate.gate.checks.verification_passed, false);
    const stale3 = accepted(await verify('INC-1003', tech, 'FORCE_STALE'), 200, 'Stale verification fixture failed');
    assert.equal(stale3.gate.allowed, false);
    assert.equal(stale3.gate.is_fresh, false);
    assert.notEqual(stale3.incident.state, 'VERIFIED');
    const staleGate = denied(await close('INC-1003', ops), 409, 'CLOSURE_GATE_BLOCKED', 'Stale verification must block closure');
    assert.equal(staleGate.gate.checks.verification_fresh, false);
    assert.notEqual(await bay('STN-NCR-03', 'B1'), 'AVAILABLE');
    const repair3 = accepted(await post('/api/incidents/INC-1003/repair-evidence', { ...tech, summary: 'Synthetic qualifying repair completed', parts_replaced: ['Simulated regulator fixture'], ready_for_verification: true }), 200, 'Repair evidence failed');
    assert.equal(repair3.incident.state, 'VERIFYING');
    assert.equal(repair3.evidence.actor_name, tech.actor_name);
    assert.equal(repair3.evidence.payload.ready_for_verification, true);
    for (let attempt = 0; attempt < 20 && Date.now() <= Date.parse(repair3.evidence.created_at); attempt++) await pause(1);
    assert.ok(Date.now() > Date.parse(repair3.evidence.created_at), 'Synthetic repair chronology did not advance');
    await healthy('STN-NCR-03', 'B1');
    const pass3 = accepted(await verify('INC-1003', tech, 'AUTO'), 200, 'Fresh AUTO recovery verification failed');
    assert.equal(pass3.incident.state, 'VERIFIED');
    assert.equal(pass3.verification_check.result, 'PASS');
    assert.equal(pass3.verification_check.is_simulated, true);
    assert.equal(pass3.gate.allowed, true);
    assert.equal(pass3.gate.is_fresh, true);
    assert.ok(Date.parse(pass3.verification_check.observed_at) > Date.parse(repair3.evidence.created_at));
    denied(await review('INC-1003', stale3.verification_check.id, tech), 409, 'STALE_CONFIRMATION', 'Review must be bound to current check');
    const preReview3 = denied(await close('INC-1003', ops), 409, 'CLOSURE_GATE_BLOCKED', 'Recovery prior to human review must fail');
    assert.equal(preReview3.gate.checks.human_confirmation_approved, false);
    const confirm3 = accepted(await review('INC-1003', pass3.verification_check.id, tech), 200, 'Exact technician review failed');
    verifyClosurePredicates(confirm3.closure_gate);
    const close3 = accepted(await close('INC-1003', ops), 200, 'Recovery closure failed');
    assert.equal(close3.incident.state, 'CLOSED');
    const repairClosurePredicates = verifyClosurePredicates(close3.closure_gate);
    const bay3 = await bay('STN-NCR-03', 'B1');
    assert.equal(bay3, 'AVAILABLE');
    summary.scenarios.verification_recovery = { incident: 'INC-1003', failed_check_blocked_close: true, stale_check_blocked_close: true, stale_review_rejected: true, qualifying_repair_recorded: true, verification_mode: 'AUTO', verification_fresh: pass3.gate.is_fresh, fresh_after_repair: true, human_confirmation_required: true, final_state: close3.incident.state, bay_b1_status: bay3, sim_time_to_restore_min: close3.incident.sim_time_to_restore_min, closure_predicates: repairClosurePredicates };

    const incCountBefore = db.prepare('SELECT COUNT(*) AS count FROM incidents').get().count;
    const initial2 = await detail('INC-1002');
    const duplicate = accepted(await post('/api/incidents', { station_id: 'STN-NCR-02', affected_bay_ids: ['B1'], category: 'THERMAL_ALERT', title: 'Synthetic duplicate thermal report at Indirapuram B1', description: 'Synthetic report confirms bay remains unavailable.', reporter_role: 'driver', reporter_name: 'Deepak Joshi', symptoms: ['overheat'] }), 200, 'Duplicate report failed');
    const incCountAfter = db.prepare('SELECT COUNT(*) AS count FROM incidents').get().count;
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.incident.code, 'INC-1002');
    assert.equal(duplicate.incident.state, initial2.incident.state);
    assert.equal(duplicate.incident.safety_locked, initial2.incident.safety_locked);
    assert.equal(duplicate.incident.duplicate_count, initial2.incident.duplicate_count + 1);
    assert.equal(incCountAfter, incCountBefore);
    summary.scenarios.duplicate_dedup = { matched_incident: duplicate.incident.code, duplicate_flag: duplicate.duplicate, duplicate_count: duplicate.incident.duplicate_count, incident_count_unchanged: incCountAfter === incCountBefore, state_unchanged: true, safety_lock_preserved: true };

    const audit = accepted(await get('/api/audit/verify'), 200, 'Audit API failed');
    assert.equal(audit.valid, true);
    assert.equal(audit.hash_valid, true);
    assert.equal(audit.semantic_history.valid, true);
    assert.equal(audit.semantic_history.total_incidents, incCountAfter);
    const hash = verifyAuditChain(db),semantic = verifyAuditHistory(db);
    assert.equal(hash.valid, true);
    assert.equal(hash.head_hash, audit.head_hash);
    assert.equal(hash.total_events, audit.total_events);
    assert.equal(semantic.valid, true);
    assert.equal(semantic.total_incidents, incCountAfter);
    const histories = new Map();
    for (const row of db.prepare('SELECT incident_id,event_type,from_state,to_state FROM audit_events ORDER BY seq').iterate()) {
      if (row.incident_id === null) { assert.equal(row.from_state, null);assert.equal(row.to_state, null);continue; }
      const previous = histories.get(row.incident_id);
      if (previous === undefined) { assert.equal(row.event_type, 'INCIDENT_CREATED');assert.equal(row.from_state, null);assert.equal(row.to_state, 'REPORTED'); }
      else { assert.equal(row.from_state, previous);assert.ok(row.to_state === previous || canTransition(previous,row.to_state));assert.notEqual(row.event_type,'INCIDENT_CREATED'); }
      histories.set(row.incident_id, row.to_state);
    }
    const incidentStates = [];
    for (const incident of db.prepare('SELECT id,code,state FROM incidents ORDER BY code').iterate()) {
      assert.equal(histories.get(incident.id), incident.state);
      incidentStates.push({ code: incident.code, state: incident.state });
    }
    assert.equal(histories.size, incCountAfter);
    summary.audit_chain = { ...audit, replayed_states: incidentStates };
    summary.duration_ms = Math.max(0, Date.now() - startedAt);
    summary.ok = true;
    return summary;
  } finally {
    try {
      if (server?.listening) await new Promise(resolve => { server.close(resolve);server.closeAllConnections(); });
    } finally {
      try { if (db && !app?.closeOwnedDatabase()) db.close(); }
      finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
    }
  }
}

if (!validArguments) {
  console.error(usage);
  process.exitCode = 2;
} else if (args[0] === '--help') {
  console.log(usage);
} else {
  try {
    const summary = await runSimulation();
    if (!jsonOnly) {
      console.log('=== StationPulse End-to-End Simulation Summary ===');
      console.log(`Mode: ${summary.mode} (offline deterministic fallback)`);
      console.log(`Guided resolution: ${summary.scenarios.guided_resolution.final_state}`);
      console.log(`Safety escalation: ${summary.scenarios.safety_escalation.assigned_state} (lock retained)`);
      console.log(`Verification recovery: ${summary.scenarios.verification_recovery.final_state}`);
      console.log(`Duplicate deduplication: ${summary.scenarios.duplicate_dedup.matched_incident}`);
      console.log(`Audit hash and semantic history: VALID (${summary.audit_chain.total_events} events)`);
    }
    console.log(JSON.stringify(summary, null, 2));
  } catch (error) {
    if (jsonOnly) console.log(JSON.stringify({ mode: 'simulation', ok: false, error: 'Simulation verification failed.' }));
    console.error('Simulation FAILED:', error instanceof assert.AssertionError ? error.message.split('\n')[0] : 'Local simulation could not complete.');
    process.exitCode = 1;
  }
}
