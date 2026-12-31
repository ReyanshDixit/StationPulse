/**
 * Verification Stream.
 * Executes a simulated post-repair health & charge-cycle check via bounded tool
 * and evaluates the deterministic verification gate outside any LLM.
 */

import { CONFIG, isDemoMode } from '../../config.js';
import { generateId, safeJsonParse, withTransaction, appendAuditEvent } from '../../db/database.js';
import { evaluateVerificationGate } from '../../domain/closure-gate.js';
import { generateDeterministicOutput } from '../llm-adapter.js';
import { invokeTool, containsCredentialText } from '../tools.js';
import { strict,text,count,bool,state,assertCurrentIncident,streamError } from './boundary.js';

const VERIFICATION_SCHEMA=strict({check_id:text(60),mode:{type:'string',enum:['AUTO','FORCE_PASS','FORCE_FAIL','FORCE_STALE']},result:{type:'string',enum:['PASS','FAIL']},gate_allowed:bool,is_fresh:bool,stale_checks_ignored:count,failed_verifications_count:count,recommended_next_state:state});

export function runVerificationStreamCore(
  db,
  incident,
  { actorRole = 'agent', actorName = 'Verification Stream', mode = 'AUTO', note = '', requestId = null } = {}
) {
  return withTransaction(db,()=>{
  assertCurrentIncident(db,incident,['VERIFYING']);
  if(!['agent','partner','ops','technician'].includes(actorRole)||typeof actorName!=='string'||!actorName.trim()||actorName.length>80||typeof note!=='string'||note.length>1000||containsCredentialText(actorName)||containsCredentialText(note)) throw streamError('VERIFICATION_CONTEXT_DENIED','Invalid simulated verification context.',400);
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
      bay_ids: bayIds,
      mode,
    },
    incidentId: incident.id,
    agentRunId,
    actorRole,
    requestId,
  });

  if (!toolRes.ok) {
    if (mode !== 'AUTO' && !isDemoMode()) throw streamError('VERIFICATION_MODE_REQUIRES_DEMO','Forced verification modes require explicit offline demo mode.',403);
    const err = new Error('Simulated verification tool failed.');
    err.statusCode = 500;
    err.code = 'VERIFICATION_TOOL_FAILED';
    throw err;
  }

  const verificationCheck = toolRes.output;
  if(actorRole!=='agent') appendAuditEvent(db,{incidentId:incident.id,eventType:'VERIFICATION_REQUEST_RECORDED',fromState:incident.state,toState:incident.state,actorRole,actorName,payload:{verification_check_id:verificationCheck.id,mode,note},createdAt:new Date().toISOString()});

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
    outputSchema: VERIFICATION_SCHEMA,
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
  });
}
