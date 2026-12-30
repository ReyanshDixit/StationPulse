/**
 * Deterministic Verification & Closure Gates.
 * Strictly executed OUTSIDE any LLM. Prevents closing any incident unless
 * all 7 independent predicates pass.
 */

import { CONFIG } from '../config.js';
import { HUMAN_ROLES } from '../shared/schemas.js';

const FUTURE_SKEW_TOLERANCE_MS = 60 * 1000;

function isTruthyFlag(val) {
  return val === 1 || val === true;
}

function round1(val) {
  return Math.round(val * 10) / 10;
}

function evaluateTechnicalCheckFields(check) {
  const reasons = [];

  if (!isTruthyFlag(check.health_ok)) {
    reasons.push('Health check flag is not OK.');
  }
  if (!isTruthyFlag(check.charge_cycle_ok)) {
    reasons.push('Charge cycle check flag is not OK.');
  }
  if (!isTruthyFlag(check.soh_ok)) {
    reasons.push('Battery SOH check flag is not OK.');
  }
  if (check.result !== 'PASS') {
    reasons.push(`Verification result is ${JSON.stringify(check.result)} (expected PASS).`);
  }

  const voltage = Number(check.voltage_v);
  if (!Number.isFinite(voltage) || voltage < CONFIG.MIN_PASSING_CHARGE_VOLTAGE_V) {
    reasons.push(
      `Charge voltage ${Number.isFinite(voltage) ? voltage.toFixed(1) : check.voltage_v}V below minimum ${CONFIG.MIN_PASSING_CHARGE_VOLTAGE_V.toFixed(1)}V.`
    );
  }

  const current = Number(check.current_a);
  if (!Number.isFinite(current) || current < CONFIG.MIN_PASSING_CHARGE_CURRENT_A) {
    reasons.push(
      `Charge current ${Number.isFinite(current) ? current.toFixed(1) : check.current_a}A below minimum ${CONFIG.MIN_PASSING_CHARGE_CURRENT_A.toFixed(1)}A.`
    );
  }

  const temp = Number(check.temp_c);
  if (!Number.isFinite(temp) || temp > CONFIG.MAX_SAFE_TEMP_C) {
    reasons.push(
      `Temperature ${Number.isFinite(temp) ? temp.toFixed(1) : check.temp_c}°C exceeds maximum safe ${CONFIG.MAX_SAFE_TEMP_C.toFixed(1)}°C.`
    );
  }

  return reasons;
}

/**
 * Evaluate a single verification_checks record for technical pass, freshness,
 * and optional minimum observed_at ordering relative to repair.
 */
export function evaluateVerificationCheckRecord(
  check,
  {
    nowMs = Date.now(),
    maxAgeMs = CONFIG.MAX_VERIFICATION_CHECK_AGE_MS,
    minObservedAfterIso = null,
  } = {}
) {
  if (!check || typeof check !== 'object') {
    return {
      passed: false,
      fresh: false,
      reasons: ['No verification check record provided.'],
      age_minutes: Infinity,
    };
  }

  const reasons = evaluateTechnicalCheckFields(check);

  const observedMs = Date.parse(check.observed_at);
  let fresh = false;
  let ageMinutes = Infinity;

  if (!Number.isFinite(observedMs)) {
    reasons.push('Verification check has an invalid observed_at timestamp.');
  } else {
    const ageMs = nowMs - observedMs;
    ageMinutes = round1(ageMs / 60000);

    if (ageMs < -FUTURE_SKEW_TOLERANCE_MS) {
      fresh = false;
      reasons.push(
        `Verification check timestamp is too far in the future (${Math.abs(ageMinutes)} min ahead).`
      );
    } else if (ageMs > maxAgeMs) {
      fresh = false;
      const maxMin = round1(maxAgeMs / 60000);
      reasons.push(
        `Verification check is stale (${ageMinutes} min old; exceeds ${maxMin} min freshness window).`
      );
    } else {
      fresh = true;
    }

    if (minObservedAfterIso) {
      const minMs = Date.parse(minObservedAfterIso);
      if (Number.isFinite(minMs) && observedMs <= minMs) {
        reasons.push(
          `Verification check (${check.observed_at}) is not newer than latest repair log (${minObservedAfterIso}).`
        );
      }
    }
  }

  const passed = reasons.length === 0;
  return {
    passed,
    fresh,
    reasons,
    age_minutes: ageMinutes,
  };
}

/**
 * Evaluate whether the incident passes the verification gate (e.g., VERIFYING -> VERIFIED).
 * Explicitly counts stale or pre-repair checks that are ignored.
 */
