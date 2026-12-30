import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  INCIDENT_STATES,
  TERMINAL_STATES,
  ACTIVE_STATES,
  ALLOWED_TRANSITIONS,
  canTransition,
  assertTransition,
} from '../src/shared/state-machine.js';
import {
  initDatabase,
  appendAuditEvent,
  verifyAuditChain,
} from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';

describe('Incident State Machine', () => {
  test('ACTIVE_STATES and TERMINAL_STATES cleanly partition INCIDENT_STATES', () => {
    assert.ok(TERMINAL_STATES.has('CLOSED'));
    assert.equal(TERMINAL_STATES.size, 1);
    assert.equal(ACTIVE_STATES.size + TERMINAL_STATES.size, INCIDENT_STATES.length);
    for (const state of INCIDENT_STATES) {
      const inActive = ACTIVE_STATES.has(state);
      const inTerminal = TERMINAL_STATES.has(state);
      assert.notEqual(inActive, inTerminal, `State ${state} must be in exactly one partition`);
    }
  });

  test('accepts valid forward transitions across guided, escalation, and repair paths', () => {
    const validSequences = [
      ['REPORTED', 'TRIAGING', 'GUIDED_CHECKS', 'VERIFYING', 'VERIFIED', 'CLOSED'],
      ['REPORTED', 'TRIAGING', 'NEEDS_INFO', 'TRIAGING', 'GUIDED_CHECKS', 'AWAITING_REPAIR', 'IN_REPAIR', 'VERIFYING', 'VERIFIED', 'CLOSED'],
      ['REPORTED', 'ESCALATED', 'TECH_ASSIGNED', 'IN_REPAIR', 'VERIFYING', 'VERIFIED', 'CLOSED'],
      ['GUIDED_CHECKS', 'ESCALATED', 'AWAITING_REPAIR', 'VERIFYING', 'IN_REPAIR', 'ESCALATED'],
      ['VERIFIED', 'IN_REPAIR', 'VERIFYING', 'VERIFIED', 'CLOSED'],
    ];

    for (const seq of validSequences) {
      for (let i = 0; i < seq.length - 1; i++) {
        const from = seq[i];
        const to = seq[i + 1];
        assert.equal(canTransition(from, to), true, `Expected ${from} -> ${to} to be allowed`);
        assert.equal(assertTransition(from, to), true);
      }
    }
  });

  test('enforces terminal CLOSED immutability', () => {
    assert.deepEqual(ALLOWED_TRANSITIONS.CLOSED, []);
    for (const target of INCIDENT_STATES) {
      assert.equal(canTransition('CLOSED', target), false, `CLOSED -> ${target} must be rejected`);
      assert.throws(
        () => assertTransition('CLOSED', target, 'reopen attempt'),
        (err) => {
          assert.equal(err.code, 'TERMINAL_STATE');
          assert.equal(err.statusCode, 409);
          return true;
        }
      );
    }
  });

  test('rejects invalid jumps straight to CLOSED or skipping verification', () => {
    const invalidJumps = [
      ['REPORTED', 'CLOSED'],
      ['TRIAGING', 'CLOSED'],
      ['NEEDS_INFO', 'CLOSED'],
      ['GUIDED_CHECKS', 'CLOSED'],
      ['ESCALATED', 'CLOSED'],
      ['TECH_ASSIGNED', 'CLOSED'],
      ['IN_REPAIR', 'CLOSED'],
      ['AWAITING_REPAIR', 'CLOSED'],
      ['VERIFYING', 'CLOSED'],
      ['REPORTED', 'VERIFIED'],
      ['GUIDED_CHECKS', 'VERIFIED'],
      ['ESCALATED', 'VERIFIED'],
    ];

    for (const [from, to] of invalidJumps) {
      assert.equal(canTransition(from, to), false, `Expected ${from} -> ${to} to be invalid`);
      assert.throws(
        () => assertTransition(from, to, 'skip attempt'),
        (err) => {
          assert.equal(err.code, 'INVALID_TRANSITION');
          assert.equal(err.statusCode, 409);
          assert.equal(err.details.fromState, from);
          assert.equal(err.details.toState, to);
          assert.ok(Array.isArray(err.details.allowed));
          return true;
        }
      );
    }
  });

  test('rejects unknown source or target states with INVALID_STATE', () => {
    assert.throws(
      () => assertTransition('UNKNOWN_SRC', 'TRIAGING'),
      (err) => err.code === 'INVALID_STATE' && err.statusCode === 400
    );
    assert.throws(
      () => assertTransition('REPORTED', 'UNKNOWN_DST'),
      (err) => err.code === 'INVALID_STATE' && err.statusCode === 400
    );
  });
});

