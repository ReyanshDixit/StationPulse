/**
 * Driver Impact Stream.
 * Marks affected bays UNAVAILABLE or LOCKED_SAFETY via bounded tool, calculates
 * simulated swap capacity impact, and ranks fresh nearby backup stations.
 */

import { CONFIG } from '../../config.js';
import { generateId, safeJsonParse, withTransaction } from '../../db/database.js';
import { validateAgentTextSafety } from '../../domain/safety-gate.js';
import { generateDeterministicOutput } from '../llm-adapter.js';
import { invokeTool } from '../tools.js';
import { strict,text,nullableText,count,strings,assertCurrentIncident,scopedStreamSafety,streamError } from './boundary.js';

const DRIVER_SCHEMA=strict({affected_slots_per_hr:count,bay_status_applied:{type:'string',enum:['UNAVAILABLE','LOCKED_SAFETY']},affected_bays:strings(8,20),top_alternative:nullableText(40),alternatives_count:count,fresh_alternatives_count:count,advisory:text(600)});

export function runDriverImpactStream(db, incident, { safetyLock = false, reason = '' } = {}) {
  return withTransaction(db,()=>{
  assertCurrentIncident(db,incident,['TRIAGING']);
  safetyLock=scopedStreamSafety(db,incident).safetyLock;
  const startMs = Date.now();
  const createdAt = new Date(startMs).toISOString();
  const agentRunId = generateId('run');
  const affectedBays = safeJsonParse(incident.affected_bay_ids_json, []);

  db.prepare(`
    INSERT INTO agent_runs (
      id, incident_id, stream, engine, confidence, summary,
      structured_output_json, safety_verdict_json, duration_ms, created_at
    ) VALUES (?, ?, 'driver_impact', 'deterministic-fallback', 0.94, 'Running driver impact stream...', '{}', '{}', 0, ?)
  `).run(agentRunId, incident.id, createdAt);

  const station = db.prepare('SELECT * FROM stations WHERE id = ?').get(incident.station_id);
  const swapsPerBay = station?.swaps_per_bay_per_hour || CONFIG.SWAPS_PER_BAY_PER_HOUR;
  const affectedCapacitySlots = affectedBays.length * swapsPerBay;
  const bayStatusApplied = safetyLock ? 'LOCKED_SAFETY' : 'UNAVAILABLE';
  const bayReason=safetyLock ? 'Simulated safety lock — hazard detected during triage.' : 'Simulated bay unavailable pending diagnosis or repair.';

  // Mark affected bays via bounded tool
  if (affectedBays.length > 0) {
    const bayResult=invokeTool(db, {
      toolName: 'update_bay_availability',
      input: {
        station_id: incident.station_id,
        bay_ids: affectedBays,
        status: bayStatusApplied,
        reason: bayReason,
      },
      incidentId: incident.id,
      agentRunId,
    });
    if(!bayResult.ok || bayResult.output.updated_count!==affectedBays.length || bayResult.output.updated_bays.some(bay=>bay.new_status!==bayStatusApplied)) throw streamError('BAY_UPDATE_DENIED','Simulated bay status update did not complete.');
  }

  // Rank nearby stations via bounded tool
  const altRes = invokeTool(db, {
    toolName: 'find_driver_alternatives',
    input: {
      origin_station_id: incident.station_id,
      min_charged_batteries: 1,
    },
    incidentId: incident.id,
    agentRunId,
  });

  const alternatives = altRes.ok ? altRes.output.alternatives : [];
  const topAlternative = altRes.ok && altRes.output.top_recommendation?.telemetry_fresh ? altRes.output.top_recommendation : null;

  const advisory = topAlternative
    ? `Marked ${affectedBays.length} bay(s) ${bayStatusApplied} (${affectedCapacitySlots} swaps/hr sim capacity impacted). Suggested simulated backup station (${topAlternative.ready_batteries_count} ready packs, ~${topAlternative.eta_minutes} min).`
    : `Marked ${affectedBays.length} bay(s) ${bayStatusApplied} (${affectedCapacitySlots} swaps/hr sim capacity impacted). ${altRes.ok ? 'No fresh backup station meets ready-pack criteria.' : 'Backup station data unavailable.'} Human review required.`;

  const outRes = generateDeterministicOutput({
    input: {},
    outputSchema: DRIVER_SCHEMA,
    fallbackBuilder: () => ({
      affected_slots_per_hr: affectedCapacitySlots,
      bay_status_applied: bayStatusApplied,
      affected_bays: affectedBays,
      top_alternative: topAlternative ? topAlternative.station_id : null,
      alternatives_count: alternatives.length,
      fresh_alternatives_count: alternatives.filter((a) => a.telemetry_fresh).length,
      advisory,
    }),
  });

  const textSafety = validateAgentTextSafety(advisory);
  const safetyVerdict = {
    safe: Boolean(topAlternative) && textSafety.safe,
    flags: [],
    text_violations: textSafety.violations,
    gate: topAlternative ? 'PASS' : 'REVIEW_REQUIRED',
  };

  const durationMs = Date.now() - startMs;

  db.prepare(`
    UPDATE agent_runs
    SET engine = ?,
        confidence = 0.94,
        summary = ?,
        structured_output_json = ?,
        safety_verdict_json = ?,
        duration_ms = ?
    WHERE id = ?
  `).run(
    outRes.engine,
    advisory,
    JSON.stringify(outRes.data),
    JSON.stringify(safetyVerdict),
    durationMs,
    agentRunId
  );

  const agentRun = {
    id: agentRunId,
    incident_id: incident.id,
    stream: 'driver_impact',
    engine: outRes.engine,
    confidence: 0.94,
    summary: advisory,
    structured_output: outRes.data,
    safety_verdict: safetyVerdict,
    duration_ms: durationMs,
    created_at: createdAt,
  };

  return {
    agent_run: agentRun,
    affected_capacity_slots: affectedCapacitySlots,
    bay_status_applied: bayStatusApplied,
    alternatives,
    top_alternative: topAlternative,
    advisory,
    engine: outRes.engine,
  };
  });
}