export function evaluateVerificationGate(
  db,
  incident,
  { nowMs = Date.now(), maxAgeMs = CONFIG.MAX_VERIFICATION_CHECK_AGE_MS } = {}
) {
  const latestRepair = db
    .prepare(
      `SELECT * FROM evidence
       WHERE incident_id = ? AND type = 'REPAIR_LOG'
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`
    )
    .get(incident.id);

  const allChecks = db
    .prepare(
      `SELECT * FROM verification_checks
       WHERE incident_id = ?
       ORDER BY observed_at DESC, rowid DESC`
    )
    .all(incident.id);

  if (allChecks.length === 0) {
    return {
      allowed: false,
      reasons: ['No verification check has been recorded for this incident.'],
      latest_check: null,
      is_fresh: false,
      stale_checks_ignored: 0,
    };
  }

  const repairMs = latestRepair ? Date.parse(latestRepair.created_at) : null;
  let staleChecksIgnored = 0;

  for (const chk of allChecks) {
    const obsMs = Date.parse(chk.observed_at);
    const isOld =
      !Number.isFinite(obsMs) ||
      nowMs - obsMs > maxAgeMs ||
      nowMs - obsMs < -FUTURE_SKEW_TOLERANCE_MS;
    const predatesRepair =
      repairMs !== null && Number.isFinite(repairMs) && Number.isFinite(obsMs) && obsMs <= repairMs;
    if (isOld || predatesRepair) {
      staleChecksIgnored += 1;
    }
  }

  const latestCheck = allChecks[0];
  const recordEval = evaluateVerificationCheckRecord(latestCheck, {
    nowMs,
    maxAgeMs,
    minObservedAfterIso: latestRepair ? latestRepair.created_at : null,
  });

  const allowed = recordEval.passed && recordEval.fresh;
  const reasons = [...recordEval.reasons];
  if (!allowed && staleChecksIgnored > 0) {
    reasons.push(
      `Ignored ${staleChecksIgnored} stale or pre-repair verification check(s).`
    );
  }

  return {
    allowed,
    reasons,
    latest_check: latestCheck,
    is_fresh: recordEval.fresh,
    stale_checks_ignored: staleChecksIgnored,
  };
}

/**
 * Evaluate all 7 strict closure predicates outside any LLM.
 */
