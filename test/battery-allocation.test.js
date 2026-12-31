import test from 'node:test';
import assert from 'node:assert/strict';
import { initDatabase, verifyAuditChain, verifyAuditHistory, appendAuditEvent } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { CONFIG } from '../src/config.js';
CONFIG.DEMO_MODE = true;
import { allocateBattery, ALLOCATION_MODEL, estimateSyntheticRangeKm } from '../src/services/battery-allocation.js';
import { batteryLedger, recordHandover } from '../src/services/battery-custody.js';
import { simulateTelemetry } from '../src/services/station-service.js';

const STATION = 'STN-NCR-04';
const request = (overrides = {}) => ({ station_id: STATION, driver_id: 'driver-01', trip_km: 25, load: 'standard', actor_role: 'partner', actor_name: 'demo-partner', ...overrides });
const fixture = t => { const db = initDatabase(':memory:'); const nowMs = Date.now(); seedDatabase(db, { now: nowMs }); t.after(() => db.close()); return { db, nowMs }; };
const batteryRows = db => db.prepare('SELECT * FROM batteries ORDER BY id').all();
const bayRows = db => db.prepare('SELECT * FROM bays ORDER BY id').all();
const audit = db => verifyAuditChain(db);
const healthyAudit = db => { assert.equal(audit(db).valid, true); assert.equal(verifyAuditHistory(db).valid, true); };
const lastAudit = db => db.prepare('SELECT * FROM audit_events ORDER BY seq DESC LIMIT 1').get();

function allocationEvent(db, result) {
  const row = db.prepare('SELECT * FROM audit_events WHERE event_id=?').get(result.custody_event_id);
  assert.equal(row.event_type, 'BATTERY_ALLOCATED');
  assert.equal(row.incident_id, null);
  assert.equal(row.actor_name, 'demo-partner');
  assert.equal(row.actor_role, 'partner');
  return JSON.parse(row.payload_json);
}

test('chooses the smallest sufficient ready pack and atomically commits stock plus explainable hash-chained custody', t => {
  const { db, nowMs } = fixture(t);
  const before = batteryRows(db);
  const bayStatus = bayRows(db).map(row => [row.id, row.status]);
  const result = allocateBattery(db, request({ trip_km: 38, load: 'heavy' }), { nowMs });
  assert.equal(result.outcome, 'ALLOCATED');
  assert.equal(result.battery_id, 'BAT-902');
  assert.equal(result.estimated_range_km, 38);
  assert.equal(result.holder, 'driver:driver-01');
  assert.equal(result.required_trip_km, 38);
  assert.match(result.reason, /smallest sufficient/);
  assert.match(result.reason, /20% modeled reserve/);
  assert.match(result.reason, /not a real-world range or safety guarantee/);
  assert.deepEqual(result.alternatives, []);
  const stock = db.prepare('SELECT * FROM batteries WHERE id=?').get(result.battery_id);
  assert.equal(stock.status, 'ISSUED');
  assert.equal(stock.bay_code, null);
  assert.equal(db.prepare('SELECT status FROM batteries WHERE id=?').get('BAT-901').status, 'READY');
  assert.equal(db.prepare('SELECT count(*) n FROM batteries WHERE status=\'ISSUED\'').get().n, 1);
  assert.deepEqual(batteryRows(db).filter(row => row.id !== result.battery_id), before.filter(row => row.id !== result.battery_id));
  assert.deepEqual(bayRows(db).map(row => [row.id, row.status]), bayStatus);
  const event = allocationEvent(db, result);
  assert.equal(event.battery_id, result.battery_id);
  assert.equal(event.decision.estimated_range_km, result.estimated_range_km);
  assert.equal(event.decision.required_trip_km, 38);
  assert.equal(event.decision.load, 'heavy');
  assert.equal(event.decision.soc_pct, stock.soc_pct);
  assert.equal(event.decision.soh_pct, stock.soh_pct);
  assert.equal(event.decision.cycle_count, stock.cycle_count);
  assert.equal(batteryLedger(db).batteries.get(result.battery_id).holder, result.holder);
  healthyAudit(db);
});

test('range estimator explicitly varies charge, health, cycles and load, floors reserve and refuses invalid or degraded metrics', t => {
  const { db } = fixture(t);
  const pack = db.prepare('SELECT * FROM batteries WHERE id=?').get('BAT-901');
  const light = estimateSyntheticRangeKm(pack, 'light');
  const standard = estimateSyntheticRangeKm(pack, 'standard');
  const heavy = estimateSyntheticRangeKm(pack, 'heavy');
  assert.ok(light > standard && standard > heavy);
  assert.ok(heavy < ALLOCATION_MODEL.nominal_range_km * (1 - ALLOCATION_MODEL.reserve_pct / 100));
  assert.ok(estimateSyntheticRangeKm({ ...pack, cycle_count: 3000 }, 'standard') < standard);
  assert.ok(estimateSyntheticRangeKm({ ...pack, soh_pct: 75 }, 'standard') < standard);
  assert.ok(estimateSyntheticRangeKm({ ...pack, soc_pct: 80 }, 'standard') < standard);
  for (const change of [{soc_pct:79}, {soh_pct:69}, {cycle_count:-1}, {cycle_count:0.5}, {temp_c:-1}, {temp_c:Infinity}, {temp_c:CONFIG.MAX_SAFE_TEMP_C + 1}, {chemistry:'unknown'}]) assert.equal(estimateSyntheticRangeKm({ ...pack, ...change }, 'standard'), null);
  assert.equal(estimateSyntheticRangeKm(pack, 'invalid'), null);
});

