/**
 * Triage Stream.
 * Reads station telemetry + approved check catalog, executes deterministic
 * hazard detection, produces likely causes, confidence, missing-info questions,
 * and safe non-invasive check recommendations.
 */

import { generateId, safeJsonParse } from '../../db/database.js';
import {
  detectHazards,
  validateRecommendedChecks,
  validateAgentTextSafety,
} from '../../domain/safety-gate.js';
import { generateStructuredOutput } from '../llm-adapter.js';
import { invokeTool } from '../tools.js';

function buildLikelyCauses({ category, telemetry, telemetryFresh, symptoms }) {
  const causes = [];
  const mainsV = telemetry?.mains_voltage_v;
  const packTemp = telemetry?.pack_temp_c;
  const errCode = telemetry?.error_code;
  const outCurrent = telemetry?.output_current_a;

  if (category === 'THERMAL_ALERT' || (Number.isFinite(packTemp) && packTemp > 45)) {
    causes.push({
      cause: 'Thermal stress or blocked airflow causing pack/charger overheating',
      confidence: 0.61,
      evidence: telemetry
        ? `Pack temp ${packTemp}°C (fresh: ${telemetryFresh})${errCode ? `, code ${errCode}` : ''}.`
        : 'Thermal symptom reported without fresh telemetry snapshot.',
    });
    causes.push({
      cause: 'Degraded cooling fan or internal junction overheating',
      confidence: 0.28,
      evidence: 'Requires technician inspection if vents are clear and hazard is present.',
    });
  } else if (category === 'POWER_OUTAGE' || mainsV === 0) {
    causes.push({
      cause: 'Utility grid outage or tripped station main MCB/RCCB',
      confidence: 0.68,
      evidence: telemetry
        ? `Mains voltage reads ${mainsV}V (fresh: ${telemetryFresh}).`
        : 'Power outage reported without telemetry feed.',
    });
    causes.push({
      cause: 'Upstream distribution phase imbalance or loose supply feed',
      confidence: 0.22,
      evidence: 'Check whether adjacent bays and kiosk display remain dark.',
    });
  } else if (category === 'CONNECTOR_ISSUE') {
    causes.push({
      cause: 'Loose or dusty external battery dock connector seating',
      confidence: 0.64,
      evidence: telemetry
        ? `Output ${telemetry.output_voltage_v}V / ${outCurrent}A${errCode ? `, ${errCode}` : ''}.`
        : 'Connector fault reported; awaiting visual external inspection.',
    });
    causes.push({
      cause: 'Pilot handshake pin timeout or single-pack BMS refusal',
      confidence: 0.26,
      evidence: `Symptoms: ${symptoms.length ? symptoms.join(', ') : 'intermittent docking'}.`,
    });
  } else if (category === 'BATTERY_NOT_CHARGING') {
    causes.push({
      cause: 'Faulty single battery pack BMS rejecting charge cycle',
      confidence: 0.48,
      evidence: telemetry
        ? `Output ${telemetry.output_voltage_v}V / ${outCurrent}A; isolate with known-good pack.`
        : 'Pack not charging; no fresh telemetry available.',
    });
    causes.push({
      cause: 'Charger CC/CV regulator droop or bay relay fault',
      confidence: 0.37,
      evidence: errCode ? `Telemetry reported ${errCode}.` : 'May require technician if known-good pack also fails.',
    });
  } else if (category === 'NETWORK_OFFLINE') {
    causes.push({
      cause: '4G/LTE gateway signal loss or temporary SIM outage',
      confidence: 0.72,
      evidence: telemetry
        ? `Network status: ${telemetry.network_status}, telemetry age fresh=${telemetryFresh}.`
        : 'No recent telemetry packets received from station gateway.',
    });
    causes.push({
      cause: 'Router power supply drop on telemetry rail',
      confidence: 0.18,
      evidence: 'Verify external router LEDs and adjacent bay power.',
    });
  } else {
    causes.push({
      cause: 'Single-bay charger fault or external connector interlock issue',
      confidence: 0.56,
      evidence: telemetry
        ? `Mains ${mainsV}V, output ${telemetry.output_voltage_v}V / ${outCurrent}A${errCode ? `, ${errCode}` : ''}.`
        : 'Charger fault reported with no telemetry available.',
    });
    causes.push({
      cause: 'Internal charger power stage failure requiring technician swap',
      confidence: 0.32,
      evidence: 'Escalate if approved non-invasive checks do not resolve.',
    });
  }

  return causes;
}

