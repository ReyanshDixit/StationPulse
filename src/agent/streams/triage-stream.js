/**
 * Triage Stream.
 * Reads station telemetry + approved check catalog, executes deterministic
 * hazard detection, produces likely causes, confidence, missing-info questions,
 * and safe non-invasive check recommendations.
 */

import { generateId, safeJsonParse } from '../../db/database.js';
import {
  validateRecommendedChecks,
  validateAgentTextSafety,
} from '../../domain/safety-gate.js';
import { generateStructuredOutput } from '../llm-adapter.js';
import { invokeTool } from '../tools.js';
import { assertCurrentIncident, scopedStreamSafety, triageBasis, streamError } from './boundary.js';

function buildLikelyCauses({ category, telemetry, telemetryFresh, symptoms }) {
  const causes = [];
  const mainsV = telemetry?.mains_voltage_v;
  const packTemp = telemetry?.pack_temp_c;
  const errCode = telemetry?.error_code ? 'recorded simulated error' : null;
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
      evidence: 'Simulated adjacent bay and kiosk status may help distinguish the fault.',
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
      evidence: symptoms.length ? 'Reported symptoms are available for simulated review.' : 'Intermittent docking reported.',
    });
  } else if (category === 'BATTERY_NOT_CHARGING') {
    causes.push({
      cause: 'Faulty single battery pack BMS rejecting charge cycle',
      confidence: 0.48,
      evidence: telemetry
        ? `Simulated output ${telemetry.output_voltage_v}V / ${outCurrent}A.`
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
        ? `Network telemetry recorded, telemetry age fresh=${telemetryFresh}.`
        : 'No recent telemetry packets received from station gateway.',
    });
    causes.push({
      cause: 'Router power supply drop on telemetry rail',
      confidence: 0.18,
      evidence: 'Simulated router status and adjacent bay telemetry may clarify the fault.',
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
  if (safetyLock) {
    return [
      'Is a simulated safety escalation recorded?',
      'Are simulated smoke, sparks or odor still reported?',
    ];
  }

  if (hasPartnerInfo) {
    return [];
  }

  const questions = [];
  if (category === 'POWER_OUTAGE') {
    questions.push('Are adjacent bays and the main kiosk screen also dark?');
    questions.push('What simulated power status is recorded?');
  } else if (category === 'THERMAL_ALERT') {
    questions.push('Is there any burnt odor, smoke, or visibly swollen battery casing?');
    questions.push('What simulated vent status is recorded?');
  } else if (category === 'NETWORK_OFFLINE') {
    questions.push('What simulated router status is recorded?');
  } else {
    questions.push('What simulated bay status LED pattern is recorded?');
    questions.push('Are adjacent bays charging normally right now?');
  }

  if (!telemetryFresh) {
    questions.push('Telemetry is stale or missing — request a fresh simulated observation.');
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

export async function runTriageStream(db, incident, { agentRunId = generateId('run'), persist = true, requestId = null, logger = null } = {}) {
  assertCurrentIncident(db,incident,['TRIAGING']);
  const startMs = Date.now();
  const createdAt = new Date(startMs).toISOString();
  const basis=triageBasis(db,incident);
  const affectedBays = safeJsonParse(incident.affected_bay_ids_json, []);
  const symptoms = safeJsonParse(incident.symptoms_json, []);

  // Pre-insert agent_runs row so tool_invocations.agent_run_id satisfies FK constraint
  db.prepare(`
    INSERT INTO agent_runs (
      id, incident_id, stream, engine, confidence, summary,
      structured_output_json, safety_verdict_json, duration_ms, created_at
    ) VALUES (?, ?, 'triage', 'deterministic-fallback', NULL, 'Running triage stream...', '{}', '{}', 0, ?)
  `).run(agentRunId, incident.id, createdAt);

  try {
  // Gather partner-supplied info evidence to refine triage
  const partnerInfoRows = db
    .prepare(
      `SELECT summary, payload_json FROM evidence
       WHERE incident_id = ? AND type = 'PARTNER_INFO'
       ORDER BY created_at DESC LIMIT 5`
    )
    .all(incident.id);

  const telemetryReads=affectedBays.map(bay=>invokeTool(db,{
    toolName:'read_station_telemetry',input:{station_id:incident.station_id,bay_id:bay},
    incidentId:incident.id,agentRunId,requestId,
  }));
  const exactReads=telemetryReads.filter(result=>result.ok && result.output?.bay_matched && result.output?.telemetry?.is_simulated===1).map(result=>result.output);
  const telemetryData=exactReads[0] || null;
  const telemetry=telemetryData?.telemetry || null;
  const safetyResult=scopedStreamSafety(db,incident);
  const telemetryFresh=Boolean(affectedBays.length && exactReads.length===affectedBays.length && exactReads.every(result=>result.fresh) && safetyResult.fresh);
  const telemetryAgeMinutes=exactReads.length===affectedBays.length && exactReads.length && exactReads.every(result=>Number.isFinite(result.age_minutes))
    ? Math.max(...exactReads.map(result=>result.age_minutes)) : null;
  const checksToolRes=invokeTool(db,{
    toolName:'get_approved_checks',input:{category:incident.category},incidentId:incident.id,agentRunId,requestId,
  });
  const catalogChecks=checksToolRes.ok ? checksToolRes.output.checks : [];
  const guidanceAllowed=telemetryFresh && !safetyResult.safetyLock && checksToolRes.ok;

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

    const candidateCheckIds = !guidanceAllowed
      ? []
      : catalogChecks.slice(0, 4).map((c) => c.id);

    const summary = safetyResult.safetyLock
      ? 'Simulated safety lock triggered. Partner checks blocked; escalating for human review.'
      : `Triaged simulated ${incident.category} (telemetry fresh=${telemetryFresh}, confidence=${confidence.toFixed(2)}). Queued ${candidateCheckIds.length} approved non-invasive check(s).`;

    return {
      summary,
      likely_causes: likelyCauses,
      confidence,
      missing_info_questions: guidanceAllowed || safetyResult.safetyLock ? missingInfoQuestions : ['Fresh exact-scope simulated telemetry or approved catalog unavailable. Request human review.'],
      recommended_check_ids: candidateCheckIds,
    };
  };

  const readEvidence = tool => {
    const current = db.prepare('SELECT * FROM incidents WHERE id=?').get(incident.id);
    if (!guidanceAllowed || !current || JSON.stringify(current) !== JSON.stringify(incident) || triageBasis(db,current) !== basis) return null;
    assertCurrentIncident(db,incident,['TRIAGING']);
    const inputs = {
      read_station_telemetry: { station_id: incident.station_id, bay_id: affectedBays[0] },
      get_approved_checks: { category: incident.category },
      find_driver_alternatives: { origin_station_id: incident.station_id, min_charged_batteries: 1 },
    };
    if (!Object.hasOwn(inputs,tool)) return null;
    const observed = invokeTool(db,{toolName:tool,input:inputs[tool],incidentId:incident.id,agentRunId,requestId});
    const log = db.prepare('SELECT id,validation_ok FROM tool_invocations WHERE agent_run_id=? AND tool_name=? ORDER BY rowid DESC LIMIT 1').get(agentRunId,tool);
    if (!observed.ok || log?.validation_ok !== 1) return null;
    const out = observed.output;
    let evidence;
    if (tool === 'read_station_telemetry') {
      if (!out.fresh || !out.bay_matched || out.telemetry?.is_simulated !== 1) return null;
      const t = out.telemetry;
      evidence = { fresh: true, mains_v: t.mains_voltage_v, output_v: t.output_voltage_v, current_a: t.output_current_a, temp_c: t.pack_temp_c, error_present: Boolean(t.error_code) };
    } else if (tool === 'get_approved_checks') {
      evidence = { check_ids: buildFallback().recommended_check_ids.filter(id => out.check_ids.includes(id)) };
    } else if (tool === 'find_driver_alternatives') {
      evidence = { fresh_eligible_count: out.alternatives.filter(a => a.telemetry_fresh && a.recommended).length, ready_packs: out.top_recommendation?.ready_batteries_count ?? 0, eta_minutes: out.top_recommendation?.eta_minutes ?? null };
    }
    return {invocation_id:log.id,evidence};
  };

  const llmRes=await generateStructuredOutput({
      stream:'triage',
      input:{category:incident.category,telemetry_fresh:telemetryFresh},
      fallbackBuilder:buildFallback,
      outputSchema:TRIAGE_OUTPUT_SCHEMA,
      readEvidence, requestId, logger,
  });
  const current=db.prepare('SELECT * FROM incidents WHERE id=?').get(incident.id);
  if(!current||JSON.stringify(current)!==JSON.stringify(incident)||triageBasis(db,current)!==basis) throw streamError('STALE_TRIAGE','Scoped incident evidence or freshness changed during triage.');
  assertCurrentIncident(db,incident,['TRIAGING']);

  const local=buildFallback();
  const checkValidation=validateRecommendedChecks(llmRes.data.recommended_check_ids);
  const applicable=new Set(catalogChecks.map(check=>check.id));
  const rejectedIds=[...checkValidation.rejectedIds,...checkValidation.approvedIds.filter(id=>!applicable.has(id))];
  const localSafeIds = local.recommended_check_ids.filter(id=>applicable.has(id));
  const priority = llmRes.model_trace?.prioritized_check_id;
  const safeCheckIds = guidanceAllowed
    ? localSafeIds.includes(priority) ? [priority,...localSafeIds.filter(id=>id!==priority)] : localSafeIds
    : [];
  const textSafety=validateAgentTextSafety(local.summary);

  const structuredOutput = {
    likely_causes: llmRes.data.likely_causes,
    confidence: local.confidence,
    missing_info_questions: local.missing_info_questions,
    recommended_check_ids: safeCheckIds,
    rejected_check_ids: rejectedIds,
    telemetry_fresh: telemetryFresh,
    telemetry_age_minutes: telemetryAgeMinutes,
    telemetry_id: telemetry?.id || null,
    ...(llmRes.model_trace ? {model_trace:llmRes.model_trace} : {}),
    ...(llmRes.fallback_reason ? {provider_fallback_reason:llmRes.fallback_reason} : {}),
    ...(typeof requestId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(requestId) ? {request_id:requestId} : {}),
  };

  const safetyVerdict = {
    safe: guidanceAllowed && textSafety.safe && rejectedIds.length===0,
    flags: safetyResult.flags,
    safety_lock: safetyResult.safetyLock,
    text_violations: textSafety.violations,
    check_validation_ok: rejectedIds.length===0,
    gate: safetyResult.safetyLock ? 'BLOCK_GUIDED_CHECKS_ESCALATE' : guidanceAllowed ? 'PASS' : 'REVIEW_REQUIRED',
  };

  const durationMs = Date.now() - startMs;

  const agentRun = {
    id: agentRunId,
    incident_id: incident.id,
    stream: 'triage',
    engine: llmRes.engine,
    confidence: structuredOutput.confidence,
    summary: local.summary,
    structured_output: structuredOutput,
    safety_verdict: safetyVerdict,
    duration_ms: durationMs,
    created_at: createdAt,
  };

  if(persist) persistTriageRun(db,agentRun);
  return {
    agent_run: agentRun,
    output: structuredOutput,
    safety_result: safetyResult,
    telemetry_result: telemetryData ? {...telemetryData,fresh:telemetryFresh,age_minutes:telemetryAgeMinutes} : null,
    guidance_allowed: guidanceAllowed,
    engine: llmRes.engine,
  };
  } catch(err) { markTriageAborted(db,agentRunId); throw err; }
}

export function persistTriageRun(db,run) {
  db.prepare(`UPDATE agent_runs SET engine=?,confidence=?,summary=?,structured_output_json=?,safety_verdict_json=?,duration_ms=? WHERE id=?`)
    .run(run.engine,run.confidence,run.summary,JSON.stringify(run.structured_output),JSON.stringify(run.safety_verdict),run.duration_ms,run.id);
}

export function markTriageAborted(db,runId) {
  db.prepare(`UPDATE agent_runs SET confidence=NULL,summary='Triage aborted; current evidence requires a new review.',structured_output_json='{}',safety_verdict_json=? WHERE id=?`)
    .run(JSON.stringify({safe:false,gate:'REVIEW_REQUIRED'}),runId);
}
