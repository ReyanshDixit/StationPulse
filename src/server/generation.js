import fs from 'node:fs';
import path from 'node:path';
import { initDatabase, verifyAuditChain, verifyAuditHistory } from '../db/database.js';
import { seedDatabase } from '../db/seed.js';
import { perimeterError } from './perimeter.js';

const GENERATION_PREFIX = 'stationpulse-generation-';
const MAX_GENERATIONS = 16;

function ownedFile(db, dbPath) {
  if (!dbPath || dbPath === ':memory:' || typeof db.location !== 'function') return null;
  try {
    const location = db.location();
    if (!location) return null;
    const canonical = fs.realpathSync(dbPath);
    if (fs.realpathSync(location) !== canonical || !fs.statSync(canonical).isFile()) return null;
    return canonical;
  } catch { return null; }
}

export function createGenerationManager({ db, dbPath, onGenerationChange }) {
  let current = db;
  const originalFile = ownedFile(db, dbPath);
  const base = originalFile ? path.dirname(originalFile) : null;
  let retired = null;
  let count = 0;
  let closed = false;

  function rotate(captured, activeRequests) {
    if (!base) throw perimeterError(409, 'RESET_REQUIRES_NEW_GENERATION', 'Use a new isolated simulation database; injected or in-memory databases cannot rotate.');
    if (captured !== current || activeRequests !== 1 || retired || captured.isTransaction) {
      throw perimeterError(409, 'RESET_BUSY', 'Wait for active requests before starting a new generation.');
    }
    const prior = verifyAuditChain(captured);
    if (!prior.valid || !verifyAuditHistory(captured).valid) {
      throw perimeterError(409, 'RESET_AUDIT_INVALID', 'Existing audit history cannot be verified. Preserve it and start a separate simulation database.');
    }
    let next;
    try {
      const existing = fs.readdirSync(base, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name.startsWith(GENERATION_PREFIX)).length;
      if (count >= MAX_GENERATIONS || existing >= MAX_GENERATIONS) {
        throw perimeterError(409, 'RESET_GENERATION_LIMIT', 'Generation retention limit reached; preserve existing history before starting another database.');
      }
      const directory = fs.mkdtempSync(path.join(base, GENERATION_PREFIX));
      fs.chmodSync(directory, 0o700);
      const file = path.join(directory, 'stationpulse.db');
      next = initDatabase(file);
      fs.chmodSync(file, 0o600);
      seedDatabase(next);
      const chain = verifyAuditChain(next);
      const semantic = verifyAuditHistory(next);
      if (!chain.valid || !semantic.valid) throw new Error('Generation failed validation');
      onGenerationChange?.(next);
      retired = captured;
      current = next;
      count++;
      return {
        generation_id: path.basename(directory),
        previous_audit_head: prior.head_hash,
        audit_chain: { valid: true, hash_valid: true, semantic_history: semantic, total_events: chain.total_events, head_hash: chain.head_hash },
        history_preserved: true,
        mode: 'simulation',
      };
    } catch (err) {
      if (next && next !== current) { try { next.close(); } catch {} }
      if (err?.code === 'RESET_GENERATION_LIMIT') throw err;
      throw perimeterError(409, 'RESET_REQUIRES_NEW_GENERATION', 'A safe new generation could not be created. Existing history was retained.');
    }
  }

  function release(captured) {
    if (retired !== captured) return;
    try { retired.close(); } finally { retired = null; }
  }

  return {
    current: () => current,
    rotate,
    release,
    closeOwned() {
      if (!originalFile) return false;
      if (!closed) { current.close(); closed = true; }
      return true;
    },
  };
}
