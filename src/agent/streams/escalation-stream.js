/**
 * Escalation Stream.
 * Prepares a DRAFT technician handoff dossier via bounded tool.
 * STRICT POLICY: Never auto-dispatches technicians — human Ops assigns.
 */

import { generateId, withTransaction } from '../../db/database.js';
import { validateAgentTextSafety } from '../../domain/safety-gate.js';
import { generateDeterministicOutput } from '../llm-adapter.js';
import { invokeTool } from '../tools.js';
import { strict,text,bool,priority as prioritySchema,strings,assertCurrentIncident,scopedStreamSafety,streamError } from './boundary.js';

const ESCALATION_SCHEMA=strict({handoff_id:text(60),priority:prioritySchema,status:{type:'string',const:'DRAFT'},auto_dispatched:{type:'boolean',const:false},reason:text(1000),required_skills:strings(6,60),safety_precautions:strings(8,160)});

function selectSkillsAndPrecautions(category,safetyFlags=[]) {
  const categorySkills={
    THERMAL_ALERT:'Thermal safety specialist',
    POWER_OUTAGE:'Station power systems specialist',
    BATTERY_NOT_CHARGING:'Battery diagnostics specialist',
    CHARGER_FAULT:'Charger diagnostics specialist',
    CONNECTOR_ISSUE:'Connector diagnostics specialist',
    NETWORK_OFFLINE:'Network diagnostics specialist',
  };
  const required_skills=['Simulated station fault assessment',categorySkills[category]||'Station diagnostics specialist'];
  if(safetyFlags.some(flag=>flag.severity==='CRITICAL')) required_skills.push('Safety clearance review');
  return {required_skills,safety_precautions:['Simulation only. No equipment action authorized.','Human Ops approval and qualified review required.']};
}

export function runEscalationStream(
  db,
  incident,
  { priority = 'P2_URGENT', reason = 'Escalation criteria met.', safetyFlags = [] } = {}
) {
  return withTransaction(db,()=>{
  assertCurrentIncident(db,incident,['TRIAGING','GUIDED_CHECKS','VERIFYING','ESCALATED','IN_REPAIR','TECH_ASSIGNED','NEEDS_INFO','AWAITING_REPAIR','REPORTED']);
  const safety=scopedStreamSafety(db,incident);
  safetyFlags=safety.flags;
  if(safety.safetyLock) { priority='P1_SAFETY'; reason='Simulated scoped safety hazard requires human review.'; }
  const startMs = Date.now();
  const createdAt = new Date(startMs).toISOString();
  const agentRunId = generateId('run');

  db.prepare(`
    INSERT INTO agent_runs (
      id, incident_id, stream, engine, confidence, summary,
      structured_output_json, safety_verdict_json, duration_ms, created_at
    ) VALUES (?, ?, 'escalation', 'deterministic-fallback', NULL, 'Running escalation stream...', '{}', '{}', 0, ?)
  `).run(agentRunId, incident.id, createdAt);

  const { required_skills, safety_precautions } = selectSkillsAndPrecautions(
    incident.category,
    safetyFlags
  );

  const handoffRes = invokeTool(db, {
    toolName: 'prepare_technician_handoff',
    input: {
      incident_id: incident.id,
      priority,
      reason,
      required_skills,
      safety_precautions,
    },
    incidentId: incident.id,
    agentRunId,
  });

  if(!handoffRes.ok || handoffRes.output.status!=='DRAFT' || handoffRes.output.auto_dispatched!==false) throw streamError('HANDOFF_DENIED','Simulated DRAFT handoff could not be prepared.');
  const handoff=handoffRes.output;
  const summary=`${handoff.priority} DRAFT technician handoff prepared. Human Ops must review and assign; auto-dispatch disabled.`;

  const outRes = generateDeterministicOutput({
    input: {},
    outputSchema: ESCALATION_SCHEMA,
    fallbackBuilder: () => ({
      handoff_id: handoff.handoff_id,
      priority: handoff.priority,
      status: 'DRAFT',
      auto_dispatched: false,
      reason:handoff.reason,
      required_skills:handoff.required_skills,
      safety_precautions:handoff.safety_precautions,
    }),
  });

  const textSafety = validateAgentTextSafety(summary);
  const safetyVerdict = {
    safe: textSafety.safe && !safetyFlags.some((f) => f.severity === 'CRITICAL'),
    flags: safetyFlags,
    text_violations: textSafety.violations,
    gate: safetyFlags.some((f) => f.severity === 'CRITICAL')
      ? 'BLOCK_GUIDED_CHECKS_ESCALATE'
      : 'ESCALATE_DRAFT_HANDOFF',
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
    incident.confidence ?? 0.5,
    summary,
    JSON.stringify(outRes.data),
    JSON.stringify(safetyVerdict),
    durationMs,
    agentRunId
  );

  const agentRun = {
    id: agentRunId,
    incident_id: incident.id,
    stream: 'escalation',
    engine: outRes.engine,
    confidence: incident.confidence ?? 0.5,
    summary,
    structured_output: outRes.data,
    safety_verdict: safetyVerdict,
    duration_ms: durationMs,
    created_at: createdAt,
  };

  return {
    agent_run: agentRun,
    handoff,
    priority:handoff.priority,
    auto_dispatched: false,
    engine: outRes.engine,
  };
  });
}