export function evaluateClosureGate(
  db,
  incident,
  { nowMs = Date.now(), maxAgeMs = CONFIG.MAX_VERIFICATION_CHECK_AGE_MS } = {}
) {
  const latestRepair = db
    .prepare(
      `SELECT * FROM evidence
       WHERE incident_id = ? AND type = 'REPAIR_LOG'
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`
    )
    .get(incident.id);

  const latestCheck = db
    .prepare(
      `SELECT * FROM verification_checks
       WHERE incident_id = ?
       ORDER BY observed_at DESC, rowid DESC
       LIMIT 1`
    )
    .get(incident.id);

  const latestConfirmation = db
    .prepare(
      `SELECT * FROM human_confirmations
       WHERE incident_id = ?
       ORDER BY confirmed_at DESC, rowid DESC
       LIMIT 1`
    )
    .get(incident.id);

  const reasons = [];

  // 1. verification_present
  const verificationPresent = Boolean(latestCheck);
  if (!verificationPresent) {
    reasons.push('No post-repair verification check present.');
  }

  // 2. verification_passed (technical fields)
  let verificationPassed = false;
  if (latestCheck) {
    const techReasons = evaluateTechnicalCheckFields(latestCheck);
    verificationPassed = techReasons.length === 0;
    for (const r of techReasons) {
      reasons.push(r);
    }
  }

  // 3. verification_fresh
  let verificationFresh = false;
  let checkObservedMs = NaN;
  if (latestCheck) {
    checkObservedMs = Date.parse(latestCheck.observed_at);
    if (!Number.isFinite(checkObservedMs)) {
      reasons.push('Latest verification check has an invalid observed_at timestamp.');
    } else {
      const ageMs = nowMs - checkObservedMs;
      const ageMin = round1(ageMs / 60000);
      if (ageMs < -FUTURE_SKEW_TOLERANCE_MS) {
        reasons.push(
          `Latest verification check timestamp is in the future (${Math.abs(ageMin)} min ahead).`
        );
      } else if (ageMs > maxAgeMs) {
        const maxMin = round1(maxAgeMs / 60000);
        reasons.push(
          `Latest verification check is stale (${ageMin} min old; exceeds ${maxMin} min freshness limit).`
        );
      } else {
        verificationFresh = true;
      }
    }
  }

  // 4. verification_newer_than_repair
  let verificationNewerThanRepair = false;
  if (latestCheck && Number.isFinite(checkObservedMs)) {
    if (!latestRepair) {
      verificationNewerThanRepair = true;
    } else {
      const repairMs = Date.parse(latestRepair.created_at);
      if (Number.isFinite(repairMs) && checkObservedMs > repairMs) {
        verificationNewerThanRepair = true;
      } else {
        reasons.push(
          `Latest verification check (${latestCheck.observed_at}) predates or equals latest repair log (${latestRepair.created_at}).`
        );
      }
    }
  }

  // 5. no_safety_lock
  let noSafetyLock = true;
  if (isTruthyFlag(incident.safety_locked)) {
    const latestSafetyLock = db
      .prepare(
        `SELECT * FROM evidence
         WHERE incident_id = ? AND type = 'SAFETY_LOCK'
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(incident.id);

    const lockTimestamp = latestSafetyLock ? latestSafetyLock.created_at : incident.created_at;
    const lockMs = Date.parse(lockTimestamp);

    const techRepairAfterLock = db
      .prepare(
        `SELECT * FROM evidence
         WHERE incident_id = ? AND type = 'REPAIR_LOG' AND actor_role = 'technician'
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(incident.id);

    const techRepairMs = techRepairAfterLock ? Date.parse(techRepairAfterLock.created_at) : NaN;
    const hasPostLockTechRepair =
      Number.isFinite(techRepairMs) && Number.isFinite(lockMs) && techRepairMs > lockMs;
    const hasPostLockFreshPass =
      verificationPassed &&
      verificationFresh &&
      Number.isFinite(checkObservedMs) &&
      Number.isFinite(lockMs) &&
      checkObservedMs > lockMs &&
      hasPostLockTechRepair &&
      checkObservedMs > techRepairMs;

    if (!hasPostLockFreshPass) {
      noSafetyLock = false;
      reasons.push(
        `Safety lock is active since ${lockTimestamp}; requires a technician REPAIR_LOG and a newer fresh passing verification check after the safety lock timestamp.`
      );
    }
  }

  // 6. state_ready_to_close
  const stateReadyToClose = incident.state === 'VERIFIED';
  if (!stateReadyToClose) {
    reasons.push(
      `Incident state is ${incident.state} (must be VERIFIED before closure).`
    );
  }

  // 7. human_confirmation_approved
  let humanConfirmationApproved = false;
  if (!latestConfirmation) {
    reasons.push('Missing human closure confirmation (APPROVE with attestation required).');
  } else {
    const confRoleOk = HUMAN_ROLES.includes(latestConfirmation.role);
    const confDecisionOk = latestConfirmation.decision === 'APPROVE';
    const confAttestationOk = isTruthyFlag(latestConfirmation.attestation);
    const confMs = Date.parse(latestConfirmation.confirmed_at);
    const confAfterCheck =
      verificationPresent &&
      Number.isFinite(checkObservedMs) &&
      Number.isFinite(confMs) &&
      confMs >= checkObservedMs;

    if (!confRoleOk) {
      reasons.push(
        `Confirmation role "${latestConfirmation.role}" is not an authorized human role.`
      );
    }
    if (!confDecisionOk) {
      reasons.push(
        `Latest human confirmation decision is "${latestConfirmation.decision}" (APPROVE required).`
      );
    }
    if (!confAttestationOk) {
      reasons.push('Human confirmation attestation checkbox is not confirmed.');
    }
    if (verificationPresent && !confAfterCheck) {
      reasons.push(
        `Human confirmation (${latestConfirmation.confirmed_at}) predates latest verification check (${latestCheck.observed_at}).`
      );
    }

    humanConfirmationApproved =
      confRoleOk && confDecisionOk && confAttestationOk && confAfterCheck;
  }

  const checks = {
    verification_present: verificationPresent,
    verification_passed: verificationPassed,
    verification_fresh: verificationFresh,
    verification_newer_than_repair: verificationNewerThanRepair,
    no_safety_lock: noSafetyLock,
    state_ready_to_close: stateReadyToClose,
    human_confirmation_approved: humanConfirmationApproved,
  };

  const allowed = Object.values(checks).every(Boolean);

  return {
    allowed,
    reasons,
    checks,
    latest_check: latestCheck || null,
    latest_confirmation: latestConfirmation || null,
  };
}