test('no suitable pack returns audited NO_MATCH and never reserves an alternative or changes stock', t => {
  const { db, nowMs } = fixture(t);
  const before = batteryRows(db), bays = bayRows(db), prior = audit(db).total_events;
  const result = allocateBattery(db, request({ trip_km: 200, load: 'heavy' }), { nowMs });
  assert.equal(result.outcome, 'NO_MATCH');
  assert.equal(result.battery_id, null);
  assert.equal(result.holder, null);
  assert.equal(result.estimated_range_km, null);
  assert.deepEqual(result.alternatives, []);
  assert.deepEqual(batteryRows(db), before);
  assert.deepEqual(bayRows(db), bays);
  assert.equal(audit(db).total_events, prior + 1);
  assert.equal(lastAudit(db).event_type, 'TRACK1_NO_MATCH');
  assert.equal(JSON.parse(lastAudit(db).payload_json).required_trip_km, 200);
  healthyAudit(db);
});

test('locked origin has no allocation even when a different station has a sufficient fresh pack', t => {
  const { db, nowMs } = fixture(t);
  const before = batteryRows(db);
  const result = allocateBattery(db, request({ station_id: 'STN-NCR-02' }), { nowMs });
  assert.equal(result.outcome, 'NO_MATCH');
  assert.ok(result.alternatives.some(entry => entry.station_id === STATION));
  assert.ok(result.alternatives.every(entry => entry.station_id !== 'STN-NCR-02' && entry.estimated_range_km >= 25 && entry.battery_count > 0));
  assert.match(result.reason, /not reserved/);
  assert.deepEqual(batteryRows(db), before);
  healthyAudit(db);
});

test('unknown current telemetry, station-wide adverse evidence and stale exact bay evidence fail closed', t => {
  const { db, nowMs } = fixture(t);
  const before = batteryRows(db);
  simulateTelemetry(db, { station_id: STATION, preset: 'THERMAL_SPIKE' });
  assert.equal(allocateBattery(db, request(), { nowMs: Date.now() }).outcome, 'NO_MATCH');
  simulateTelemetry(db, { station_id: STATION, preset: 'HEALTHY' });
  simulateTelemetry(db, { station_id: STATION, bay_id: 'B1', preset: 'STALE' });
  assert.equal(allocateBattery(db, request(), { nowMs: Date.now() }).outcome, 'NO_MATCH');
  assert.deepEqual(batteryRows(db), before);
  healthyAudit(db);
});

test('stale battery stock readings and heavily degraded stock cannot be allocated, even to a short trip', t => {
  const { db, nowMs } = fixture(t);
  const stale = new Date(nowMs - CONFIG.MAX_TELEMETRY_AGE_MS - 1).toISOString();
  db.prepare('UPDATE batteries SET updated_at=? WHERE station_id=?').run(stale, STATION);
  assert.equal(allocateBattery(db, request({trip_km:1}), { nowMs }).outcome, 'NO_MATCH');
  db.prepare('UPDATE batteries SET updated_at=?,soh_pct=30 WHERE station_id=?').run(new Date(nowMs).toISOString(), STATION);
  assert.equal(allocateBattery(db, request({trip_km:1}), { nowMs }).outcome, 'NO_MATCH');
  assert.equal(db.prepare("SELECT count(*) n FROM batteries WHERE status='ISSUED'").get().n, 0);
  healthyAudit(db);
});

test('same driver cannot obtain two packs and returned stock remains non-ready', t => {
  const { db, nowMs } = fixture(t);
  const first = allocateBattery(db, request(), { nowMs });
  assert.equal(first.outcome, 'ALLOCATED');
  assert.equal(first.battery_id, 'BAT-113');
  assert.equal(db.prepare('SELECT current_battery_id FROM bays WHERE station_id=? AND bay_code=?').get(STATION, 'B1').current_battery_id, null);
  const issued = batteryRows(db);
  const repeat = allocateBattery(db, request({ station_id: 'STN-NCR-05' }), { nowMs });
  assert.equal(repeat.outcome, 'ALREADY_ASSIGNED');
  assert.equal(repeat.battery_id, first.battery_id);
  assert.equal(lastAudit(db).event_type, 'TRACK1_ALREADY_ASSIGNED');
  assert.deepEqual(batteryRows(db), issued);
  const returned = recordHandover(db, { battery_id: first.battery_id, from_holder: first.holder, to_holder: `station:${STATION}`, condition: 'OK', respondent: 'driver-01', note: 'Synthetic return recorded', actor_role: 'partner', actor_name: 'demo-partner' });
  assert.equal(returned.status, 'CHARGING');
  const next = allocateBattery(db, request(), { nowMs: Date.now() });
  assert.equal(next.outcome, 'ALLOCATED');
  assert.notEqual(next.battery_id, first.battery_id);
  assert.equal(db.prepare('SELECT status FROM batteries WHERE id=?').get(first.battery_id).status, 'CHARGING');
  healthyAudit(db);
});

