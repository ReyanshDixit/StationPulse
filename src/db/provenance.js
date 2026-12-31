import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { CONFIG } from '../config.js';
import { assertOutsidePublicPath } from '../shared/local-path-policy.js';

const keys = new WeakMap();
const keyFiles = new WeakMap();
const anchorSeen = new WeakSet();

export function loadProvenanceKey(file) {
  if (!file) return null;
  assertOutsidePublicPath(file, CONFIG.PUBLIC_DIR, 'Provenance key file');
  const filePath = path.resolve(file);
  const before = fs.lstatSync(filePath);
  if (!before.isFile() || before.nlink !== 1 || before.size > 256) throw new Error('Invalid provenance key file.');
  if (typeof process.getuid === 'function' && (before.uid !== process.getuid() || ![0o600, 0o400].includes(before.mode & 0o777))) {
    throw new Error('Provenance key file must be owner-only (0600).');
  }
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) throw new Error('Invalid provenance key file.');
    const text = fs.readFileSync(fd, 'utf8').trim();
    if (!/^[a-f0-9]{64}$/.test(text)) throw new Error('Provenance key file must contain 32 random bytes as hex.');
    return Buffer.from(text, 'hex');
  } finally { fs.closeSync(fd); }
}

export function attachProvenanceKey(db, key, keyFile = null) {
  if (key) { keys.set(db, key); if (keyFile) keyFiles.set(db, path.resolve(keyFile)); }
}
export function markAnchorExpected(db) { anchorSeen.add(db); }
export function provenanceKey(db) { return keys.get(db) || null; }
export function isKeyed(db) { return keys.has(db); }

function canonical(domain, fields) {
  const parts = [Buffer.from(domain)];
  for (const field of fields) {
    const text = field === null || field === undefined ? '' : String(field);
    const type = field === null || field === undefined ? 'n' : typeof field === 'number' ? 'd' : 's';
    parts.push(Buffer.from(`${type}:${Buffer.byteLength(text)}:${text}`));
  }
  return Buffer.concat(parts);
}
function mac(key, domain, fields) {
  return crypto.createHmac('sha256', key).update(canonical(domain, fields)).digest('hex');
}
function equal(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.length === b.length &&
    crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export function verificationMac(db, row) {
  const key = keys.get(db);
  if (!key) return null;
  return mac(key, 'sp1:verification:', [
    row.id, row.incident_id, row.station_id, row.bay_ids_json, row.health_ok,
    row.charge_cycle_ok, row.soh_ok, row.voltage_v, row.current_a, row.temp_c,
    row.result, row.failure_reasons_json ?? null, row.performed_by_role,
    row.performed_by_name, row.note ?? null, row.is_simulated,
    row.verification_mode || 'AUTO', row.observed_at, row.expires_at,
  ]);
}
export function validVerificationMac(db, row) {
  const key = keys.get(db);
  if (!key) return true;
  return equal(row.provenance_mac, verificationMac(db, row));
}

export function auditMac(db, row) {
  const key = keys.get(db);
  if (!key) return null;
  return mac(key, 'sp1:audit:', [
    row.seq, row.event_id, row.incident_id, row.event_type, row.from_state,
    row.to_state, row.actor_role, row.actor_name, row.payload_json,
    row.prev_hash, row.event_hash, row.created_at,
  ]);
}
export function validAuditMac(db, row) {
  const key = keys.get(db);
  if (!key) return true;
  return equal(row.event_mac, auditMac(db, row));
}

function anchorPath(db) {
  let name = '';
  try { name = db.prepare('PRAGMA database_list').get()?.file || ''; } catch {}
  if (name) return `${name}.anchor.json`;
  const keyFile = keyFiles.get(db);
  return keyFile ? `${keyFile}.anchor.json` : null;
}
function dbAnchorId(db) {
  let name = ':memory:';
  try { name = db.prepare('PRAGMA database_list').get()?.file || ':memory:'; } catch {}
  return crypto.createHash('sha256').update(path.resolve(name)).digest('hex');
}
function readAnchor(db) {
  const file = anchorPath(db);
  if (!file || !fs.existsSync(file)) return null;
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  const entry = parsed?.[dbAnchorId(db)];
  if (!entry) return null;
  const key = keys.get(db);
  const expected = mac(key, 'sp1:anchor:', [dbAnchorId(db), entry.seq, entry.head_hash]);
  if (!equal(entry.mac, expected)) throw new Error('Provenance anchor MAC invalid.');
  return entry;
}
export function checkAnchor(db, headSeq, headHash, hashAtSeq) {
  if (!keys.has(db) || !anchorPath(db)) return { valid: true };
  let anchor;
  try { anchor = readAnchor(db); } catch { return { valid: false, reason: 'Provenance anchor invalid' }; }
  if (!anchor) {
    return anchorSeen.has(db)
      ? { valid: false, reason: 'Provenance anchor missing for signed database' }
      : { valid: true };
  }
  anchorSeen.add(db);
  if (headSeq < anchor.seq) return { valid: false, reason: 'Audit history truncated below anchored head' };
  if (hashAtSeq(anchor.seq) !== anchor.head_hash) return { valid: false, reason: 'Audit history forked from anchored head' };
  return { valid: true };
}
export function advanceAnchor(db, seq, headHash) {
  const file = anchorPath(db);
  if (!file || !keys.has(db) || seq === 0) return;
  let parsed = {};
  if (fs.existsSync(file)) {
    try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { parsed = {}; }
  }
  anchorSeen.add(db);
  const id = dbAnchorId(db);
  if (parsed[id] && parsed[id].seq >= seq) return;
  parsed[id] = { seq, head_hash: headHash, mac: mac(keys.get(db), 'sp1:anchor:', [id, seq, headHash]) };
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(parsed)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  try { const dirFd = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); } } catch {}
  try { fs.chmodSync(file, 0o600); } catch {}
}
