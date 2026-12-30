import test from 'node:test';
import assert from 'node:assert/strict';
import { initDatabase, withTransaction, onTransactionRollback, verifyAuditChain, verifyAuditHistory } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { escalateIncident, assignTechnician } from '../src/services/incident-service.js';
import { invokeTool } from '../src/agent/tools.js';

function fixture(t) {
  const db = initDatabase(':memory:');
  seedDatabase(db);
  t.after(() => db.close());
  return db;
}

const count = (db, table) => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
const incident = (db) => db.prepare("SELECT * FROM incidents WHERE id='inc_seed_1001'").get();

test('successful nested transaction hooks survive only outer rollback', (t) => {
  const db = fixture(t);
  const observed = [];
  withTransaction(db, () => withTransaction(db, () => onTransactionRollback(db, () => observed.push('unexpected'))));
  assert.deepEqual(observed, []);
  assert.throws(() => withTransaction(db, () => {
    withTransaction(db, () => onTransactionRollback(db, () => observed.push('rolled back')));
    throw Error('test rollback');
  }), /test rollback/);
  assert.deepEqual(observed, ['rolled back']);
});

test('rolled-back tool attempt remains one failed log, not a committed mutation', (t) => {
  const db = fixture(t);
  const before = count(db, 'tool_invocations');
  const oldBay = db.prepare("SELECT status FROM bays WHERE id='STN-NCR-01:B2'").get().status;
  assert.throws(() => withTransaction(db, () => {
    assert.equal(invokeTool(db, { toolName: 'update_bay_availability', incidentId: 'inc_seed_1001', input: { station_id: 'STN-NCR-01', bay_ids: ['B2'], status: 'UNAVAILABLE', reason: 'Synthetic rollback probe' } }).ok, true);
    throw Error('test rollback');
  }), /test rollback/);
  assert.equal(count(db, 'tool_invocations'), before + 1);
  const row = db.prepare('SELECT * FROM tool_invocations ORDER BY rowid DESC LIMIT 1').get();
  assert.equal(row.validation_ok, 0);
  assert.equal(row.output_json, 'null');
  assert.equal(db.prepare("SELECT status FROM bays WHERE id='STN-NCR-01:B2'").get().status, oldBay);
});

test('manual escalation cannot bypass failed bounded handoff creation', (t) => {
  const db = fixture(t);
  const before = incident(db);
  const handoffs = count(db, 'handoffs');
  const logs = count(db, 'tool_invocations');
  db.exec("CREATE TRIGGER fail_draft BEFORE INSERT ON handoffs BEGIN SELECT RAISE(ABORT, 'fixture draft failure'); END");
  assert.throws(() => escalateIncident(db, before.id, { actor_role: 'ops', actor_name: 'Synthetic ops', reason: 'Synthetic escalation fixture' }), { code: 'HANDOFF_FAILED' });
  assert.deepEqual(incident(db), before);
  assert.equal(count(db, 'handoffs'), handoffs);
  assert.equal(count(db, 'tool_invocations'), logs + 1);
  assert.equal(verifyAuditChain(db).valid, true);
  assert.equal(verifyAuditHistory(db).valid, true);
});

test('only explicit simulated Ops assignment moves a draft to assigned', (t) => {
  const db = fixture(t);
  const draft = escalateIncident(db, incident(db).id, { actor_role: 'ops', actor_name: 'Synthetic ops', reason: 'Synthetic escalation fixture' });
  assert.equal(draft.handoff.status, 'DRAFT');
  assert.throws(() => assignTechnician(db, incident(db).id, { assigned_by_role: 'agent', assigned_by: 'Synthetic caller', technician_name: 'Synthetic technician' }));
  const assigned = assignTechnician(db, incident(db).id, { assigned_by_role: 'ops', assigned_by: 'Synthetic ops', technician_name: 'Synthetic technician' });
  assert.equal(assigned.handoff.id, draft.handoff.id);
  assert.equal(assigned.handoff.status, 'ASSIGNED');
});

test('SQLite full rollback preserves one failure log when storage remains available', (t) => {
  const db = fixture(t);
  const before = count(db, 'tool_invocations');
  db.exec("CREATE TRIGGER fixture_full_rollback BEFORE UPDATE ON incidents BEGIN SELECT RAISE(ROLLBACK, 'fixture automatic rollback'); END");
  assert.throws(() => withTransaction(db, () => {
    assert.equal(invokeTool(db, { toolName: 'read_station_telemetry', input: { station_id: 'STN-NCR-01', bay_id: 'B2' }, incidentId: 'inc_seed_1001' }).ok, true);
    db.prepare("UPDATE incidents SET title='synthetic change' WHERE id='inc_seed_1001'").run();
  }), /fixture automatic rollback/);
  assert.equal(count(db, 'tool_invocations'), before + 1);
  assert.equal(db.prepare('SELECT validation_ok FROM tool_invocations ORDER BY rowid DESC LIMIT 1').get().validation_ok, 0);
  assert.equal(verifyAuditHistory(db).valid, true);
});

test('service rejects credential-like simulated input before evidence or handoff changes', (t) => {
  const db = fixture(t);
  const before = incident(db);
  const marker = ['FIXTURE', 'ONLY', 'CREDENTIAL'].join('_');
  const oldAudit = verifyAuditChain(db).head_hash;
  const handoffs = count(db, 'handoffs');
  assert.throws(() => escalateIncident(db, before.id, { actor_role: 'ops', actor_name: 'Synthetic ops', reason: ['password', marker].join('=') }), { code: 'SYNTHETIC_DATA_REQUIRED' });
  assert.deepEqual(incident(db), before);
  assert.equal(count(db, 'handoffs'), handoffs);
  assert.equal(verifyAuditChain(db).head_hash, oldAudit);
});
