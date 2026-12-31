import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { CONFIG } from '../src/config.js';
import { initDatabase, verifyAuditChain, verifyAuditHistory } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { invokeTool } from '../src/agent/tools.js';
import { executeCheck, runVerification, confirmClosure, closeIncident, getIncidentBundle } from '../src/services/incident-service.js';
import { evaluateClosureGate } from '../src/domain/closure-gate.js';
import { createApp } from '../src/server/app.js';

const partner = { actor_role: 'partner', actor_name: 'Synthetic partner' };
const MODES = ['FORCE_PASS', 'FORCE_FAIL', 'FORCE_STALE'];

function setup(t, { demo = false, mode = 'simulation', provider = 'none' } = {}) {
  const old = { DEMO_MODE: CONFIG.DEMO_MODE, MODE: CONFIG.MODE, LLM_PROVIDER: CONFIG.LLM_PROVIDER };
  Object.assign(CONFIG, { DEMO_MODE: demo, MODE: mode, LLM_PROVIDER: provider });
  const db = initDatabase(':memory:');
  seedDatabase(db);
  t.after(() => { Object.assign(CONFIG, old); db.close(); });
  return db;
}
function guided(db) {
  executeCheck(db, 'inc_seed_1001', { ...partner, check_id: 'CHK_LED_STATUS', outcome: 'PASS' });
  executeCheck(db, 'inc_seed_1001', { ...partner, check_id: 'CHK_RESEAT_CONNECTOR_OFF', outcome: 'PASS' });
}
const count = (db, sql, ...args) => db.prepare(sql).get(...args).n;
const rejections = db => db.prepare("SELECT * FROM audit_events WHERE incident_id='inc_seed_1001' AND event_type='VERIFICATION_MODE_REJECTED' ORDER BY seq").all();

test('non-demo service rejects every forced mode for every spoofed role with audit and request id', t => {
  const db = setup(t);
  guided(db);
  const before = count(db, 'SELECT count(*) n FROM verification_checks');
  const stateBefore = db.prepare("SELECT state FROM incidents WHERE id='inc_seed_1001'").get().state;
  let n = 0;
  for (const role of ['partner', 'ops', 'technician']) {
    for (const mode of MODES) {
      const requestId = `req-spoof-${++n}`;
      assert.throws(
        () => runVerification(db, 'inc_seed_1001', { actor_role: role, actor_name: 'Spoofed', mode }, { requestId }),
        err => err.code === 'VERIFICATION_MODE_REQUIRES_DEMO' && err.statusCode === 403,
      );
      const event = rejections(db).at(-1);
      const payload = JSON.parse(event.payload_json);
      assert.equal(payload.mode, mode);
      assert.equal(payload.request_id, requestId);
      const tool = db.prepare('SELECT * FROM tool_invocations WHERE id=?').get(payload.tool_invocation_id);
      assert.equal(tool.request_id, requestId);
      assert.equal(tool.validation_ok, 0);
      assert.equal(tool.tool_name, 'run_health_verification_check');
    }
  }
  assert.equal(rejections(db).length, 9);
  assert.equal(count(db, 'SELECT count(*) n FROM verification_checks'), before);
  assert.equal(db.prepare("SELECT state FROM incidents WHERE id='inc_seed_1001'").get().state, stateBefore);
  assert.equal(verifyAuditChain(db).valid, true);
  assert.equal(verifyAuditHistory(db).valid, true);
});

