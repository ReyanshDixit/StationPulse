import { CONFIG } from '../config.js';

const round = value => value === null || value === undefined ? null : Math.round(value * 100) / 100;

export function getMetrics(db, { nowMs = Date.now() } = {}) {
  const toolRows = db.prepare(`
    SELECT tool_name, count(*) AS calls,
      sum(CASE WHEN validation_ok = 0 THEN 1 ELSE 0 END) AS failures,
      avg(duration_ms) AS avg_ms, max(duration_ms) AS max_ms
    FROM tool_invocations WHERE incident_id IS NULL OR incident_id NOT LIKE 'inc_seed_%' GROUP BY tool_name ORDER BY tool_name`).all();
  const durations = db.prepare(
    'SELECT duration_ms FROM tool_invocations WHERE incident_id IS NULL OR incident_id NOT LIKE \'inc_seed_%\' ORDER BY rowid DESC LIMIT 10000').all()
    .map(row => row.duration_ms).sort((a, b) => a - b);
  const p95 = durations.length
    ? durations[Math.min(durations.length - 1, Math.ceil(durations.length * 0.95) - 1)] : null;

  const engines = db.prepare(`
    SELECT engine, count(*) AS runs, avg(duration_ms) AS avg_ms
    FROM agent_runs WHERE incident_id NOT LIKE 'inc_seed_%' GROUP BY engine ORDER BY engine`).all();
  const fallbacks = db.prepare(`
    SELECT json_extract(structured_output_json, '$.provider_fallback_reason') AS reason,
      count(*) AS runs
    FROM agent_runs
    WHERE incident_id NOT LIKE 'inc_seed_%' AND json_extract(structured_output_json, '$.provider_fallback_reason') IS NOT NULL
    GROUP BY reason ORDER BY reason`).all();

  const gateRejections = db.prepare(`
    SELECT event_type, count(*) AS events FROM audit_events
    WHERE event_type IN ('VERIFICATION_MODE_REJECTED','CLOSURE_GATE_BLOCKED','VERIFICATION_FAILED','CLOSURE_REJECTED') AND (incident_id IS NULL OR incident_id NOT LIKE 'inc_seed_%')
    GROUP BY event_type ORDER BY event_type`).all();

  const latestChecks = db.prepare(`
    SELECT vc.result, vc.verification_mode, vc.observed_at, vc.expires_at
    FROM verification_checks vc
    WHERE vc.incident_id NOT LIKE 'inc_seed_%' AND vc.rowid = (SELECT max(rowid) FROM verification_checks WHERE incident_id = vc.incident_id)`).all();
  let fresh = 0, stale = 0;
  const byResult = {};
  for (const check of latestChecks) {
    const age = nowMs - Date.parse(check.observed_at);
    const isFresh = Number.isFinite(age) && age <= CONFIG.MAX_VERIFICATION_CHECK_AGE_MS &&
      Date.parse(check.expires_at) > nowMs;
    if (isFresh) fresh++; else stale++;
    byResult[check.result] = (byResult[check.result] || 0) + 1;
  }

  const handoffRows = db.prepare(`
    SELECT status, count(*) AS n FROM handoffs
    WHERE id NOT LIKE 'ho_seed_%' GROUP BY status ORDER BY status`).all();
  const handoffTotal = handoffRows.reduce((sum, row) => sum + row.n, 0);
  const assigned = db.prepare(`
    SELECT created_at, assigned_at FROM handoffs
    WHERE id NOT LIKE 'ho_seed_%' AND assigned_at IS NOT NULL`).all();
  const latencies = assigned
    .map(row => (Date.parse(row.assigned_at) - Date.parse(row.created_at)) / 60000)
    .filter(value => Number.isFinite(value) && value >= 0)
    .sort((a, b) => a - b);
  const median = latencies.length
    ? (latencies.length % 2
      ? latencies[Math.floor(latencies.length / 2)]
      : (latencies[latencies.length / 2 - 1] + latencies[latencies.length / 2]) / 2)
    : null;

  return {
    generated_at: new Date(nowMs).toISOString(),
    window: 'all_time',
    excludes_seed: true,
    tools: toolRows.map(row => ({
      tool_name: row.tool_name, calls: row.calls, failures: row.failures,
      avg_duration_ms: round(row.avg_ms), max_duration_ms: row.max_ms,
    })),
    tool_latency_p95_ms: p95,
    tool_latency_sample: durations.length,
    tool_latency_p95_window: 'newest_10000_calls',
    adapter: {
      engines: engines.map(row => ({ engine: row.engine, runs: row.runs, avg_duration_ms: round(row.avg_ms) })),
      fallbacks: fallbacks.map(row => ({ reason: row.reason, runs: row.runs })),
    },
    gate_rejections: gateRejections.map(row => ({ event_type: row.event_type, events: row.events })),
    verification_freshness: { fresh, stale, by_result: byResult },
    handoffs: {
      by_status: Object.fromEntries(handoffRows.map(row => [row.status, row.n])),
      total: handoffTotal,
      assigned: assigned.length,
      conversion: handoffTotal ? round(assigned.length / handoffTotal) : null,
      median_draft_to_assign_minutes: round(median),
      excludes_seed: true,
    },
  };
}
