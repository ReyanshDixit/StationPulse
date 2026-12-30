/**
 * Diagnostics Stream.
 * Evaluates guided non-invasive check outcomes against deterministic safety
 * and escalation thresholds to recommend the next FSM state.
 */

import { CONFIG } from '../../config.js';
import { generateId, safeJsonParse } from '../../db/database.js';
import {
  detectHazards,
  shouldEscalate,
  validateAgentTextSafety,
} from '../../domain/safety-gate.js';
import { generateDeterministicOutput } from '../llm-adapter.js';
import { invokeTool } from '../tools.js';

export function runDiagnosticsStream(db, incident, latestCheckExecution = null) {
  const startMs = Date.now();
  const createdAt = new Date(startMs).toISOString();
  const agentRunId = generateId('run');

  db.prepare(`
    INSERT INTO agent_runs (
      id, incident_id, stream, engine, confidence, summary,
      structured_output_json, safety_verdict_json, duration_ms, created_at
    ) VALUES (?, ?, 'diagnostics', 'deterministic-fallback', NULL, 'Running diagnostics stream...', '{}', '{}', 0, ?)
  `).run(agentRunId, incident.id, createdAt);

  const checkExecs = db
    .prepare(
      'SELECT * FROM check_executions WHERE incident_id = ? ORDER BY observed_at ASC, rowid ASC'
    )
    .all(incident.id);

  const failedChecksCount = checkExecs.filter((c) => c.outcome === 'FAIL').length;
  const unableChecksCount = checkExecs.filter((c) => c.outcome === 'UNABLE').length;
  const passedChecksCount = checkExecs.filter((c) => c.outcome === 'PASS').length;

  const failedVerificationsRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM verification_checks
       WHERE incident_id = ? AND result = 'FAIL'`
    )
    .get(incident.id);
  const failedVerificationsCount = failedVerificationsRow ? failedVerificationsRow.cnt : 0;

  // Read fresh telemetry snapshot via bounded tool
  const affectedBays = safeJsonParse(incident.affected_bay_ids_json, []);
  const telToolRes = invokeTool(db, {
    toolName: 'read_station_telemetry',
    input: {
      station_id: incident.station_id,
      ...(affectedBays[0] ? { bay_id: affectedBays[0] } : {}),
    },
    incidentId: incident.id,
    agentRunId,
  });
  const telemetry = telToolRes.ok ? telToolRes.output?.telemetry : null;
  const telemetryFresh = Boolean(telToolRes.ok ? telToolRes.output?.fresh : false);
  const telemetryAgeMinutes = telToolRes.ok ? telToolRes.output?.age_minutes : null;

  const symptoms = safeJsonParse(incident.symptoms_json, []);
  const checkNote = latestCheckExecution?.note || '';
  const safetyResult = detectHazards({
    text: `${incident.title} \n ${incident.description} \n ${checkNote}`,
    symptoms,
    telemetry,
  });

  const confidence =
    incident.confidence !== null && incident.confidence !== undefined
      ? Number(incident.confidence)
      : 0.7;

  const escalationDecision = shouldEscalate({
    confidence,
    failedChecksCount,
    failedVerificationsCount,
    safetyResult,
    telemetryFresh,
    category: incident.category,
    telemetryAgeMinutes,
  });

  let recommendedNextState = incident.state;
  let reason = '';

  const recommendedIds = safeJsonParse(incident.recommended_check_ids_json, []);
  const attemptedIds = new Set(checkExecs.map((c) => c.check_id));
  const remainingChecks = recommendedIds.filter((id) => !attemptedIds.has(id));

  if (escalationDecision.escalate) {
    recommendedNextState = 'ESCALATED';
    reason = escalationDecision.reasons.join(' ');
  } else if (
    latestCheckExecution?.outcome === 'PASS' &&
    failedChecksCount === 0 &&
    (remainingChecks.length === 0 || latestCheckExecution.check_id === 'CHK_RESEAT_CONNECTOR_OFF' || latestCheckExecution.check_id === 'CHK_TRY_KNOWN_GOOD_PACK')
  ) {
    recommendedNextState = 'VERIFYING';
    reason = `Guided check ${latestCheckExecution.check_id} PASSED with no active hazards; ready for fresh automated verification check before closure.`;
  } else if (latestCheckExecution?.outcome === 'UNABLE' && unableChecksCount >= 2) {
    recommendedNextState = 'NEEDS_INFO';
    reason = 'Multiple guided checks marked UNABLE; requesting additional partner observations before escalating.';
  } else if (latestCheckExecution?.outcome === 'FAIL' && failedChecksCount < CONFIG.MAX_FAILED_GUIDED_CHECKS) {
    recommendedNextState = 'GUIDED_CHECKS';
    reason = `Check ${latestCheckExecution.check_id} FAILED (${failedChecksCount}/${CONFIG.MAX_FAILED_GUIDED_CHECKS} before auto-escalation). Complete remaining approved non-invasive checks.`;
  } else {
    recommendedNextState = incident.state === 'GUIDED_CHECKS' ? 'GUIDED_CHECKS' : incident.state;
    reason = `Recorded check outcome (${passedChecksCount} PASS, ${failedChecksCount} FAIL, ${unableChecksCount} UNABLE).`;
  }

  const outRes = generateDeterministicOutput({
    input: {},
    fallbackBuilder: () => ({
      summary: reason,
      recommended_next_state: recommendedNextState,
      escalate: escalationDecision.escalate,
      priority: escalationDecision.priority,
      counts: {
        pass: passedChecksCount,
        fail: failedChecksCount,
        unable: unableChecksCount,
        failed_verifications: failedVerificationsCount,
        remaining_checks: remainingChecks.length,
      },
      latest_check_id: latestCheckExecution?.check_id || null,
      latest_outcome: latestCheckExecution?.outcome || null,
    }),
  });

  const textSafety = validateAgentTextSafety(reason);
  const safetyVerdict = {
    safe: !safetyResult.safetyLock && textSafety.safe,
    flags: safetyResult.flags,
    safety_lock: safetyResult.safetyLock,
    text_violations: textSafety.violations,
    gate: escalationDecision.escalate ? 'ESCALATE' : 'ALLOW_CONTINUE',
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
    outRes.engine,
    confidence,
    reason,
    JSON.stringify(outRes.data),
    JSON.stringify(safetyVerdict),
    durationMs,
    agentRunId
  );

  const agentRun = {
    id: agentRunId,
    incident_id: incident.id,
    stream: 'diagnostics',
    engine: outRes.engine,
    confidence,
    summary: reason,
    structured_output: outRes.data,
    safety_verdict: safetyVerdict,
    duration_ms: durationMs,
    created_at: createdAt,
  };

  return {
    agent_run: agentRun,
    recommended_next_state: recommendedNextState,
    escalate: escalationDecision.escalate,
    priority: escalationDecision.priority,
    reason,
    safety_result: safetyResult,
    engine: outRes.engine,
  };
}
