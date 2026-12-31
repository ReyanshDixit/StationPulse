import test from 'node:test';
import assert from 'node:assert/strict';
import { initDatabase, appendAuditEvent, verifyAuditChain, verifyAuditHistory } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { computeTelemetryFreshness, getDriverAlternatives, listStations, simulateTelemetry } from '../src/services/station-service.js';
import { invokeTool } from '../src/agent/tools.js';
import { CONFIG } from '../src/config.js';
CONFIG.DEMO_MODE = true;

function fixture(t) {
  const db = initDatabase(':memory:'); seedDatabase(db); t.after(() => db.close()); return db;
}
const origin = 'STN-NCR-01', alt = 'STN-NCR-04';
function recommendations(db) {
  const rest = getDriverAlternatives(db, origin).fresh_alternatives;
  const tool = invokeTool(db, { toolName: 'find_driver_alternatives', input: { origin_station_id: origin } });
  assert.equal(tool.ok, true);
  return { rest, tool: tool.output.alternatives.filter(a => a.recommended) };
}

test('driver REST and tool agree on exact-scope eligible alternatives, never origin', (t) => {
  const db = fixture(t);
  const { rest, tool } = recommendations(db);
  assert.deepEqual(rest.map(x => x.station_id).sort(), tool.map(x => x.station_id).sort());
  assert.ok(rest.some(x => x.station_id === alt && x.available_bays_count === 1));
  assert.ok(rest.every(x => x.station_id !== origin && x.telemetry_fresh && x.ready_batteries_count > 0));
  db.prepare("UPDATE bays SET status='LOCKED_SAFETY' WHERE station_id=? AND bay_code='B1'").run(alt);
  for (const entries of Object.values(recommendations(db))) assert.equal(entries.some(x => x.station_id === alt), false);
});

test('fresh station-wide critical hazard and stale exact telemetry exclude candidate; unrelated fresh bay cannot authorize', (t) => {
  const db = fixture(t);
  simulateTelemetry(db, { station_id: alt, preset: 'THERMAL_SPIKE' });
  for (const entries of Object.values(recommendations(db))) assert.equal(entries.some(x => x.station_id === alt), false);
  simulateTelemetry(db, { station_id: alt, preset: 'HEALTHY' });
  simulateTelemetry(db, { station_id: alt, bay_id: 'B1', preset: 'STALE' });
  for (const entries of Object.values(recommendations(db))) assert.equal(entries.some(x => x.station_id === alt), false);
});

test('driver freshness rejects future, noncanonical, non-simulated and invalid timestamps', () => {
  const now = Date.now(), ts = new Date(now).toISOString();
  assert.equal(computeTelemetryFreshness({ is_simulated: 1, observed_at: ts }, now).fresh, true);
  for (const row of [{is_simulated: 0, observed_at: ts}, {is_simulated: 1, observed_at: new Date(now+60001).toISOString()}, {is_simulated: 1, observed_at:'2026-01-01'}, {is_simulated:1, observed_at:'invalid'}]) assert.equal(computeTelemetryFreshness(row, now).fresh, false);
});