test('a foreign station bay reference cannot be silently cleared by allocation', t => {
  const { db, nowMs } = fixture(t);
  db.prepare("UPDATE batteries SET status='CHARGING' WHERE station_id=? AND id<>?").run(STATION, 'BAT-113');
  db.prepare("UPDATE bays SET current_battery_id=? WHERE station_id=? AND bay_code='B3'").run('BAT-113', 'STN-NCR-05');
  const before = batteryRows(db), bays = bayRows(db), head = audit(db).head_hash;
  assert.throws(() => allocateBattery(db, request(), { nowMs }), {code:'CUSTODY_CONFLICT'});
  assert.equal(audit(db).head_hash, head);
  assert.deepEqual(batteryRows(db), before);
  assert.deepEqual(bayRows(db), bays);
  healthyAudit(db);
});

test('same last eligible pack cannot be issued twice to different drivers', t => {
  const { db, nowMs } = fixture(t);
  db.prepare("UPDATE batteries SET status='CHARGING' WHERE station_id=? AND id<>?").run(STATION, 'BAT-113');
  const first = allocateBattery(db, request(), { nowMs });
  assert.equal(first.battery_id, 'BAT-113');
  const second = allocateBattery(db, request({ driver_id: 'driver-02' }), { nowMs });
  assert.equal(second.outcome, 'NO_MATCH');
  assert.equal(db.prepare("SELECT count(*) n FROM batteries WHERE status='ISSUED'").get().n, 1);
  healthyAudit(db);
});

test('strict request rejects invalid shape, invalid role, credentials and unknown stations without writes', t => {
  const { db, nowMs } = fixture(t);
  const before = batteryRows(db), head = audit(db).head_hash;
  const invalid = [request({trip_km:0}), request({trip_km:Infinity}), request({trip_km:'25'}), request({trip_km:201}), request({load:'unknown'}), request({driver_id:'Real Person'}), request({actor_name:'Synthetic Partner'}), {...request(),extra:true}, Object.assign(Object.create({ inherited:true }), request())];
  for (const input of invalid) assert.throws(() => allocateBattery(db, input, { nowMs }), {code:'VALIDATION_ERROR'});
  assert.throws(() => allocateBattery(db, request({actor_role:'driver'}), {nowMs}), {code:'FORBIDDEN_ROLE'});
  assert.throws(() => allocateBattery(db, request({driver_id:['sk','syntheticcredentialfixture'].join('-')}), {nowMs}), {code:'SYNTHETIC_DATA_REQUIRED'});
  assert.throws(() => allocateBattery(db, request({station_id:'STN-UNKNOWN'}), {nowMs}), {code:'STATION_NOT_FOUND'});
  assert.deepEqual(batteryRows(db), before);
  assert.equal(audit(db).head_hash, head);
});

test('custody write or audit failure rolls back the stock and bay pointer atomically', t => {
  const { db, nowMs } = fixture(t);
  const before = batteryRows(db), bays = bayRows(db), head = audit(db).head_hash;
  db.exec("CREATE TRIGGER fixture_reject_allocation BEFORE INSERT ON audit_events WHEN NEW.event_type='BATTERY_ALLOCATED' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
  assert.throws(() => allocateBattery(db, request(), {nowMs}));
  assert.deepEqual(batteryRows(db), before);
  assert.deepEqual(bayRows(db), bays);
  assert.equal(audit(db).head_hash, head);
  assert.equal(batteryLedger(db).batteries.get('BAT-113').holder, `station:${STATION}`);
  healthyAudit(db);
});

test('hash-valid invalid battery custody history cannot authorize allocation', t => {
  const { db, nowMs } = fixture(t);
  appendAuditEvent(db, {eventType:'BATTERY_ALLOCATED', actorRole:'ops', actorName:'demo-ops', payload:{version:1,battery_id:'BAT-113'}});
  assert.equal(audit(db).valid, true);
  const before = batteryRows(db), head = audit(db).head_hash;
  assert.throws(() => allocateBattery(db, request(), {nowMs}), {code:'AUDIT_CHAIN_INVALID'});
  assert.deepEqual(batteryRows(db), before);
  assert.equal(audit(db).head_hash, head);
});