test('non-demo direct tool call rejects forced modes and records request id', t => {
  const db = setup(t);
  guided(db);
  db.prepare("UPDATE incidents SET state='VERIFYING' WHERE id='inc_seed_1001'").run();
  for (const mode of MODES) {
    const requestId = `req-tool-${mode}`;
    const result = invokeTool(db, {
      toolName: 'run_health_verification_check',
      input: { incident_id: 'inc_seed_1001', station_id: 'STN-NCR-01', bay_ids: ['B2'], mode },
      incidentId: 'inc_seed_1001', actorRole: 'ops', requestId,
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /explicit offline demo/);
    const tool = db.prepare('SELECT * FROM tool_invocations ORDER BY rowid DESC LIMIT 1').get();
    assert.equal(tool.request_id, requestId);
    assert.equal(JSON.parse(rejections(db).at(-1).payload_json).tool_invocation_id, tool.id);
  }
  assert.equal(count(db, "SELECT count(*) n FROM verification_checks WHERE incident_id='inc_seed_1001'"), 0);
});

test('non-demo direct database insert, replace, update and delete of verification records are rejected', t => {
  const db = setup(t);
  const now = new Date().toISOString();
  const insert = (id, mode) => db.prepare(`INSERT INTO verification_checks
    (id,incident_id,station_id,bay_ids_json,health_ok,charge_cycle_ok,soh_ok,voltage_v,current_a,temp_c,result,performed_by_role,performed_by_name,is_simulated,verification_mode,observed_at,expires_at)
    VALUES (?,'inc_seed_1001','STN-NCR-01','["B2"]',1,1,1,58.2,14.4,31.2,'PASS','ops','Spoofed',1,?,?,?)`)
    .run(id, mode, now, new Date(Date.now() + 900000).toISOString());
  for (const mode of [...MODES, 'AUTO']) {
    assert.throws(() => insert(`ver_spoof_${mode}`, mode), /bounded verification tool|explicit offline demo/);
  }
  assert.throws(() => db.prepare("INSERT OR REPLACE INTO verification_checks (id,incident_id,station_id,bay_ids_json,health_ok,charge_cycle_ok,soh_ok,voltage_v,current_a,temp_c,result,performed_by_role,performed_by_name,is_simulated,verification_mode,observed_at,expires_at) VALUES ('ver_1003_fail','inc_seed_1003','STN-NCR-03','[\"B1\"]',1,1,1,58,14,31,'PASS','ops','Spoofed',1,'AUTO',?,?)")
    .run(now, new Date(Date.now() + 900000).toISOString()));
  assert.throws(() => db.prepare("UPDATE verification_checks SET result='PASS' WHERE id='ver_1003_fail'").run(), /immutable/);
  assert.throws(() => db.prepare("DELETE FROM verification_checks WHERE id='ver_1003_fail'").run(), /immutable/);
  assert.equal(db.prepare("SELECT result FROM verification_checks WHERE id='ver_1003_fail'").get().result, 'FAIL');
  assert.equal(verifyAuditChain(db).valid, true);
});

test('forced pass plus attestation cannot satisfy closure predicates outside demo with zero telemetry', t => {
  const db = setup(t);
  guided(db);
  db.prepare("DELETE FROM telemetry_snapshots WHERE station_id='STN-NCR-01'").run();
  assert.equal(count(db, "SELECT count(*) n FROM telemetry_snapshots WHERE station_id='STN-NCR-01'"), 0);
  assert.throws(
    () => runVerification(db, 'inc_seed_1001', { ...partner, mode: 'FORCE_PASS' }, { requestId: 'req-zero-telemetry' }),
    err => err.code === 'VERIFICATION_MODE_REQUIRES_DEMO',
  );
  assert.throws(() => confirmClosure(db, 'inc_seed_1001', {
    confirmed_by: partner.actor_name, role: 'partner', decision: 'APPROVE', attestation: true, verification_check_id: 'ver_fabricated',
  }));
  const gate = evaluateClosureGate(db, db.prepare("SELECT * FROM incidents WHERE id='inc_seed_1001'").get());
  assert.equal(gate.allowed, false);
  assert.equal(gate.checks.verification_present, false);
  assert.equal(gate.checks.human_confirmation_approved, false);
  assert.throws(() => closeIncident(db, 'inc_seed_1001', { actor_role: 'ops', actor_name: 'Synthetic ops' }));
  assert.notEqual(db.prepare("SELECT state FROM incidents WHERE id='inc_seed_1001'").get().state, 'CLOSED');
  assert.equal(db.prepare("SELECT status FROM bays WHERE id='STN-NCR-01:B2'").get().status, 'UNAVAILABLE');
  assert.equal(rejections(db).length, 1);
});

test('explicit offline demo allows forced modes and records provenance', t => {
  const db = setup(t, { demo: true });
  guided(db);
  const result = runVerification(db, 'inc_seed_1001', { ...partner, mode: 'FORCE_PASS' }, { requestId: 'req-demo' });
  assert.equal(result.verification_check.result, 'PASS');
  assert.equal(result.verification_check.verification_mode, 'FORCE_PASS');
  assert.equal(result.incident.state, 'VERIFIED');
  assert.equal(rejections(db).length, 0);
  assert.equal(getIncidentBundle(db, 'inc_seed_1001').demo_mode, true);
});

test('demo flag with a configured provider and organization mode both reject forced modes', t => {
  const db = setup(t, { demo: true, provider: 'ollama' });
  guided(db);
  assert.throws(() => runVerification(db, 'inc_seed_1001', { ...partner, mode: 'FORCE_PASS' }),
    err => err.code === 'VERIFICATION_MODE_REQUIRES_DEMO');
  CONFIG.LLM_PROVIDER = 'none';
  CONFIG.MODE = 'organization';
  assert.throws(() => runVerification(db, 'inc_seed_1001', { actor_role: 'ops', actor_name: 'Operator', mode: 'FORCE_FAIL' }),
    err => err.code === 'VERIFICATION_MODE_REQUIRES_DEMO');
  assert.equal(rejections(db).length, 2);
});

test('forced evidence minted in demo is not gate-valid after demo is turned off', t => {
  const db = setup(t, { demo: true });
  guided(db);
  runVerification(db, 'inc_seed_1001', { ...partner, mode: 'FORCE_PASS' });
  CONFIG.DEMO_MODE = false;
  const gate = evaluateClosureGate(db, db.prepare("SELECT * FROM incidents WHERE id='inc_seed_1001'").get());
  assert.equal(gate.allowed, false);
  assert.equal(gate.checks.verification_passed, false);
  assert.match(gate.reasons.join(' '), /not valid outside explicit offline demo/);
});

test('API role spoof outside demo returns 403 and threads the response request id', async t => {
  const db = setup(t);
  guided(db);
  const server = http.createServer(createApp({ db, logger: () => {} }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address();
  const res = await fetch(`http://127.0.0.1:${port}/api/incidents/INC-1001/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'force-spoof-1' },
    body: JSON.stringify({ actor_role: 'ops', actor_name: 'Spoofed ops', mode: 'FORCE_PASS' }),
  });
  const body = await res.json();
  assert.equal(res.status, 403);
  assert.equal(body.error.code, 'VERIFICATION_MODE_REQUIRES_DEMO');
  const requestId = res.headers.get('x-request-id');
  assert.ok(requestId);
  const tool = db.prepare('SELECT * FROM tool_invocations ORDER BY rowid DESC LIMIT 1').get();
  assert.equal(tool.request_id, requestId);
  assert.equal(JSON.parse(rejections(db).at(-1).payload_json).request_id, requestId);
  assert.equal(count(db, "SELECT count(*) n FROM verification_checks WHERE incident_id='inc_seed_1001'"), 0);
  assert.equal(verifyAuditHistory(db).valid, true);
});

test('guided demo reset cannot switch a non-demo server into demo mode', async t => {
  const db = setup(t);
  const server = http.createServer(createApp({ db, logger: () => {} }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address();
  const res = await fetch(`http://127.0.0.1:${port}/api/demo/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'guided-spoof-1' },
    body: JSON.stringify({ actor_role: 'ops', confirmation: 'CREATE_NEW_SIMULATION', offline_demo: true }),
  });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error.code, 'DEMO_REQUIRES_OFFLINE');
  assert.equal(CONFIG.DEMO_MODE, false);
  guided(db);
  assert.throws(() => runVerification(db, 'inc_seed_1001', { actor_role: 'ops', actor_name: 'Spoofed ops', mode: 'FORCE_PASS' }),
    err => err.code === 'VERIFICATION_MODE_REQUIRES_DEMO');
});

test('envelope-level forced attempts outside demo still write rejection audit events', t => {
  const db = setup(t);
  const attempts = [
    { input: { incident_id: 'inc_seed_1001', station_id: 'STN-NCR-02', bay_ids: ['B2'], mode: 'FORCE_PASS' }, incidentId: 'inc_seed_1001', actorRole: 'ops' },
    { input: { incident_id: 'inc_missing', station_id: 'STN-NCR-01', bay_ids: ['B2'], mode: 'FORCE_FAIL' }, incidentId: 'inc_missing', actorRole: 'partner' },
    { input: { incident_id: 'inc_seed_1001', station_id: 'STN-NCR-01', bay_ids: ['B2'], mode: 'FORCE_STALE' }, incidentId: 'inc_seed_1001', actorRole: 'intruder' },
  ];
  attempts.forEach((attempt, index) => {
    const requestId = `req-envelope-${index}`;
    const result = invokeTool(db, { toolName: 'run_health_verification_check', requestId, ...attempt });
    assert.equal(result.ok, false);
    const events = db.prepare("SELECT * FROM audit_events WHERE event_type='VERIFICATION_MODE_REJECTED' ORDER BY seq").all();
    assert.equal(events.length, index + 1);
    assert.equal(JSON.parse(events.at(-1).payload_json).request_id, requestId);
    const tool = db.prepare('SELECT * FROM tool_invocations ORDER BY rowid DESC LIMIT 1').get();
    assert.equal(tool.request_id, requestId);
  });
  assert.equal(verifyAuditChain(db).valid, true);
  assert.equal(verifyAuditHistory(db).valid, true);
});