function computeConfidence({ category, telemetryFresh, hasTelemetry, safetyLock, partnerInfoCount }) {
  let score = 0.74;

  if (category === 'NETWORK_OFFLINE') score = 0.80;
  if (category === 'CONNECTOR_ISSUE') score = 0.82;
  if (category === 'BATTERY_NOT_CHARGING') score = 0.75;
  if (category === 'CHARGER_FAULT') score = 0.70;
  if (category === 'POWER_OUTAGE') score = 0.72;
  if (category === 'THERMAL_ALERT') score = 0.62;

  if (!hasTelemetry) {
    score -= 0.16;
  } else if (!telemetryFresh) {
    score -= 0.20;
  }

  if (partnerInfoCount > 0) {
    score += Math.min(0.10, partnerInfoCount * 0.05);
  }

  if (safetyLock) {
    score = Math.min(score, 0.48);
  }

  return Math.round(Math.max(0.25, Math.min(0.95, score)) * 100) / 100;
}

function buildMissingInfoQuestions({ safetyLock, category, telemetryFresh, hasPartnerInfo, affectedBays }) {
  const bayLabel = affectedBays.length ? affectedBays.join(', ') : 'affected bay';
  if (safetyLock) {
    return [
      `Confirm everyone is keeping >= 2m distance from ${bayLabel} and the distribution box.`,
      'Confirm whether smoke, sparks, or odor are actively increasing.',
    ];
  }

  if (hasPartnerInfo) {
    return [];
  }

  const questions = [];
  if (category === 'POWER_OUTAGE') {
    questions.push('Are adjacent bays and the main kiosk screen also dark?');
    questions.push('Through the viewing window, is the main MCB/RCCB lever UP or DOWN?');
  } else if (category === 'THERMAL_ALERT') {
    questions.push('Is there any burnt odor, smoke, or visibly swollen battery casing?');
    questions.push(`Are external vents around ${bayLabel} clear of obstruction?`);
  } else if (category === 'NETWORK_OFFLINE') {
    questions.push('What color are the external router Power, Signal, and Cloud LEDs?');
  } else {
    questions.push(`What color/blink pattern is shown on ${bayLabel} front status LED?`);
    questions.push('Are adjacent bays charging normally right now?');
  }

  if (!telemetryFresh) {
    questions.push('Telemetry is stale or missing — confirm current bay display status visually.');
  }

  return questions;
}

const TRIAGE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'likely_causes', 'confidence', 'missing_info_questions', 'recommended_check_ids'],
  properties: {
    summary: { type: 'string', minLength: 5, maxLength: 800 },
    likely_causes: {
      type: 'array',
      maxItems: 5,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['cause', 'confidence', 'evidence'],
        properties: {
          cause: { type: 'string', minLength: 3, maxLength: 300 },
          confidence: { type: 'number', minimum: 0, maximum: 1 },
          evidence: { type: 'string', minLength: 3, maxLength: 400 },
        },
      },
    },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    missing_info_questions: { type: 'array', maxItems: 6, items: { type: 'string', minLength: 3, maxLength: 240 } },
    recommended_check_ids: { type: 'array', maxItems: 6, items: { type: 'string', minLength: 3, maxLength: 60 } },
  },
};

