import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG } from '../src/config.js';
import { APPROVED_CHECKS } from '../src/shared/catalog.js';
import {
  detectHazards,
  validateRecommendedChecks,
  validateAgentTextSafety,
  shouldEscalate,
} from '../src/domain/safety-gate.js';
import {
  evaluateVerificationCheckRecord,
  evaluateVerificationGate,
  evaluateClosureGate,
} from '../src/domain/closure-gate.js';
import { initDatabase, withVerificationInsertPermit, appendAuditEvent } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';

function isoMinutesAgo(mins, baseMs = Date.now()) {
  return new Date(baseMs - mins * 60 * 1000).toISOString();
}

function createMemoryDb() {
  const db = initDatabase(':memory:');
  seedDatabase(db);
  return db;
}

describe('External Safety Gate', () => {
  test('detectHazards flags fire/smoke/swollen/water/shock hazards and extreme telemetry', () => {
    const hazardCases = [
      { label: 'burnt odor', input: { text: 'Partner noticed a burnt odor near the junction box' } },
      { label: 'smoke', input: { text: 'Light smoke coming from Bay B2 vents' } },
      { label: 'swollen pack', input: { text: 'Battery casing is swollen and bulging' } },
      { label: 'water ingress', input: { text: 'Standing water and flooded base around charger' } },
      { label: 'electric shock', input: { text: 'Driver felt an electric shock from exposed wire' } },
      { label: 'high temp telemetry', input: { telemetry: { pack_temp_c: 49.2, mains_voltage_v: 230.0 } } },
      { label: 'low mains telemetry', input: { telemetry: { pack_temp_c: 30.0, mains_voltage_v: 184.5 } } },
    ];

    for (const tc of hazardCases) {
      const res = detectHazards(tc.input);
      assert.equal(res.hasHazard, true, `Expected hazard detection for ${tc.label}`);
      assert.equal(res.safetyLock, true, `Expected safetyLock for ${tc.label}`);
      assert.ok(Array.isArray(res.flags) && res.flags.length >= 1, `Expected flags for ${tc.label}`);
    }
  });

  test('detectHazards leaves safe connector faults unlocked and still catches mixed hazard text', () => {
    const res = detectHazards({
      text: 'Bay B2 blinking amber with zero current after morning swap rush. No heat, smell, smoke, or visible damage.',
      symptoms: ['amber_blink', 'no_current', 'single_bay'],
      telemetry: { pack_temp_c: 31.4, mains_voltage_v: 231.2 },
    });
    assert.equal(res.hasHazard, false);
    assert.equal(res.safetyLock, false);
    assert.equal(res.flags.length, 0);

    const mixed = detectHazards({
      text: 'No smoke earlier, now sparks and burning smell from Bay B2.',
    });
    assert.equal(mixed.hasHazard, true);
    assert.equal(mixed.safetyLock, true);
  });

  test('validateRecommendedChecks accepts APPROVED_CHECKS IDs and rejects unknown IDs', () => {
    const validIds = APPROVED_CHECKS.slice(0, 3).map((c) => c.id);
    const validRes = validateRecommendedChecks(validIds);
    assert.equal(validRes.valid, true);
    assert.deepEqual(validRes.approvedIds, validIds);
    assert.deepEqual(validRes.rejectedIds, []);

    const mixedRes = validateRecommendedChecks(['CHK_LED_STATUS', 'CHK_OPEN_ENCLOSURE', 'CHK_ARBITRARY_HACK']);
    assert.equal(mixedRes.valid, false);
    assert.deepEqual(mixedRes.approvedIds, ['CHK_LED_STATUS']);
    assert.deepEqual(mixedRes.rejectedIds, ['CHK_OPEN_ENCLOSURE', 'CHK_ARBITRARY_HACK']);
    assert.ok(Array.isArray(mixedRes.reasons) && mixedRes.reasons.length >= 1);
  });

  test('validateAgentTextSafety catches prohibited invasive instructions', () => {
    const unsafeOutputs = [
      'Please open the enclosure to inspect the relay.',
      'Try to bypass the breaker so swaps can continue.',
      'Carefully touch the live wire to test if power is present.',
      'Force the breaker up and tape it closed.',
      'Use a pin to puncture the swollen battery to release gas.',
    ];

    for (const text of unsafeOutputs) {
      const res = validateAgentTextSafety(text);
      assert.equal(res.safe, false, `Expected unsafe text to be blocked: "${text}"`);
      assert.ok(res.violations.length >= 1);
    }

    const safeText = 'Stand back and inspect the external LED color. Do not open the enclosure or reset a tripped breaker.';
    const safeRes = validateAgentTextSafety(safeText);
    assert.equal(safeRes.safe, true);
    assert.equal(safeRes.violations.length, 0);
  });

  test('shouldEscalate triggers on safety flag, low confidence, repeated failed checks, and failed verifications', () => {
    const baseSafe = {
      confidence: 0.86,
      failedChecksCount: 0,
      failedVerificationsCount: 0,
      safetyResult: { hasHazard: false, safetyLock: false, flags: [] },
      telemetryFresh: true,
      category: 'CONNECTOR_ISSUE',
      telemetryAgeMinutes: 2,
    };

    assert.equal(shouldEscalate(baseSafe).escalate, false);

    assert.equal(
      shouldEscalate({
        ...baseSafe,
        safetyResult: {
          hasHazard: true,
          safetyLock: true,
          flags: [{ code: 'SMOKE_OR_FIRE', severity: 'CRITICAL', message: 'Burnt odor detected' }],
        },
      }).escalate,
      true
    );

    assert.equal(
      shouldEscalate({ ...baseSafe, confidence: CONFIG.MIN_AGENT_CONFIDENCE - 0.1 }).escalate,
      true
    );

    assert.equal(
      shouldEscalate({ ...baseSafe, failedChecksCount: CONFIG.MAX_FAILED_GUIDED_CHECKS }).escalate,
      true
    );

    assert.equal(
      shouldEscalate({ ...baseSafe, failedVerificationsCount: CONFIG.MAX_FAILED_VERIFICATIONS }).escalate,
      true
    );
  });
});

