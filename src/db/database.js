import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { CONFIG, isDemoMode } from '../config.js';
import { INCIDENT_STATES, canTransition } from '../shared/state-machine.js';
import { evaluateClosureGate, sameBayScope } from '../domain/closure-gate.js';
import { attachProvenanceKey, loadProvenanceKey, auditMac, validAuditMac, checkAnchor, advanceAnchor, isKeyed, markAnchorExpected } from './provenance.js';

const closurePermits = new WeakMap();
const verificationInsertPermits = new WeakMap();
const transactionFrames = new WeakMap();
const transactionAuditTrust = new WeakMap();
const transactionCommitActions = new WeakMap();
let savepointCounter = 0;

export function isTransactionActive(db) {
  return Boolean(transactionFrames.get(db)?.length);
}

export function hasTrustedTransactionAudit(db) {
  return transactionAuditTrust.get(db) === true;
}

export function onTransactionRollback(db, callback) {
  const frames = transactionFrames.get(db);
  if (frames?.length) frames.at(-1).push(callback);
}

export function onTransactionCommit(db, callback) {
  const frames = transactionFrames.get(db);
  if (!frames?.length) { callback(); return; }
  const actions = transactionCommitActions.get(db) || [];
  actions.push({ depth: frames.length - 1, callback });
  transactionCommitActions.set(db, actions);
}

export function withTransaction(db, operation) {
  const frames = transactionFrames.get(db) || [];
  const depth = frames.length;
  const name = `sp_${++savepointCounter}`;
  db.exec(depth ? `SAVEPOINT ${name}` : 'BEGIN IMMEDIATE');
  const rollbackActions = [];
  frames.push(rollbackActions);
  transactionFrames.set(db, frames);
  if (!depth) {
    try { transactionAuditTrust.set(db, verifyAuditChain(db).valid && verifyAuditHistory(db).valid); }
    catch { transactionAuditTrust.set(db, false); }
  }
  try {
    const result = operation();
    if (result && typeof result.then === 'function') throw new Error('Transaction callback must be synchronous');
    db.exec(depth ? `RELEASE ${name}` : 'COMMIT');
    frames.pop();
    if (!depth) {
      const actions = transactionCommitActions.get(db) || [];
      transactionCommitActions.delete(db);
      for (const { callback } of actions) { try { callback(); } catch { console.error(JSON.stringify({ event: 'commit_diagnostic_failed' })); } }
    }
    if (depth) frames.at(-1).push(...rollbackActions);
    return result;
  } catch (error) {
    let rollbackFailed = false;
    let rollbackEnded = false;
    try { db.exec(depth ? `ROLLBACK TO ${name}; RELEASE ${name}` : 'ROLLBACK'); }
    catch (rollbackError) {
      rollbackFailed = true;
      rollbackEnded = !depth && (db.isTransaction === false || /no transaction is active/i.test(rollbackError?.message || ''));
    } finally { frames.pop(); }
    const pending = transactionCommitActions.get(db);
    if (pending) transactionCommitActions.set(db, pending.filter(a => a.depth < depth));
    if (rollbackFailed && depth) {
      for (const action of rollbackActions) frames.at(-1).push(action);
    } else if (!rollbackFailed || rollbackEnded) {
      for (const action of rollbackActions) {
        try { action(); }
        catch { console.error(JSON.stringify({ event: 'rollback_diagnostic_failed' })); }
      }
    } else {
      console.error(JSON.stringify({ event: 'transaction_rollback_unavailable', pending_diagnostics: rollbackActions.length }));
    }
    throw error;
  } finally {
    if (!frames.length) {
      transactionFrames.delete(db);
      transactionAuditTrust.delete(db);
      transactionCommitActions.delete(db);
    }
  }
}


export function isClosureAuthorized(db, incidentId, stationId, bayIds) {
  const permit = closurePermits.get(db);
  return Boolean(permit && permit.id === incidentId && permit.station_id === stationId && sameBayScope(permit.affected_bay_ids_json, bayIds));
}

