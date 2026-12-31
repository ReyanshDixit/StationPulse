import test from 'node:test';
import assert from 'node:assert/strict';
import { initDatabase, verifyAuditChain } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { createHilSimulator, ingestEquipmentTelemetry, equipmentAdapterMode } from '../src/equipment/adapter.js';

function setup(t) {
  process.env.STATIONPULSE_EQUIPMENT_ADAPTER = 'hil-simulator';
  const db = initDatabase(':memory:');
  seedDatabase(db);
  t.after(() => { db.close(); delete process.env.STATIONPULSE_EQUIPMENT_ADAPTER; });
  return db;
}

test('hil simulator telemetry ingests with provenance and audit', t => {
  const db = setup(t);
  const sim = createHilSimulator({ seed: 7 });
  const sample = sim.readTelemetry({ station_id: 'STN-NCR-01', bay_code: 'B2', scenario: 'healthy' });
  const row = ingestEquipmentTelemetry(db, sample);
  assert.equal(row.provenance_source, 'hil-simulator');
  assert.equal(row.is_simulated, 1);
  assert.equal(verifyAuditChain(db).valid, true);
});

test('real equipment source and malformed samples are denied without writes', t => {
  const db = setup(t);
  const sim = createHilSimulator();
  const before = db.prepare('SELECT count(*) AS n FROM telemetry_snapshots').get().n;
  const sample = sim.readTelemetry({ station_id: 'STN-NCR-01', bay_code: 'B2' });
  assert.throws(() => ingestEquipmentTelemetry(db, { ...sample, source: 'equipment' }), /uncertified/);
  assert.throws(() => ingestEquipmentTelemetry(db, { ...sample, output_voltage_v: NaN }), /Invalid telemetry/);
  assert.throws(() => ingestEquipmentTelemetry(db, { ...sample, observed_at: new Date(Date.now() + 3600000).toISOString() }), /future/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM telemetry_snapshots').get().n, before);
});

test('dropout fails closed and proposeAction actuates nothing', t => {
  const db = setup(t);
  const sim = createHilSimulator();
  assert.throws(() => sim.readTelemetry({ station_id: 'STN-NCR-01', bay_code: 'B2', scenario: 'dropout' }), /dropout/);
  const bayBefore = db.prepare("SELECT status FROM bays WHERE station_id='STN-NCR-01' AND bay_code='B2'").get().status;
  const proposal = sim.proposeAction(db, { kind: 'restore_bay', station_id: 'STN-NCR-01', bay_code: 'B2' });
  assert.equal(proposal.status, 'PENDING_HUMAN_CONFIRMATION');
  assert.equal(db.prepare("SELECT status FROM bays WHERE station_id='STN-NCR-01' AND bay_code='B2'").get().status, bayBefore);
});

test('simulator is deterministic per seed and adapter mode is bounded', t => {
  setup(t);
  const a = createHilSimulator({ seed: 3 }).readTelemetry({ station_id: 'STN-NCR-01', bay_code: 'B1', nowMs: 1700000000000 });
  const b = createHilSimulator({ seed: 3 }).readTelemetry({ station_id: 'STN-NCR-01', bay_code: 'B1', nowMs: 1700000000000 });
  assert.equal(a.raw_digest, b.raw_digest);
  process.env.STATIONPULSE_EQUIPMENT_ADAPTER = 'real';
  assert.throws(() => equipmentAdapterMode(), /not enabled/);
});

test('proposal with incident keeps semantic history valid; disabled adapter denies', async t => {
  const db = setup(t);
  const { verifyAuditHistory } = await import('../src/db/database.js');
  const sim = createHilSimulator();
  sim.proposeAction(db, { kind: 'isolate_bay', station_id: 'STN-NCR-01', bay_code: 'B2', incident_id: 'inc_seed_1001' });
  assert.equal(verifyAuditHistory(db).valid, true);
  assert.throws(() => sim.proposeAction(db, { kind: 'isolate_bay', station_id: 'FAKE', bay_code: 'B2' }), /not simulated/);
  process.env.STATIONPULSE_EQUIPMENT_ADAPTER = 'none';
  assert.throws(() => sim.proposeAction(db, { kind: 'isolate_bay', station_id: 'STN-NCR-01', bay_code: 'B2' }), /disabled/);
});