export async function runTriageStream(db, incident, { agentRunId = generateId('run') } = {}) {
  const startMs = Date.now();
  const createdAt = new Date(startMs).toISOString();
  const affectedBays = safeJsonParse(incident.affected_bay_ids_json, []);
  const symptoms = safeJsonParse(incident.symptoms_json, []);

  // Pre-insert agent_runs row so tool_invocations.agent_run_id satisfies FK constraint
  db.prepare(`
    INSERT INTO agent_runs (
      id, incident_id, stream, engine, confidence, summary,
      structured_output_json, safety_verdict_json, duration_ms, created_at
    ) VALUES (?, ?, 'triage', 'deterministic-fallback', NULL, 'Running triage stream...', '{}', '{}', 0, ?)
  `).run(agentRunId, incident.id, createdAt);

  // Gather partner-supplied info evidence to refine triage
  const partnerInfoRows = db
    .prepare(
      `SELECT summary, payload_json FROM evidence
       WHERE incident_id = ? AND type = 'PARTNER_INFO'
       ORDER BY created_at DESC LIMIT 5`
    )
    .all(incident.id);
  const partnerInfoText = partnerInfoRows
    .map((r) => `${r.summary} ${r.payload_json || ''}`)
    .join(' ');

  // Step 1: Read telemetry via bounded tool
  const telToolRes = invokeTool(db, {
    toolName: 'read_station_telemetry',
    input: {
      station_id: incident.station_id,
      ...(affectedBays[0] ? { bay_id: affectedBays[0] } : {}),
    },
    incidentId: incident.id,
    agentRunId,
  });

  const telemetryData = telToolRes.ok ? telToolRes.output : null;
  const telemetry = telemetryData?.telemetry || null;
  const telemetryFresh = Boolean(telemetryData?.fresh);
  const telemetryAgeMinutes = telemetryData?.age_minutes ?? null;

  // Step 2: Fetch approved non-invasive checks via bounded tool
  const checksToolRes = invokeTool(db, {
    toolName: 'get_approved_checks',
    input: { category: incident.category },
    incidentId: incident.id,
    agentRunId,
  });
  const catalogChecks = checksToolRes.ok ? checksToolRes.output.checks : [];

  // Step 3: Run deterministic Safety Gate outside LLM
  const combinedText = `${incident.title} \n ${incident.description} \n ${partnerInfoText}`;
  const safetyResult = detectHazards({
    text: combinedText,
    symptoms,
    telemetry,
  });

  const buildFallback = () => {
    const likelyCauses = buildLikelyCauses({
      category: incident.category,
      telemetry,
      telemetryFresh,
      symptoms,
    });
    const confidence = computeConfidence({
      category: incident.category,
      telemetryFresh,
      hasTelemetry: Boolean(telemetry),
      safetyLock: safetyResult.safetyLock,
      partnerInfoCount: partnerInfoRows.length,
    });
    const missingInfoQuestions = buildMissingInfoQuestions({
      safetyLock: safetyResult.safetyLock,
      category: incident.category,
      telemetryFresh,
      hasPartnerInfo: partnerInfoRows.length > 0,
      affectedBays,
    });

    const candidateCheckIds = safetyResult.safetyLock
      ? []
      : catalogChecks.slice(0, 4).map((c) => c.id);

    const summary = safetyResult.safetyLock
      ? `Safety lock triggered (${safetyResult.flags.map((f) => f.code).join(', ')}). Non-invasive partner checks blocked; escalating immediately for human review.`
      : `Triaged ${incident.category} on ${affectedBays.join(', ') || incident.station_id} (telemetry fresh=${telemetryFresh}, confidence=${confidence.toFixed(2)}). Queued ${candidateCheckIds.length} approved non-invasive check(s).`;

    return {
      summary,
      likely_causes: likelyCauses,
      confidence,
      missing_info_questions: missingInfoQuestions,
      recommended_check_ids: candidateCheckIds,
    };
  };

  const llmRes = await generateStructuredOutput({
    stream: 'triage',
    prompt: 'Analyze the EV swap station fault report and telemetry. Select ONLY check IDs from approved_checks.',
    input: {
      incident_code: incident.code,
      category: incident.category,
      title: incident.title,
      description: incident.description,
      symptoms,
      telemetry,
      telemetry_fresh: telemetryFresh,
      safety_flags: safetyResult.flags,
      approved_checks: catalogChecks.map((c) => ({ id: c.id, title: c.title })),
    },
    fallbackBuilder: buildFallback,
    outputSchema: TRIAGE_OUTPUT_SCHEMA,
  });

  // Strictly enforce allowlist and safety lock even after LLM output
  const checkValidation = validateRecommendedChecks(llmRes.data.recommended_check_ids);
  const safeCheckIds = safetyResult.safetyLock ? [] : checkValidation.approvedIds;
  const textSafety = validateAgentTextSafety(llmRes.data.summary);

  const structuredOutput = {
    likely_causes: llmRes.data.likely_causes,
    confidence: llmRes.data.confidence,
    missing_info_questions: llmRes.data.missing_info_questions,
    recommended_check_ids: safeCheckIds,
    rejected_check_ids: checkValidation.rejectedIds,
    telemetry_fresh: telemetryFresh,
    telemetry_age_minutes: telemetryAgeMinutes,
    telemetry_id: telemetry?.id || null,
  };

  const safetyVerdict = {
    safe: !safetyResult.safetyLock && textSafety.safe && checkValidation.valid,
    flags: safetyResult.flags,
    safety_lock: safetyResult.safetyLock,
    text_violations: textSafety.violations,
    check_validation_ok: checkValidation.valid,
    gate: safetyResult.safetyLock ? 'BLOCK_GUIDED_CHECKS_ESCALATE' : 'PASS',
  };

  const durationMs = Date.now() - startMs;

  db.prepare(`
    UPDATE agent_runs
    SET engine = ?,
        confidence = ?,
        summary = ?,
        structured_output_json = ?,
        safety_verdict_json = ?,
        duration_ms = ?
    WHERE id = ?
  `).run(
    llmRes.engine,
    structuredOutput.confidence,
    llmRes.data.summary,
    JSON.stringify(structuredOutput),
    JSON.stringify(safetyVerdict),
    durationMs,
    agentRunId
  );

  const agentRun = {
    id: agentRunId,
    incident_id: incident.id,
    stream: 'triage',
    engine: llmRes.engine,
    confidence: structuredOutput.confidence,
    summary: llmRes.data.summary,
    structured_output: structuredOutput,
    safety_verdict: safetyVerdict,
    duration_ms: durationMs,
    created_at: createdAt,
  };

  return {
    agent_run: agentRun,
    output: structuredOutput,
    safety_result: safetyResult,
    telemetry_result: telemetryData,
    engine: llmRes.engine,
  };
}