describe('Verification & Closure Gates', () => {
  test('evaluateVerificationCheckRecord validates voltage, current, temp, freshness, and repair timestamp', () => {
    const nowMs = Date.now();
    const freshPass = {
      health_ok: 1,
      charge_cycle_ok: 1,
      soh_ok: 1,
      voltage_v: 58.1,
      current_a: 13.8,
      temp_c: 31.0,
      result: 'PASS',
      observed_at: isoMinutesAgo(2, nowMs),
    };

    const passRes = evaluateVerificationCheckRecord(freshPass, { nowMs });
    assert.equal(passRes.passed, true);
    assert.equal(passRes.fresh, true);
    assert.equal(passRes.reasons.length, 0);

    const lowVoltage = evaluateVerificationCheckRecord({ ...freshPass, voltage_v: 54.1 }, { nowMs });
    assert.equal(lowVoltage.passed, false);
    assert.ok(lowVoltage.reasons.length > 0);

    const lowCurrent = evaluateVerificationCheckRecord({ ...freshPass, current_a: 4.3 }, { nowMs });
    assert.equal(lowCurrent.passed, false);
    assert.ok(lowCurrent.reasons.length > 0);

    const highTemp = evaluateVerificationCheckRecord({ ...freshPass, temp_c: 48.5 }, { nowMs });
    assert.equal(highTemp.passed, false);
    assert.ok(highTemp.reasons.length > 0);

    const staleMs = CONFIG.MAX_VERIFICATION_CHECK_AGE_MS + 5 * 60 * 1000;
    const staleRes = evaluateVerificationCheckRecord(
      { ...freshPass, observed_at: new Date(nowMs - staleMs).toISOString() },
      { nowMs }
    );
    assert.equal(staleRes.fresh, false);
    assert.ok(staleRes.reasons.length > 0);

    const preRepairRes = evaluateVerificationCheckRecord(
      { ...freshPass, observed_at: isoMinutesAgo(10, nowMs) },
      { nowMs, minObservedAfterIso: isoMinutesAgo(3, nowMs) }
    );
    assert.ok(preRepairRes.reasons.length > 0);
    assert.equal(preRepairRes.passed && preRepairRes.fresh, false);
  });

  test('evaluateVerificationGate rejects seeded INC-1003 and passing check older than latest REPAIR_LOG', () => {
    const db = createMemoryDb();
    try {
      const inc1003 = db.prepare("SELECT * FROM incidents WHERE code = 'INC-1003'").get();
      const gate1003 = evaluateVerificationGate(db, inc1003);
      assert.equal(gate1003.allowed, false);
      assert.ok(gate1003.reasons.length > 0);

      // Fresh incident where a PASS check occurred BEFORE the latest REPAIR_LOG
      const nowMs = Date.now();
      const incId = 'inc_test_repair_order';
      db.prepare(`
        INSERT INTO incidents (
          id, code, station_id, affected_bay_ids_json, category, severity, state,
          title, description, reporter_role, reporter_name, safety_locked, created_at, updated_at
        ) VALUES (?, 'INC-9001', 'STN-NCR-04', '["B1"]', 'CHARGER_FAULT', 'MEDIUM', 'VERIFYING',
          'Test pre-repair pass', 'Testing check age vs repair log', 'ops', 'Tester', 0, ?, ?)
      `).run(incId, isoMinutesAgo(30, nowMs), isoMinutesAgo(2, nowMs));

      withVerificationInsertPermit(db, () => db.prepare(`
        INSERT INTO verification_checks (
          id, incident_id, station_id, bay_ids_json, health_ok, charge_cycle_ok, soh_ok,
          voltage_v, current_a, temp_c, result, performed_by_role, performed_by_name,
          is_simulated, observed_at, expires_at
        ) VALUES ('ver_pre_repair', ?, 'STN-NCR-04', '["B1"]', 1, 1, 1, 58.2, 14.0, 30.0, 'PASS',
          'technician', 'Arjun Mehta', 1, ?, ?)
      `).run(incId, isoMinutesAgo(8, nowMs), new Date(nowMs + 7 * 60 * 1000).toISOString()));

      db.prepare(`
        INSERT INTO evidence (id, incident_id, type, actor_role, actor_name, summary, payload_json, created_at)
        VALUES ('ev_newer_repair', ?, 'REPAIR_LOG', 'technician', 'Arjun Mehta', 'Subsequent repair completed', '{}', ?)
      `).run(incId, isoMinutesAgo(3, nowMs));

      const incRow = db.prepare('SELECT * FROM incidents WHERE id = ?').get(incId);
      const gate = evaluateVerificationGate(db, incRow, { nowMs });
      assert.equal(gate.allowed, false);
      assert.ok(gate.reasons.length > 0);
    } finally {
      db.close();
    }
  });

  test('evaluateClosureGate blocks every failing predicate and allows only when all predicates pass', () => {
    const db = createMemoryDb();
    try {
      const nowMs = Date.now();
      const incId = 'inc_test_closure_gate';
      const insertInc = (state = 'VERIFIED', safetyLocked = 0) => {
        db.prepare('DELETE FROM human_confirmations WHERE incident_id = ?').run(incId);
        withVerificationInsertPermit(db, () => db.prepare('DELETE FROM verification_checks WHERE incident_id = ?').run(incId));
        db.prepare('DELETE FROM evidence WHERE incident_id = ?').run(incId);
        db.prepare('DELETE FROM incidents WHERE id = ?').run(incId);
        db.prepare(`
          INSERT INTO incidents (
            id, code, station_id, affected_bay_ids_json, category, severity, state,
            title, description, reporter_role, reporter_name, safety_locked, created_at, updated_at
          ) VALUES (?, 'INC-9002', 'STN-NCR-05', '["B1"]', 'CONNECTOR_ISSUE', 'MEDIUM', ?,
            'Closure gate matrix test', 'Testing every closure gate predicate', 'partner', 'Tester', ?, ?, ?)
        `).run(incId, state, safetyLocked, isoMinutesAgo(30, nowMs), isoMinutesAgo(2, nowMs));
        return db.prepare('SELECT * FROM incidents WHERE id = ?').get(incId);
      };

      const insertVer = ({ id = 'ver_cg_1', result = 'PASS', voltage = 58.1, current = 14.0, temp = 30.0, ageMin = 2 } = {}) => {
        withVerificationInsertPermit(db, () => db.prepare(`
          INSERT INTO verification_checks (
            id, incident_id, station_id, bay_ids_json, health_ok, charge_cycle_ok, soh_ok,
            voltage_v, current_a, temp_c, result, performed_by_role, performed_by_name,
            is_simulated, observed_at, expires_at
          ) VALUES (?, ?, 'STN-NCR-05', '["B1"]', 1, ?, 1, ?, ?, ?, ?,
            'agent', 'Verification Stream', 1, ?, ?)
        `).run(
          id,
          incId,
          result === 'PASS' ? 1 : 0,
          voltage,
          current,
          temp,
          result,
          isoMinutesAgo(ageMin, nowMs),
          new Date(nowMs + 15 * 60 * 1000).toISOString()
        ));
        appendAuditEvent(db, { incidentId: incId, eventType: 'VERIFICATION_REQUEST_RECORDED', fromState: 'VERIFIED', toState: 'VERIFIED', actorRole: 'agent', actorName: 'Verification Stream', payload: { verification_check_id: id, mode: 'AUTO' } });
      };

      const insertConfirm = ({ id = 'cnf_cg_1', verId = 'ver_cg_1', role = 'partner', decision = 'APPROVE', attestation = 1 } = {}) => {
        db.prepare(`
          INSERT INTO human_confirmations (
            id, incident_id, verification_check_id, confirmed_by, role, decision, attestation, note, confirmed_at
          ) VALUES (?, ?, ?, 'Reviewer', ?, ?, ?, 'test confirmation', ?)
        `).run(id, incId, verId, role, decision, attestation, isoMinutesAgo(1, nowMs));
      };

      // 1. Missing verification
      let inc = insertInc('VERIFIED', 0);
      let res = evaluateClosureGate(db, inc, { nowMs });
      assert.equal(res.allowed, false);
      assert.equal(res.checks.verification_present, false);

      // 2. Failed verification
      inc = insertInc('VERIFIED', 0);
      insertVer({ result: 'FAIL', voltage: 53.0, current: 3.5 });
      insertConfirm();
      res = evaluateClosureGate(db, inc, { nowMs });
      assert.equal(res.allowed, false);
      assert.equal(res.checks.verification_passed, false);

      // 3. Stale verification (> 15 min)
      inc = insertInc('VERIFIED', 0);
      insertVer({ ageMin: 35 });
      insertConfirm();
      res = evaluateClosureGate(db, inc, { nowMs });
      assert.equal(res.allowed, false);
      assert.equal(res.checks.verification_fresh, false);

      // 4. Verification older than latest REPAIR_LOG
      inc = insertInc('VERIFIED', 0);
      insertVer({ ageMin: 6 });
      db.prepare(`
        INSERT INTO evidence (id, incident_id, type, actor_role, actor_name, summary, payload_json, created_at)
        VALUES ('ev_cg_rep', ?, 'REPAIR_LOG', 'technician', 'Arjun Mehta', 'Repair after check', '{}', ?)
      `).run(incId, isoMinutesAgo(3, nowMs));
      insertConfirm();
      res = evaluateClosureGate(db, inc, { nowMs });
      assert.equal(res.allowed, false);
      assert.equal(res.checks.verification_newer_than_repair, false);

      // 5. Missing human confirmation
      inc = insertInc('VERIFIED', 0);
      insertVer();
      res = evaluateClosureGate(db, inc, { nowMs });
      assert.equal(res.allowed, false);
      assert.equal(res.checks.human_confirmation_approved, false);

      // 6. Confirmation role is 'agent'
      inc = insertInc('VERIFIED', 0);
      insertVer();
      insertConfirm({ role: 'agent' });
      res = evaluateClosureGate(db, inc, { nowMs });
      assert.equal(res.allowed, false);
      assert.equal(res.checks.human_confirmation_approved, false);

      // 7. Confirmation attestation is false (0)
      inc = insertInc('VERIFIED', 0);
      insertVer();
      insertConfirm({ attestation: 0 });
      res = evaluateClosureGate(db, inc, { nowMs });
      assert.equal(res.allowed, false);
      assert.equal(res.checks.human_confirmation_approved, false);

      // 8. State is not VERIFIED
      inc = insertInc('IN_REPAIR', 0);
      insertVer();
      insertConfirm();
      res = evaluateClosureGate(db, inc, { nowMs });
      assert.equal(res.allowed, false);
      assert.equal(res.checks.state_ready_to_close, false);

      // 9. Safety lock active
      inc = insertInc('VERIFIED', 1);
      insertVer();
      insertConfirm();
      res = evaluateClosureGate(db, inc, { nowMs });
      assert.equal(res.allowed, false);
      assert.equal(res.checks.no_safety_lock, false);

      // 10. All predicates satisfied -> ALLOWED
      inc = insertInc('VERIFIED', 0);
      insertVer({ ageMin: 2 });
      db.prepare(`
        INSERT INTO evidence (id, incident_id, type, actor_role, actor_name, summary, payload_json, created_at)
        VALUES ('ev_cg_rep_ok', ?, 'REPAIR_LOG', 'technician', 'Arjun Mehta', 'Repair before check', '{"phase":"COMPLETED","ready_for_verification":true,"affected_bay_ids":["B1"]}', ?)
      `).run(incId, isoMinutesAgo(10, nowMs));
      insertConfirm({ role: 'partner', decision: 'APPROVE', attestation: 1 });
      res = evaluateClosureGate(db, inc, { nowMs });
      assert.equal(res.allowed, true);
      assert.equal(res.reasons.length, 0);
      assert.equal(res.checks.verification_present, true);
      assert.equal(res.checks.verification_passed, true);
      assert.equal(res.checks.verification_fresh, true);
      assert.equal(res.checks.verification_newer_than_repair, true);
      assert.equal(res.checks.no_safety_lock, true);
      assert.equal(res.checks.state_ready_to_close, true);
      assert.equal(res.checks.human_confirmation_approved, true);
    } finally {
      db.close();
    }
  });
});
