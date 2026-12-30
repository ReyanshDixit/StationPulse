import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { CONFIG } from '../config.js';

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

export function initDatabase(dbPath = CONFIG.DB_PATH) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  const schemaSql = fs.readFileSync(CONFIG.SCHEMA_PATH, 'utf8');
  db.exec(schemaSql);
  return db;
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
    singletonDb.close();
    singletonDb = null;
  }
}

export function resetDatabaseFile(dbPath = CONFIG.DB_PATH) {
  if (singletonDb && dbPath === CONFIG.DB_PATH) {
    singletonDb.close();
    singletonDb = null;
  }
  if (dbPath !== ':memory:') {
    for (const suffix of ['', '-wal', '-shm']) {
      const target = `${dbPath}${suffix}`;
      if (fs.existsSync(target)) fs.unlinkSync(target);
    }
  }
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
  incidentId = null,
  eventType,
  fromState = null,
  toState = null,
  actorRole,
  actorName,
  payload = {},
  createdAt = new Date().toISOString(),
}) {
  const lastRow = db.prepare('SELECT event_hash FROM audit_events ORDER BY seq DESC LIMIT 1').get();
  const prevHash = lastRow ? lastRow.event_hash : 'GENESIS';
  const eventId = generateId('evt');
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

  db.prepare(`
    INSERT INTO audit_events
      (event_id, incident_id, event_type, from_state, to_state, actor_role, actor_name, payload_json, prev_hash, event_hash, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(eventId, incidentId, eventType, fromState, toState, actorRole, actorName, payloadJson, prevHash, eventHash, createdAt);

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
}

/**
 * Independently verify the entire SHA-256 hash chain across audit_events.
 */
export function verifyAuditChain(db) {
  const rows = db.prepare('SELECT * FROM audit_events ORDER BY seq ASC').all();
  let expectedPrev = 'GENESIS';
  for (const row of rows) {
    if (row.prev_hash !== expectedPrev) {
      return {
        valid: false,
        total_events: rows.length,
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
        total_events: rows.length,
        broken_at_seq: row.seq,
        reason: `Hash mismatch at seq ${row.seq}: content tampered or corrupted`,
      };
    }
    expectedPrev = row.event_hash;
  }
  return {
    valid: true,
    total_events: rows.length,
    head_hash: expectedPrev,
    verified_at: new Date().toISOString(),
  };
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
  const rows = db.prepare('SELECT code FROM incidents').all();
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