test('telemetry injection refuses nonsimulated stations and rolls back on audit failure', (t) => {
  const db = fixture(t);
  db.prepare('UPDATE stations SET is_simulated=0 WHERE id=?').run(alt);
  assert.equal(listStations(db).some(x => x.id === alt), false);
  assert.throws(() => simulateTelemetry(db, { station_id: alt }), {code:'STATION_NOT_FOUND'});
  db.prepare('UPDATE stations SET is_simulated=1 WHERE id=?').run(alt);
  const before = db.prepare('SELECT * FROM telemetry_snapshots ORDER BY rowid').all();
  db.exec("CREATE TRIGGER fixture_reject_new_audit BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  assert.throws(() => simulateTelemetry(db, { station_id: alt, preset:'STALE' }));
  assert.deepEqual(db.prepare('SELECT * FROM telemetry_snapshots ORDER BY rowid').all(), before);
  assert.equal(verifyAuditChain(db).valid, true); assert.equal(verifyAuditHistory(db).valid, true);
});

test('simulated telemetry cannot mutate when audit replay is invalid', (t) => {
  const db = fixture(t);
  appendAuditEvent(db, {incidentId:'inc_seed_1001',eventType:'FIXTURE',fromState:'GUIDED_CHECKS',toState:'CLOSED',actorRole:'system',actorName:'Synthetic test'});
  const before = db.prepare('SELECT count(*) n FROM telemetry_snapshots').get().n;
  assert.throws(() => simulateTelemetry(db, {station_id: alt}), {code:'AUDIT_CHAIN_INVALID'});
  assert.equal(db.prepare('SELECT count(*) n FROM telemetry_snapshots').get().n,before);
});

test('duplicate incident uses exact scoped hazard even when freshest unrelated telemetry is healthy', async (t) => {
  const db = fixture(t);
  const { createIncident } = await import('../src/services/incident-service.js');
  db.prepare("UPDATE telemetry_snapshots SET pack_temp_c=50 WHERE station_id=? AND bay_code='B2'").run(origin);
  const out = await createIncident(db, {station_id:origin,affected_bay_ids:['B2'],category:'CONNECTOR_ISSUE',title:'Synthetic duplicate',description:'Reported same simulated issue',reporter_role:'partner',reporter_name:'Synthetic partner'});
  assert.equal(out.duplicate,true);
  assert.equal(out.incident.safety_locked,true);
  assert.equal(out.incident.state,'ESCALATED');
  assert.equal(verifyAuditHistory(db).valid,true);
});

test('non-simulated station rejects incident creation before any writes', async (t) => {
  const db = fixture(t);
  const { createIncident } = await import('../src/services/incident-service.js');
  db.prepare('UPDATE stations SET is_simulated=0 WHERE id=?').run(alt);
  const before = db.prepare('SELECT count(*) n FROM incidents').get().n;
  await assert.rejects(createIncident(db,{station_id:alt,affected_bay_ids:['B1'],category:'CONNECTOR_ISSUE',title:'Synthetic attempted scope',description:'Synthetic data only',reporter_role:'partner',reporter_name:'Synthetic partner'}),{code:'STATION_NOT_FOUND'});
  assert.equal(db.prepare('SELECT count(*) n FROM incidents').get().n,before);
});

test('dashboard cannot present hash-valid illegal history as valid audit', async (t) => {
  const db = fixture(t); const { getDashboard } = await import('../src/services/incident-service.js');
  appendAuditEvent(db, {incidentId:'inc_seed_1001',eventType:'FIXTURE',fromState:'GUIDED_CHECKS',toState:'CLOSED',actorRole:'system',actorName:'Synthetic test'});
  const dashboard=getDashboard(db);
  assert.equal(dashboard.kpis.audit_chain_valid,false);
  assert.equal(dashboard.audit_summary.hash_valid,true);
  assert.equal(dashboard.audit_summary.semantic_history.valid,false);
});

test('audit feed and dashboard hide out-of-simulation station events while whole-chain validation is retained', async (t) => {
  const db = fixture(t); const { getDashboard, listAuditEvents } = await import('../src/services/incident-service.js');
  simulateTelemetry(db, {station_id:origin,preset:'HEALTHY'});
  const before = verifyAuditChain(db);
  db.prepare('UPDATE stations SET is_simulated=0 WHERE id=?').run(origin);
  const targeted = listAuditEvents(db,{incidentId:'inc_seed_1001'});
  const all = listAuditEvents(db);
  assert.equal(targeted.events.length,0);
  for(const entries of [all.events,getDashboard(db).audit_summary.recent_events]) {
    assert.equal(entries.some(e=>e.incident_id==='inc_seed_1001'||e.payload?.station_id===origin),false);
  }
  assert.equal(all.chain_status.head_hash,before.head_hash);
  assert.equal(all.chain_status.total_events,before.total_events);
  assert.equal(all.chain_status.valid,true);
});

test('read-only incident UI gate reflects a new aggregate hazard and hides non-simulated samples', async (t) => {
  const db=fixture(t); const { getIncidentBundle }=await import('../src/services/incident-service.js');
  const initial=getIncidentBundle(db,'inc_seed_1001');
  assert.equal(initial.guided_check_gate.allowed,true);
  simulateTelemetry(db,{station_id:origin,preset:'THERMAL_SPIKE'});
  const blocked=getIncidentBundle(db,'inc_seed_1001');
  assert.equal(blocked.incident.state,'GUIDED_CHECKS');
  assert.equal(blocked.guided_check_gate.allowed,false);
  assert.equal(blocked.guided_check_gate.safety_lock_required,true);
  db.prepare("UPDATE telemetry_snapshots SET is_simulated=0 WHERE station_id=? AND bay_code='B2'").run(origin);
  const hidden=getIncidentBundle(db,'inc_seed_1001');
  assert.equal(hidden.telemetry.some(t=>!t.is_simulated),false);
  assert.equal(hidden.guided_check_gate.allowed,false);
});
