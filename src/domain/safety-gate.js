/**
 * Deterministic Safety Gate & Escalation Policy.
 * All hazard detection, check allowlist validation, invasive-instruction blocking,
 * and escalation decisions execute strictly OUTSIDE any LLM.
 */

import { CONFIG } from '../config.js';
import {
  APPROVED_CHECK_MAP,
  HAZARD_PATTERNS,
  INVASIVE_INSTRUCTION_PATTERNS,
} from '../shared/catalog.js';

const TELEMETRY_SENSITIVE_CATEGORIES = new Set([
  'POWER_OUTAGE',
  'THERMAL_ALERT',
  'CHARGER_FAULT',
]);

/**
 * Scan free text, reported symptoms, and telemetry thresholds for safety hazards.
 *
 * Returns:
 *   { hasHazard: boolean, safetyLock: boolean, flags: [{ code, severity, message }] }
 */
export function detectHazards({ text = '', symptoms = [], telemetry = null } = {}) {
  const flags = [];
  const seenCodes = new Set();

  const addFlag = (code, severity, message) => {
    if (seenCodes.has(code)) return;
    seenCodes.add(code);
    flags.push({ code, severity, message });
  };

  const parts = [];
  if (typeof text === 'string' && text.trim()) {
    parts.push(text);
  }
  if (Array.isArray(symptoms)) {
    for (const s of symptoms) {
      if (typeof s === 'string' && s.trim()) {
        parts.push(s.replaceAll('_', ' '));
      }
    }
  }
  const combined = parts.join(' \n ');

  const NEGATED_HAZARD_LIST = /\b(?:no|without|zero)\s+(?:visible\s+|any\s+)?(?:(?:[\w-]+\s*(?:,\s*(?:or\s+|and\s+)?|\s+or\s+|\s+and\s+)){0,3})$/i;

  if (combined.length > 0) {
    for (const pattern of HAZARD_PATTERNS) {
      const globalRegex = new RegExp(
        pattern.regex.source,
        pattern.regex.flags.includes('g') ? pattern.regex.flags : `${pattern.regex.flags}g`
      );
      let triggered = false;
      for (const match of combined.matchAll(globalRegex)) {
        const idx = match.index ?? 0;
        const prefix = combined.slice(Math.max(0, idx - 48), idx);
        if (NEGATED_HAZARD_LIST.test(prefix)) {
          continue;
        }
        triggered = true;
        break;
      }
      if (triggered) {
        addFlag(pattern.code, 'CRITICAL', pattern.message);
      }
    }
  }

  if (telemetry && typeof telemetry === 'object') {
    const packTemp = Number(telemetry.pack_temp_c);
    if (Number.isFinite(packTemp) && packTemp > CONFIG.MAX_SAFE_TEMP_C) {
      addFlag(
        'HIGH_TEMP_SPIKE',
        'CRITICAL',
        `Simulated pack temperature ${packTemp.toFixed(1)}°C exceeds ${CONFIG.MAX_SAFE_TEMP_C.toFixed(1)}°C safe limit.`
      );
    }

    const mainsVoltage = telemetry.mains_voltage_v;
    if (mainsVoltage !== null && mainsVoltage !== undefined) {
      const mv = Number(mainsVoltage);
      if (Number.isFinite(mv)) {
        if (mv === 0) {
          addFlag(
            'POWER_OUTAGE_MAINS_ZERO',
            'HIGH',
            'Mains voltage reads 0V — station-wide or feed power outage detected.'
          );
        } else if (mv > 0 && mv < CONFIG.MIN_SAFE_VOLTAGE_V) {
          addFlag(
            'LOW_MAINS_VOLTAGE',
            'CRITICAL',
            `Mains voltage sag ${mv.toFixed(1)}V below ${CONFIG.MIN_SAFE_VOLTAGE_V.toFixed(1)}V threshold.`
          );
        } else if (mv > CONFIG.MAX_SAFE_VOLTAGE_V) {
          addFlag(
            'OVER_VOLTAGE',
            'CRITICAL',
            `Mains over-voltage ${mv.toFixed(1)}V exceeds ${CONFIG.MAX_SAFE_VOLTAGE_V.toFixed(1)}V safe limit.`
          );
        }
      }
    }
  }

  const safetyLock = flags.some((f) => f.severity === 'CRITICAL');
  return {
    hasHazard: flags.length > 0,
    safetyLock,
    flags,
  };
}