export function withAuthorizedClosure(db, incidentId, operation) {
  return withTransaction(db, () => {
    const row = db.prepare('SELECT * FROM incidents WHERE id=?').get(incidentId);
    const gate = row && evaluateClosureGate(db, row);
    if (!row || !gate.allowed || !verifyAuditChain(db).valid || !verifyAuditHistory(db).valid) throw Object.assign(new Error('Closure authorization denied: invalid evidence or audit history'),{statusCode:409,code:'CLOSURE_GATE_BLOCKED'});
    const bays = safeJsonParse(row.affected_bay_ids_json, []);
    const overlap = db.prepare("SELECT affected_bay_ids_json FROM incidents WHERE station_id=? AND id!=? AND state!='CLOSED'").all(row.station_id,row.id).some(other => safeJsonParse(other.affected_bay_ids_json, []).some(bay=>bays.includes(bay)));
    if (overlap) throw Object.assign(new Error('Another active incident affects a requested bay'),{statusCode:409,code:'BAY_OVERLAP'});
    closurePermits.set(db,row);
    try {
      const out = operation(row,gate);
      const final=db.prepare('SELECT state,safety_locked,restored_at FROM incidents WHERE id=?').get(row.id);
      if (final?.state!=='CLOSED' || final.safety_locked!==0 || !final.restored_at || !bays.every(b=>db.prepare('SELECT status FROM bays WHERE station_id=? AND bay_code=?').get(row.station_id,b)?.status==='AVAILABLE')) throw new Error('Closure business postcondition failed');
      if (!verifyAuditChain(db).valid || !verifyAuditHistory(db).valid) throw new Error('Closure audit postcondition failed');
      return out;
    } finally { closurePermits.delete(db); }
  });
}


let singletonDb = null;

export function generateId(prefix = 'id') {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function computeAuditHash({ prevHash, eventId, incidentId, eventType, fromState, toState, actorRole, actorName, payloadJson, createdAt }) {
  const canonical = [
    prevHash || 'GENESIS',
    eventId,
    incidentId || '',
    eventType,
    fromState || '',
    toState || '',
    actorRole,
    actorName,
    payloadJson,
    createdAt,
  ].join('|');
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export function initDatabase(dbPath = CONFIG.DB_PATH, { provenanceKey = undefined, provenanceKeyFile = undefined } = {}) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA recursive_triggers = ON;');
    db.function('sp_audit_hash', (prevHash,eventId,incidentId,eventType,fromState,toState,actorRole,actorName,payloadJson,createdAt)=>computeAuditHash({prevHash,eventId,incidentId,eventType,fromState,toState,actorRole,actorName,payloadJson,createdAt}));
    db.function('sp_known_state', state => Number(INCIDENT_STATES.includes(state)));
    db.function('sp_allowed_transition', (from, to) => Number(canTransition(from,to)));
    db.function('sp_can_close', id => Number(closurePermits.get(db)?.id === id));
    db.function('sp_demo_mode', () => Number(isDemoMode()));
    db.function('sp_verification_insert_permitted', () => Number((verificationInsertPermits.get(db) || 0) > 0));
    db.function('sp_can_restore', (station, bay) => { const permit=closurePermits.get(db); return Number(Boolean(permit && permit.station_id===station && safeJsonParse(permit.affected_bay_ids_json,[]).includes(bay))); });
    if (dbPath !== ':memory:') {
      db.exec('PRAGMA journal_mode = WAL;');
    }
    const schemaSql = fs.readFileSync(CONFIG.SCHEMA_PATH, 'utf8');
    db.exec(schemaSql);
    const columns = table => db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
    if (!columns('verification_checks').includes('verification_mode')) {
      db.exec("ALTER TABLE verification_checks ADD COLUMN verification_mode TEXT NOT NULL DEFAULT 'AUTO' CHECK (verification_mode IN ('AUTO','FORCE_PASS','FORCE_FAIL','FORCE_STALE'))");
      db.exec(`UPDATE verification_checks SET verification_mode = CASE
        WHEN note LIKE '%FORCE_PASS%' THEN 'FORCE_PASS'
        WHEN note LIKE '%FORCE_FAIL%' THEN 'FORCE_FAIL'
        WHEN note LIKE '%FORCE_STALE%' THEN 'FORCE_STALE' ELSE verification_mode END`);
    }
    if (!columns('verification_checks').includes('provenance_mac')) db.exec('ALTER TABLE verification_checks ADD COLUMN provenance_mac TEXT');
    if (!columns('audit_events').includes('event_mac')) db.exec('ALTER TABLE audit_events ADD COLUMN event_mac TEXT');
    const keyFile = provenanceKeyFile ?? CONFIG.PROVENANCE_KEY_FILE;
    attachProvenanceKey(db, provenanceKey ?? (keyFile ? loadProvenanceKey(keyFile) : null), keyFile || null);
    if (isKeyed(db) && db.prepare('SELECT count(*) AS n FROM audit_events').get().n > 0) markAnchorExpected(db);
    if (!columns('telemetry_snapshots').includes('provenance_source')) db.exec("ALTER TABLE telemetry_snapshots ADD COLUMN provenance_source TEXT NOT NULL DEFAULT 'seed'");
    if (!columns('tool_invocations').includes('request_id')) {
      db.exec('ALTER TABLE tool_invocations ADD COLUMN request_id TEXT');
    }
    db.exec(`CREATE TRIGGER IF NOT EXISTS trg_verification_force_requires_demo
      BEFORE INSERT ON verification_checks
      WHEN sp_verification_insert_permitted() = 0 OR (NEW.verification_mode != 'AUTO' AND sp_demo_mode() = 0)
      BEGIN
        SELECT RAISE(ABORT, 'Verification records require the bounded verification tool; forced modes require explicit offline demo mode');
      END;
      CREATE TRIGGER IF NOT EXISTS trg_verification_no_update
      BEFORE UPDATE ON verification_checks
      WHEN sp_verification_insert_permitted() = 0
      BEGIN
        SELECT RAISE(ABORT, 'Verification records are immutable outside the bounded verification tool');
      END;
      CREATE TRIGGER IF NOT EXISTS trg_verification_no_delete
      BEFORE DELETE ON verification_checks
      WHEN sp_verification_insert_permitted() = 0
      BEGIN
        SELECT RAISE(ABORT, 'Verification records are immutable outside the bounded verification tool');
      END;`);
    return db;
  } catch(err) {
    try { db.close(); } catch {}
    throw err;
  }
}