describe('Append-Only Audit Trail & SHA-256 Hash Chain', () => {
  function createSeededMemoryDb() {
    const db = initDatabase(':memory:');
    seedDatabase(db);
    return db;
  }

  test('SQLite triggers block UPDATE and DELETE on audit_events', () => {
    const db = createSeededMemoryDb();
    try {
      const before = db.prepare('SELECT COUNT(*) AS count FROM audit_events').get().count;
      assert.ok(before > 0);

      assert.throws(
        () => db.prepare("UPDATE audit_events SET event_type = 'TAMPERED' WHERE seq = 1").run(),
        /append-only|UPDATE is prohibited/i
      );

      assert.throws(
        () => db.prepare('DELETE FROM audit_events WHERE seq = 1').run(),
        /append-only|DELETE is prohibited/i
      );

      const after = db.prepare('SELECT COUNT(*) AS count FROM audit_events').get().count;
      assert.equal(after, before);
      const first = db.prepare('SELECT event_type FROM audit_events WHERE seq = 1').get();
      assert.notEqual(first.event_type, 'TAMPERED');
    } finally {
      db.close();
    }
  });

  test('verifyAuditChain passes on seeded and newly appended events', () => {
    const db = createSeededMemoryDb();
    try {
      const initialCheck = verifyAuditChain(db);
      assert.equal(initialCheck.valid, true);
      assert.ok(initialCheck.total_events >= 10);

      const appended = appendAuditEvent(db, {
        incidentId: 'inc_seed_1001',
        eventType: 'TEST_APPEND',
        fromState: 'GUIDED_CHECKS',
        toState: 'GUIDED_CHECKS',
        actorRole: 'partner',
        actorName: 'Test Operator',
        payload: { ok: true },
      });

      assert.equal(appended.prev_hash, initialCheck.head_hash);

      const afterCheck = verifyAuditChain(db);
      assert.equal(afterCheck.valid, true);
      assert.equal(afterCheck.total_events, initialCheck.total_events + 1);
      assert.equal(afterCheck.head_hash, appended.event_hash);
    } finally {
      db.close();
    }
  });

  test('verifyAuditChain detects forged row inserted with broken prev_hash', () => {
    const db = createSeededMemoryDb();
    try {
      const before = db.prepare('SELECT COUNT(*) AS count FROM audit_events').get().count;
      db.exec('DROP TRIGGER trg_audit_events_valid_append');
      db.prepare(`
        INSERT INTO audit_events
          (event_id, incident_id, event_type, from_state, to_state, actor_role, actor_name, payload_json, prev_hash, event_hash, created_at)
        VALUES
          ('evt_forged_bad_prev', 'inc_seed_1001', 'FORGED_EVENT', NULL, NULL, 'system', 'Attacker', '{}', 'BAD_PREV_HASH', 'BAD_EVENT_HASH', ?)
      `).run(new Date().toISOString());

      const check = verifyAuditChain(db);
      assert.equal(check.valid, false);
      assert.equal(check.total_events, before + 1);
      assert.ok(check.broken_at_seq > 0);
      assert.match(check.reason, /prev_hash/i);
    } finally {
      db.close();
    }
  });

  test('verifyAuditChain detects forged row with valid prev_hash but mismatched event_hash', () => {
    const db = createSeededMemoryDb();
    try {
      const head = verifyAuditChain(db);
      db.exec('DROP TRIGGER trg_audit_events_valid_append');
      db.prepare(`
        INSERT INTO audit_events
          (event_id, incident_id, event_type, from_state, to_state, actor_role, actor_name, payload_json, prev_hash, event_hash, created_at)
        VALUES
          ('evt_forged_bad_hash', 'inc_seed_1001', 'FORGED_EVENT', NULL, NULL, 'system', 'Attacker', '{"tampered":true}', ?, '0000000000000000deadbeef', ?)
      `).run(head.head_hash, new Date().toISOString());

      const check = verifyAuditChain(db);
      assert.equal(check.valid, false);
      assert.match(check.reason, /hash mismatch/i);
    } finally {
      db.close();
    }
  });
});