/**
 * Validate that every recommended check ID exists in APPROVED_CHECK_MAP.
 */
export function validateRecommendedChecks(checkIds) {
  if (!Array.isArray(checkIds)) {
    return {
      valid: false,
      approvedIds: [],
      rejectedIds: [],
      reasons: ['Recommended checks must be an array of approved check IDs.'],
    };
  }

  const approvedIds = [];
  const rejectedIds = [];
  const reasons = [];
  const seenApproved = new Set();

  for (const id of checkIds) {
    if (typeof id !== 'string' || !APPROVED_CHECK_MAP[id]) {
      const label = String(id);
      rejectedIds.push(id);
      reasons.push(`Check ID "${label}" is not in the approved non-invasive check catalog.`);
    } else if (!seenApproved.has(id)) {
      seenApproved.add(id);
      approvedIds.push(id);
    }
  }

  return {
    valid: rejectedIds.length === 0,
    approvedIds,
    rejectedIds,
    reasons,
  };
}

const DIRECT_NEGATION_PREFIX = /\b(?:do not|don't|never|must not|avoid|please do not)\s+$/i;

/**
 * Reject any agent-generated text that instructs invasive or unsafe hardware actions.
 * Directly negated safety warnings (e.g. "Do not open the enclosure") are permitted.
 */
export function validateAgentTextSafety(text) {
  const input = typeof text === 'string' ? text : '';
  const violations = [];

  for (const pattern of INVASIVE_INSTRUCTION_PATTERNS) {
    const globalRegex = new RegExp(pattern.regex.source, pattern.regex.flags.includes('g') ? pattern.regex.flags : `${pattern.regex.flags}g`);
    for (const match of input.matchAll(globalRegex)) {
      const idx = match.index ?? 0;
      const prefix = input.slice(Math.max(0, idx - 24), idx);
      if (DIRECT_NEGATION_PREFIX.test(prefix)) {
        continue;
      }
      violations.push({
        code: pattern.code,
        match: match[0],
      });
    }
  }

  return {
    safe: violations.length === 0,
    violations,
  };
}

/**
 * Deterministic escalation policy.
 * Enforces escalation for:
 *  - critical safety hazards / safety locks
 *  - low mains voltage / non-outage hardware hazard flags
 *  - agent confidence < CONFIG.MIN_AGENT_CONFIDENCE
 *  - failed guided checks >= CONFIG.MAX_FAILED_GUIDED_CHECKS
 *  - failed verification checks >= CONFIG.MAX_FAILED_VERIFICATIONS
 *  - stale telemetry when diagnosing power/thermal/charger faults with uncertainty
 *  - power outage persisting > 10 minutes
 */
export function shouldEscalate({
  confidence = 1,
  failedChecksCount = 0,
  failedVerificationsCount = 0,
  safetyResult = null,
  telemetryFresh = true,
  category = null,
  telemetryAgeMinutes = null,
  powerOutageMinutes = null,
} = {}) {
  const reasons = [];
  let priority = 'P3_STANDARD';

  const upgradePriority = (next) => {
    const rank = { P3_STANDARD: 1, P2_URGENT: 2, P1_SAFETY: 3 };
    if ((rank[next] || 0) > (rank[priority] || 0)) {
      priority = next;
    }
  };

  // 1. Safety hazards & lock flags
  const flags = Array.isArray(safetyResult?.flags) ? safetyResult.flags : [];
  const criticalFlags = flags.filter((f) => f.severity === 'CRITICAL');
  const hasPowerOutageZero = flags.some((f) => f.code === 'POWER_OUTAGE_MAINS_ZERO');
  const hasNonOutageHighHazard = flags.some(
    (f) => f.severity === 'HIGH' && f.code !== 'POWER_OUTAGE_MAINS_ZERO'
  );

  if (safetyResult?.safetyLock || criticalFlags.length > 0) {
    const codes = criticalFlags.map((f) => f.code).join(', ') || 'SAFETY_LOCK';
    reasons.push(`Critical safety hazard detected (${codes}); guided checks blocked.`);
    upgradePriority('P1_SAFETY');
  } else if (hasNonOutageHighHazard) {
    const codes = flags
      .filter((f) => f.severity === 'HIGH' && f.code !== 'POWER_OUTAGE_MAINS_ZERO')
      .map((f) => f.code)
      .join(', ');
    reasons.push(`High-severity electrical hazard flag detected (${codes}).`);
    upgradePriority('P2_URGENT');
  } else if (safetyResult?.hasHazard && !hasPowerOutageZero) {
    const codes = flags.map((f) => f.code).join(', ') || 'HAZARD';
    reasons.push(`Safety hazard detected (${codes}).`);
    upgradePriority('P2_URGENT');
  }

  // 2. Low agent confidence
  const conf = confidence === null || confidence === undefined ? null : Number(confidence);
  if (conf !== null && Number.isFinite(conf) && conf < CONFIG.MIN_AGENT_CONFIDENCE) {
    reasons.push(
      `Agent confidence (${conf.toFixed(2)}) is below threshold (${CONFIG.MIN_AGENT_CONFIDENCE.toFixed(2)}).`
    );
    upgradePriority('P2_URGENT');
  }

  // 3. Repeated failed guided checks
  if (Number(failedChecksCount) >= CONFIG.MAX_FAILED_GUIDED_CHECKS) {
    reasons.push(
      `Failed guided checks (${failedChecksCount}) reached escalation limit (${CONFIG.MAX_FAILED_GUIDED_CHECKS}).`
    );
    upgradePriority('P2_URGENT');
  }

  // 4. Repeated failed verification checks
  if (Number(failedVerificationsCount) >= CONFIG.MAX_FAILED_VERIFICATIONS) {
    reasons.push(
      `Failed verification checks (${failedVerificationsCount}) reached escalation limit (${CONFIG.MAX_FAILED_VERIFICATIONS}).`
    );
    upgradePriority('P2_URGENT');
  }

  // 5. Stale telemetry on power/thermal/charger fault with uncertainty
  const uncertain = conf === null || (Number.isFinite(conf) && conf < 0.75);
  if (
    telemetryFresh === false &&
    TELEMETRY_SENSITIVE_CATEGORIES.has(category) &&
    uncertain
  ) {
    const ageNote =
      telemetryAgeMinutes !== null && telemetryAgeMinutes !== undefined
        ? ` (${telemetryAgeMinutes} min old)`
        : '';
    reasons.push(
      `Stale telemetry${ageNote} while diagnosing ${category} with uncertain confidence.`
    );
    upgradePriority('P2_URGENT');
  }

  // 6. Extended power outage (> 10 minutes)
  const isOutageContext = category === 'POWER_OUTAGE' || hasPowerOutageZero;
  const effectiveOutageMinutes =
    powerOutageMinutes !== null && powerOutageMinutes !== undefined
      ? Number(powerOutageMinutes)
      : hasPowerOutageZero && telemetryAgeMinutes !== null && telemetryAgeMinutes !== undefined
        ? Number(telemetryAgeMinutes)
        : null;

  if (
    isOutageContext &&
    effectiveOutageMinutes !== null &&
    Number.isFinite(effectiveOutageMinutes) &&
    effectiveOutageMinutes > 10
  ) {
    reasons.push(
      `Power outage has persisted for ${effectiveOutageMinutes} min (> 10 min SLA threshold).`
    );
    upgradePriority('P2_URGENT');
  }

  return {
    escalate: reasons.length > 0,
    reasons,
    priority,
  };
}