export function getDb() {
  if (!singletonDb) {
    singletonDb = initDatabase(CONFIG.DB_PATH);
  }
  return singletonDb;
}

export function setDb(db) {
  singletonDb = db;
}

export function closeDb() {
  if (singletonDb) {
    try { singletonDb.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch {}
    singletonDb.close();
    singletonDb = null;
  }
}

export function resetDatabaseFile(dbPath = CONFIG.DB_PATH) {
  if (dbPath !== ':memory:' && ['', '-wal', '-shm'].some(suffix => fs.existsSync(`${dbPath}${suffix}`))) {
    throw new Error('In-place reset would erase audit history. Use STATIONPULSE_DB_PATH with a fresh local simulation database.');
  }
  if (singletonDb && dbPath === CONFIG.DB_PATH) { singletonDb.close(); singletonDb=null; }
  const db = initDatabase(dbPath);
  if (dbPath === CONFIG.DB_PATH) {
    singletonDb = db;
  }
  return db;
}

/**
 * Append a hash-chained event to the immutable audit_events table.
 */
export function appendAuditEvent(db, {
  eventId: suppliedEventId = null,
  incidentId = null,
  eventType,
  fromState = null,
  toState = null,
  actorRole,
  actorName,
  payload = {},
  createdAt = new Date().toISOString(),
}) {
  return withTransaction(db, () => {
  if (!verifyAuditChain(db).valid) throw new Error("Cannot append to a corrupt audit chain");
  const lastRow = db.prepare('SELECT seq,event_hash FROM audit_events ORDER BY seq DESC LIMIT 1').get();
  const prevHash = lastRow ? lastRow.event_hash : 'GENESIS';
  if(suppliedEventId!==null && (typeof suppliedEventId!=='string'||!/^[A-Za-z0-9_-]{1,60}$/.test(suppliedEventId))) throw new Error('Invalid audit event identifier');
  const eventId = suppliedEventId ?? generateId('evt');
  const payloadJson = JSON.stringify(payload);
  const eventHash = computeAuditHash({
    prevHash,
    eventId,
    incidentId,
    eventType,
    fromState,
    toState,
    actorRole,
    actorName,
    payloadJson,
    createdAt,
  });

  const seq = (lastRow?.seq ?? 0) + 1;
  const row = { seq, event_id: eventId, incident_id: incidentId, event_type: eventType, from_state: fromState, to_state: toState, actor_role: actorRole, actor_name: actorName, payload_json: payloadJson, prev_hash: prevHash, event_hash: eventHash, created_at: createdAt };
  db.prepare(`
    INSERT INTO audit_events
      (seq, event_id, incident_id, event_type, from_state, to_state, actor_role, actor_name, payload_json, prev_hash, event_hash, event_mac, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(seq, eventId, incidentId, eventType, fromState, toState, actorRole, actorName, payloadJson, prevHash, eventHash, auditMac(db, row), createdAt);
  onTransactionCommit(db, () => advanceAnchor(db, seq, eventHash));

  return {
    event_id: eventId,
    incident_id: incidentId,
    event_type: eventType,
    from_state: fromState,
    to_state: toState,
    actor_role: actorRole,
    actor_name: actorName,
    payload,
    prev_hash: prevHash,
    event_hash: eventHash,
    created_at: createdAt,
  };
  });
}

/**
 * Independently verify the entire SHA-256 hash chain across audit_events.
 */
export function verifyAuditChain(db) {
  const rows = db.prepare('SELECT * FROM audit_events ORDER BY seq ASC').iterate();
  const totalEvents = () => db.prepare('SELECT count(*) AS n FROM audit_events').get().n;
  let expectedPrev = 'GENESIS';
  let count = 0;
  for (const row of rows) {
    count++;
    if (row.seq !== count) return { valid:false,total_events:totalEvents(),broken_at_seq:row.seq,reason:`Non-contiguous audit sequence at row ${count}` };
    if (row.prev_hash !== expectedPrev) {
      return {
        valid: false,
        total_events: totalEvents(),
        broken_at_seq: row.seq,
        reason: `Broken prev_hash link at seq ${row.seq}: expected ${expectedPrev}, got ${row.prev_hash}`,
      };
    }
    const recomputed = computeAuditHash({
      prevHash: row.prev_hash,
      eventId: row.event_id,
      incidentId: row.incident_id,
      eventType: row.event_type,
      fromState: row.from_state,
      toState: row.to_state,
      actorRole: row.actor_role,
      actorName: row.actor_name,
      payloadJson: row.payload_json,
      createdAt: row.created_at,
    });
    if (row.event_hash !== recomputed) {
      return {
        valid: false,
        total_events: totalEvents(),
        broken_at_seq: row.seq,
        reason: `Hash mismatch at seq ${row.seq}: content tampered or corrupted`,
      };
    }
    if (isKeyed(db) && !validAuditMac(db, row)) {
      return { valid: false, total_events: totalEvents(), broken_at_seq: row.seq, reason: `Keyed provenance MAC invalid at seq ${row.seq}` };
    }
    expectedPrev = row.event_hash;
  }
  const anchor = checkAnchor(db, count, expectedPrev, seq => db.prepare('SELECT event_hash FROM audit_events WHERE seq=?').get(seq)?.event_hash);
  if (!anchor.valid) return { valid: false, total_events: count, reason: anchor.reason };
  return {
    valid: true,
    total_events: count,
    head_hash: expectedPrev,
    verified_at: new Date().toISOString(),
  };
}

export function verifyAuditHistory(db) {
  const stateById = new Map();
  const incidents = new Map(db.prepare('SELECT id,state FROM incidents').all().map(r=>[r.id,r.state]));
  for (const row of db.prepare('SELECT seq,incident_id,event_type,from_state,to_state,created_at FROM audit_events ORDER BY seq').iterate()) {
    const fail = reason => ({valid:false,broken_at_seq:row.seq,reason});
    if (typeof row.created_at !== 'string' || !Number.isFinite(Date.parse(row.created_at)) || new Date(Date.parse(row.created_at)).toISOString()!==row.created_at) return fail('Invalid audit timestamp');
    if (row.incident_id === null) {
      if (row.from_state !== null || row.to_state !== null) return fail('Global event includes incident states');
      continue;
    }
    if (!incidents.has(row.incident_id)) return fail('Unknown incident in audit history');
    const previous=stateById.get(row.incident_id);
    if (previous === undefined) {
      if (row.event_type !== 'INCIDENT_CREATED' || row.from_state !== null || row.to_state !== 'REPORTED') return fail('Missing incident creation anchor');
    } else if (row.event_type === 'INCIDENT_CREATED' || row.from_state !== previous || (row.to_state !== previous && !canTransition(previous,row.to_state))) return fail('Illegal or discontinuous audit transition');
    stateById.set(row.incident_id,row.to_state);
  }
  for (const [id,state] of incidents) if (stateById.get(id)!==state) return {valid:false,reason:`Persisted incident state mismatches replay: ${id}`};
  return {valid:true,total_incidents:incidents.size};
}

export function safeJsonParse(raw, fallback = null) {
  if (raw === null || raw === undefined) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function nextIncidentCode(db) {
  const rows = db.prepare('SELECT code FROM incidents').iterate();
  let maxNum = 1000;
  for (const row of rows) {
    const match = String(row.code || '').match(/(\d+)$/);
    if (match) {
      const n = Number(match[1]);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  return `INC-${maxNum + 1}`;
}

/**
 * Recompute station status & bay availability summary after bay changes.
 */
export function refreshStationStatus(db, stationId, nowIso = new Date().toISOString()) {
  const bays = db.prepare('SELECT status FROM bays WHERE station_id = ?').all(stationId);
  if (!bays.length) return;
  const lockedOrDown = bays.filter((b) => ['UNAVAILABLE', 'LOCKED_SAFETY'].includes(b.status)).length;
  const status = lockedOrDown === bays.length ? 'OFFLINE' : lockedOrDown > 0 ? 'DEGRADED' : 'ONLINE';
  db.prepare('UPDATE stations SET status = ?, updated_at = ? WHERE id = ?').run(status, nowIso, stationId);
}

export function withVerificationInsertPermit(db, operation) {
  verificationInsertPermits.set(db, (verificationInsertPermits.get(db) || 0) + 1);
  try { return operation(); }
  finally {
    const remaining = (verificationInsertPermits.get(db) || 1) - 1;
    if (remaining > 0) verificationInsertPermits.set(db, remaining);
    else verificationInsertPermits.delete(db);
  }
}
