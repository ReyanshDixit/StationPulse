import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { CONFIG } from '../src/config.js';
import { initDatabase, withVerificationInsertPermit } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { simulateTelemetry } from '../src/services/station-service.js';
import { evaluateClosureGate } from '../src/domain/closure-gate.js';
import { createApp } from '../src/server/app.js';

test('telemetry preset outside demo and organization auth is rejected', t => {
  const old = CONFIG.DEMO_MODE;
  CONFIG.DEMO_MODE = false;
  t.after(() => { CONFIG.DEMO_MODE = old; });
  const db = initDatabase(':memory:');
  seedDatabase(db);
  t.after(() => db.close());
  const before = db.prepare('SELECT count(*) n FROM telemetry_snapshots').get().n;
  assert.throws(
    () => simulateTelemetry(db, { station_id: 'STN-NCR-01', bay_id: 'B2', preset: 'HEALTHY' }),
    err => err.code === 'TELEMETRY_PRESET_REQUIRES_DEMO' && err.statusCode === 403);
  assert.equal(db.prepare('SELECT count(*) n FROM telemetry_snapshots').get().n, before);
  const ok = simulateTelemetry(db, { station_id: 'STN-NCR-01', bay_id: 'B2', preset: 'HEALTHY' }, { authenticated: true });
  assert.ok(ok.telemetry.id);
});

test('forged verification without audited request cannot satisfy closure gate', t => {
  const db = initDatabase(':memory:');
  seedDatabase(db);
  t.after(() => db.close());
  const incident = db.prepare("SELECT * FROM incidents WHERE id='inc_seed_1001'").get();
  const now = Date.now();
  withVerificationInsertPermit(db, () => db.prepare(`
    INSERT INTO verification_checks (id,incident_id,station_id,bay_ids_json,health_ok,charge_cycle_ok,soh_ok,voltage_v,current_a,temp_c,result,performed_by_role,performed_by_name,is_simulated,observed_at,expires_at,verification_mode)
    VALUES ('ver_forged',?,'STN-NCR-01','["B2"]',1,1,1,58.2,14.2,31.2,'PASS','technician','Forged',1,?,?,'AUTO')`)
    .run(incident.id, new Date(now).toISOString(), new Date(now + 900000).toISOString()));
  const gate = evaluateClosureGate(db, { ...incident, state: 'VERIFIED' }, { nowMs: now });
  assert.equal(gate.allowed, false);
  assert.ok(gate.reasons.some(reason => reason.includes('no matching audited verification request')));
});

test('rejected forced verification is not idempotency-cached; retry audits again', async t => {
  const old = CONFIG.DEMO_MODE;
  CONFIG.DEMO_MODE = false;
  const db = initDatabase(':memory:');
  seedDatabase(db);
  const server = http.createServer(createApp({ db, logger: () => {} }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { CONFIG.DEMO_MODE = old; await new Promise(r => server.close(r)); db.close(); });
  const { port } = server.address();
  const call = () => fetch(`http://127.0.0.1:${port}/api/incidents/inc_seed_1001/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}`, 'X-StationPulse-Actor': 'operator', 'Idempotency-Key': 'residual-force-1' },
    body: JSON.stringify({ actor_role: 'ops', actor_name: 'Spoofed ops', mode: 'FORCE_PASS' }),
  });
  const first = await call();
  const second = await call();
  assert.equal(first.status, 403);
  assert.equal(second.status, 403);
  assert.notEqual(first.headers.get('x-request-id'), second.headers.get('x-request-id'));
  const events = db.prepare("SELECT payload_json FROM audit_events WHERE event_type='VERIFICATION_MODE_REJECTED'").all();
  assert.equal(events.length, 2);
  const requestIds = events.map(row => JSON.parse(row.payload_json).request_id);
  assert.equal(new Set(requestIds).size, 2);
});
