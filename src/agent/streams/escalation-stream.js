/**
 * Escalation Stream.
 * Prepares a DRAFT technician handoff dossier via bounded tool.
 * STRICT POLICY: Never auto-dispatches technicians — human Ops assigns.
 */

import { generateId } from '../../db/database.js';
import { validateAgentTextSafety } from '../../domain/safety-gate.js';
import { generateDeterministicOutput } from '../llm-adapter.js';
import { invokeTool } from '../tools.js';

function selectSkillsAndPrecautions(category, safetyFlags = []) {
  const hasCritical = safetyFlags.some((f) => f.severity === 'CRITICAL');
  const skills = new Set(['EV swap charger diagnostics']);
  const precautions = new Set([
    'Follow LOTO isolation SOP before opening any service enclosure',
  ]);

  if (category === 'THERMAL_ALERT' || safetyFlags.some((f) => f.code === 'SMOKE_OR_FIRE' || f.code === 'HIGH_TEMP_SPIKE')) {
    skills.add('High-voltage certified technician');
    skills.add('Thermal imaging camera');
    skills.add('LOTO kit');
    precautions.add('Maintain 2m exclusion perimeter until thermal scan confirms cool-down');
    precautions.add('Do not reset tripped MCB or attempt to charge quarantined packs');
    precautions.add('Wear Class 0 insulated gloves');
  } else if (category === 'POWER_OUTAGE') {
    skills.add('AC distribution & MCB/RCCB diagnostics');
    skills.add('Phase balance & voltage analyzer');
    precautions.add('Verify mains supply with calibrated tester before reset');
  } else if (category === 'BATTERY_NOT_CHARGING' || category === 'CHARGER_FAULT') {
    skills.add('Power electronics module swap');
    skills.add('Load bank test');
    precautions.add('Isolate bay breaker before module removal');
  } else if (category === 'CONNECTOR_ISSUE') {
    skills.add('Dock connector replacement & continuity check');
    precautions.add('Inspect pins for arcing/scorch marks with power isolated');
  } else if (category === 'NETWORK_OFFLINE') {
    skills.add('4G/LTE telemetry gateway troubleshooting');
    precautions.add('Check external antenna and gateway feed before swap');
  }

  if (hasCritical) {
    skills.add('Safety clearance sign-off');
  }

  return {
    required_skills: [...skills].slice(0, 6),
    safety_precautions: [...precautions].slice(0, 8),
  };
}

export function runEscalationStream(
  db,
  incident,
  { priority = 'P2_URGENT', reason = 'Escalation criteria met.', safetyFlags = [] } = {}
) {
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

  const handoff = handoffRes.ok ? handoffRes.output : null;
  const summary = handoff
    ? `${priority} DRAFT technician handoff prepared (${handoff.handoff_id}). Human Ops must review and assign — auto-dispatch disabled. Reason: ${reason}`
    : `Escalation triggered (${priority}), but handoff preparation failed: ${handoffRes.error}`;

  const outRes = generateDeterministicOutput({
    input: {},
    fallbackBuilder: () => ({
      handoff_id: handoff?.handoff_id || null,
      priority,
      status: 'DRAFT',
      auto_dispatched: false,
      reason,
      required_skills,
      safety_precautions,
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
    priority,
    auto_dispatched: false,
    engine: outRes.engine,
  };
}
