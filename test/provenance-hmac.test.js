import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { initDatabase, verifyAuditChain, appendAuditEvent, computeAuditHash } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { evaluateClosureGate } from '../src/domain/closure-gate.js';

function keyedDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stationpulse-hmac-'));
  const keyFile = path.join(dir, 'provenance.key');
  fs.writeFileSync(keyFile, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  const dbPath = path.join(dir, 'pulse.db');
  const db = initDatabase(dbPath, { provenanceKeyFile: keyFile });
  seedDatabase(db);
  t.after(() => db.close());
  return { db, dbPath, keyFile, dir };
}

test('keyed seed chain and anchor verify', t => {
  const { db } = keyedDb(t);
  assert.equal(verifyAuditChain(db).valid, true);
});

test('db-file writer forged PASS and audit history fail keyed checks', t => {
  const { db, dbPath } = keyedDb(t);
  const incident = db.prepare("SELECT * FROM incidents WHERE id='inc_seed_1001'").get();
  const now = Date.now();
  const raw = new DatabaseSync(dbPath);
  for (const row of raw.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all()) raw.exec(`DROP TRIGGER IF EXISTS ${row.name}`);
  raw.prepare(`INSERT INTO verification_checks (id,incident_id,station_id,bay_ids_json,health_ok,charge_cycle_ok,soh_ok,voltage_v,current_a,temp_c,result,performed_by_role,performed_by_name,is_simulated,verification_mode,observed_at,expires_at)
    VALUES ('ver_forged',?,'STN-NCR-01','["B2"]',1,1,1,58.2,14.2,31.2,'PASS','technician','Forged',1,'AUTO',?,?)`)
    .run(incident.id, new Date(now).toISOString(), new Date(now + 900000).toISOString());
  const last = raw.prepare('SELECT seq,event_hash FROM audit_events ORDER BY seq DESC LIMIT 1').get();
  const payload = JSON.stringify({ verification_check_id: 'ver_forged', mode: 'AUTO' });
  const createdAt = new Date(now).toISOString();
  const hash = computeAuditHash({ prevHash: last.event_hash, eventId: 'evt_forged', incidentId: incident.id, eventType: 'VERIFICATION_REQUEST_RECORDED', fromState: incident.state, toState: incident.state, actorRole: 'technician', actorName: 'Forged', payloadJson: payload, createdAt });
  raw.prepare(`INSERT INTO audit_events (seq,event_id,incident_id,event_type,from_state,to_state,actor_role,actor_name,payload_json,prev_hash,event_hash,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(last.seq + 1, 'evt_forged', incident.id, 'VERIFICATION_REQUEST_RECORDED', incident.state, incident.state, 'technician', 'Forged', payload, last.event_hash, hash, createdAt);
  raw.close();
  assert.equal(verifyAuditChain(db).valid, false);
  const gate = evaluateClosureGate(db, { ...incident, state: 'VERIFIED' }, { nowMs: now });
  assert.equal(gate.allowed, false);
  assert.ok(gate.reasons.some(r => r.includes('keyed provenance')));
});

test('anchor deletion and truncation are detected', t => {
  const { db, keyFile, dbPath } = keyedDb(t);
  appendAuditEvent(db, { eventType: 'SYSTEM_SEEDED', actorRole: 'system', actorName: 'Test', payload: { probe: true } });
  return new Promise(resolve => setImmediate(() => {
    assert.equal(verifyAuditChain(db).valid, true);
    fs.rmSync(`${dbPath}.anchor.json`);
    assert.equal(verifyAuditChain(db).valid, false);
    resolve();
  }));
});

test('rolled back append does not advance anchor or brick chain', async t => {
  const { db } = keyedDb(t);
  const { withTransaction } = await import('../src/db/database.js');
  assert.throws(() => withTransaction(db, () => {
    appendAuditEvent(db, { eventType: 'SYSTEM_SEEDED', actorRole: 'system', actorName: 'Test', payload: { probe: 'rollback' } });
    throw new Error('rollback probe');
  }), /rollback probe/);
  assert.equal(verifyAuditChain(db).valid, true);
  appendAuditEvent(db, { eventType: 'SYSTEM_SEEDED', actorRole: 'system', actorName: 'Test', payload: { probe: 'after' } });
  assert.equal(verifyAuditChain(db).valid, true);
});

test('nested savepoint rollback does not brick keyed chain', async t => {
  const { db } = keyedDb(t);
  const { withTransaction } = await import('../src/db/database.js');
  withTransaction(db, () => {
    try {
      withTransaction(db, () => {
        appendAuditEvent(db, { eventType: 'SYSTEM_SEEDED', actorRole: 'system', actorName: 'Test', payload: { probe: 'inner' } });
        throw new Error('inner rollback');
      });
    } catch {}
    appendAuditEvent(db, { eventType: 'SYSTEM_SEEDED', actorRole: 'system', actorName: 'Test', payload: { probe: 'outer' } });
  });
  assert.equal(verifyAuditChain(db).valid, true);
  appendAuditEvent(db, { eventType: 'SYSTEM_SEEDED', actorRole: 'system', actorName: 'Test', payload: { probe: 'after' } });
  assert.equal(verifyAuditChain(db).valid, true);
});
