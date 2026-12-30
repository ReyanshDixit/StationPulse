/**
 * Verification Stream.
 * Executes a simulated post-repair health & charge-cycle check via bounded tool
 * and evaluates the deterministic verification gate outside any LLM.
 */

import { CONFIG } from '../../config.js';
import { generateId, safeJsonParse } from '../../db/database.js';
import { evaluateVerificationGate } from '../../domain/closure-gate.js';
import { generateDeterministicOutput } from '../llm-adapter.js';
import { invokeTool } from '../tools.js';

export function runVerificationStreamCore(
  db,
  incident,
  { actorRole = 'agent', actorName = 'Verification Stream', mode = 'AUTO', note = '' } = {}
) {
  const startMs = Date.now();
  const createdAt = new Date(startMs).toISOString();
  const agentRunId = generateId('run');
  const bayIds = safeJsonParse(incident.affected_bay_ids_json, []);

  db.prepare(`
    INSERT INTO agent_runs (
      id, incident_id, stream, engine, confidence, summary,
      structured_output_json, safety_verdict_json, duration_ms, created_at
    ) VALUES (?, ?, 'verification', 'deterministic-fallback', 0.92, 'Running verification stream...', '{}', '{}', 0, ?)
  `).run(agentRunId, incident.id, createdAt);

  const toolRes = invokeTool(db, {
    toolName: 'run_health_verification_check',
    input: {
      incident_id: incident.id,
      station_id: incident.station_id,
      bay_ids: bayIds.length ? bayIds : ['B1'],
      mode,
    },
    incidentId: incident.id,
    agentRunId,
    actorRole,
  });

  if (!toolRes.ok) {
    const err = new Error(`Verification tool failed: ${toolRes.error}`);
    err.statusCode = 500;
    err.code = 'VERIFICATION_TOOL_FAILED';
    throw err;
  }

  const verificationCheck = toolRes.output;

  // Apply explicit caller metadata/note when provided
  if (note || actorRole !== 'agent' || actorName !== 'Verification Stream') {
    const finalNote = note ? `${note} (${verificationCheck.note})` : verificationCheck.note;
    db.prepare(`
      UPDATE verification_checks
      SET performed_by_role = ?, performed_by_name = ?, note = ?
      WHERE id = ?
    `).run(actorRole, actorName, finalNote, verificationCheck.id);
    verificationCheck.performed_by_role = actorRole;
    verificationCheck.performed_by_name = actorName;
    verificationCheck.note = finalNote;
  }

  const gate = evaluateVerificationGate(db, incident, { nowMs: Date.now() });

  const failedCountRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM verification_checks
       WHERE incident_id = ? AND result = 'FAIL'`
    )
    .get(incident.id);
  const failedCount = failedCountRow ? failedCountRow.cnt : 0;

  let recommendedNextState = 'IN_REPAIR';
  let summary = '';

  if (gate.allowed) {
    recommendedNextState = 'VERIFIED';
    summary = `Verification PASSED (${verificationCheck.voltage_v}V / ${verificationCheck.current_a}A / ${verificationCheck.temp_c}°C, fresh). Ready for human confirmation and closure gate.`;
  } else if (failedCount >= CONFIG.MAX_FAILED_VERIFICATIONS) {
    recommendedNextState = 'ESCALATED';
    summary = `Verification FAILED (${failedCount} failed check(s) reached limit ${CONFIG.MAX_FAILED_VERIFICATIONS}). Escalating back to Ops: ${gate.reasons.join('; ')}`;
  } else {
    recommendedNextState = 'IN_REPAIR';
    summary = `Verification gate BLOCKED transition to VERIFIED: ${gate.reasons.join('; ')}`;
  }

  const outRes = generateDeterministicOutput({
    input: {},
    fallbackBuilder: () => ({
      check_id: verificationCheck.id,
      mode,
      result: verificationCheck.result,
      gate_allowed: gate.allowed,
      is_fresh: gate.is_fresh,
      stale_checks_ignored: gate.stale_checks_ignored,
      failed_verifications_count: failedCount,
      recommended_next_state: recommendedNextState,
    }),
  });

  const safetyVerdict = {
    safe: gate.allowed,
    gate: gate.allowed ? 'PASS_TO_VERIFIED' : 'BLOCK_CLOSURE_FAILED_CHECK',
    reasons: gate.reasons,
  };

  const durationMs = Date.now() - startMs;

  db.prepare(`
    UPDATE agent_runs
    SET engine = ?,
        confidence = 0.92,
        summary = ?,
        structured_output_json = ?,
        safety_verdict_json = ?,
        duration_ms = ?
    WHERE id = ?
  `).run(
    outRes.engine,
    summary,
    JSON.stringify(outRes.data),
    JSON.stringify(safetyVerdict),
    durationMs,
    agentRunId
  );

  const agentRun = {
    id: agentRunId,
    incident_id: incident.id,
    stream: 'verification',
    engine: outRes.engine,
    confidence: 0.92,
    summary,
    structured_output: outRes.data,
    safety_verdict: safetyVerdict,
    duration_ms: durationMs,
    created_at: createdAt,
  };

  return {
    verification_check: verificationCheck,
    gate,
    recommended_next_state: recommendedNextState,
    agent_run: agentRun,
    engine: outRes.engine,
  };
}
