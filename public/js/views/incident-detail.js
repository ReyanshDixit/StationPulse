import { api } from '../api.js';
import {
  CATEGORY_LABELS,
  FLOW_STATES,
  STATE_LABELS,
  escapeHtml,
  formatDateTime,
  formatRelativeTime,
  freshnessBadge,
  getAffectedBays,
  getLikelyCauses,
  getMissingQuestions,
  getSafetyFlags,
  renderErrorBanner,
  renderLoading,
  safeJsonParse,
  severityBadge,
  stateBadge,
  toast,
  truncHash,
} from '../components.js';

const GATE_PREDICATES = [
  { key: 'verification_present', label: 'Verification Check Present' },
  { key: 'verification_passed', label: 'Verification Result Passed' },
  { key: 'verification_fresh', label: 'Verification Fresh (≤15 min)' },
  { key: 'verification_newer_than_repair', label: 'Check Newer Than Repair Log' },
  { key: 'no_safety_lock', label: 'No Active Safety Lock' },
  { key: 'state_ready_to_close', label: 'State Is VERIFIED' },
  { key: 'human_confirmation_approved', label: 'Human Confirmation Approved' },
];

export async function renderIncidentDetailView(container, incidentId, ctx) {
  container.classList.remove('app-main--narrow');
  container.innerHTML = renderLoading(`Loading incident ${incidentId}…`);

  let inlineError = null;
  let inlineErrorTitle = 'Action Rejected';

  async function loadAndRender() {
    try {
      const [bundle, catalog] = await Promise.all([
        api.getIncident(incidentId),
        api.getCatalog(),
      ]);
      ctx.refreshAuditBadge();
      draw(bundle, catalog);
    } catch (err) {
      container.innerHTML = `
        <div class="section-stack">
          <div><button type="button" class="btn btn--sm" id="det-back-err">← Back to Operations</button></div>
          ${renderErrorBanner(err, 'Failed to load incident')}
        </div>
      `;
      container.querySelector('#det-back-err')?.addEventListener('click', () => ctx.navigateRole('ops'));
    }
  }

  function draw(bundle, catalog) {
    const inc = bundle.incident || {};
    const station = bundle.station || {};
    const bays = getAffectedBays(inc);
    const flags = getSafetyFlags(inc);
    const causes = getLikelyCauses(inc);
    const missingQs = getMissingQuestions(inc);
    const evidence = bundle.evidence || [];
    const checkExecs = bundle.check_executions || [];
    const approvedChecks = bundle.approved_checks || catalog?.approved_checks || [];
    const verChecks = bundle.verification_checks || [];
    const confirmations = bundle.human_confirmations || [];
    const agentRuns = bundle.agent_runs || [];
    const toolInvocations = bundle.tool_invocations || [];
    const auditEvents = bundle.audit_events || [];
    const allowedTransitions = bundle.allowed_transitions || catalog?.allowed_transitions?.[inc.state] || [];
    const closureGate = bundle.closure_gate || { allowed: false, reasons: [], checks: {} };
    const gateChecks = closureGate.checks || {};
    const isClosed = inc.state === 'CLOSED';
    const engine = agentRuns[0]?.engine || 'deterministic-fallback';

    // FSM Progress Strip
    const currIdx = FLOW_STATES.indexOf(inc.state);
    const fsmNodes = FLOW_STATES.map((st, idx) => {
      const isCurrent = inc.state === st;
      const isAllowed = allowedTransitions.includes(st);
      const isDone = currIdx >= 0 && idx < currIdx && !isCurrent;
      const cls = isCurrent
        ? `fsm-node is-current${st === 'ESCALATED' ? ' is-danger' : ''}`
        : isAllowed
          ? 'fsm-node is-allowed'
          : isDone
            ? 'fsm-node is-done'
            : 'fsm-node';
      return `<span class="${cls}" title="${isAllowed ? 'Allowed next transition' : isCurrent ? 'Current state' : ''}">${escapeHtml(STATE_LABELS[st] || st)}</span>`;
    }).join('<span class="fsm-arrow" aria-hidden="true">→</span>');

    // Likely causes
    const causesHtml = causes.length
      ? causes
          .map((c) => {
            const pct = Math.round(Number(c.confidence || 0) * 100);
            return `
              <div class="cause-item">
                <div class="cause-item__head">
                  <span class="cause-item__name">${escapeHtml(c.cause)}</span>
                  <span class="cause-item__pct">${pct}%</span>
                </div>
                <div class="progress-track"><div class="progress-fill" style="width:${Math.max(4, Math.min(100, pct))}%;"></div></div>
                ${c.evidence ? `<div class="cause-item__ev">${escapeHtml(c.evidence)}</div>` : ''}
              </div>
            `;
          })
          .join('')
      : '<div class="text-sm muted">No ranked causes recorded yet.</div>';

    // Tool invocation expandable log
    const toolLogHtml = toolInvocations.length
      ? toolInvocations
          .map((ti) => {
            const inputObj = ti.input || safeJsonParse(ti.input_json, {});
            const outputObj = ti.output || safeJsonParse(ti.output_json, {});
            const ok = ti.validation_ok !== 0 && ti.validation_ok !== false;
            return `
              <details class="log-item">
                <summary>
                  <span class="row-gap">
                    <span class="badge ${ok ? 'badge--emerald' : 'badge--danger'} badge--mono">${ok ? 'VALID' : 'REJECTED'}</span>
                    <span class="mono fw-600">${escapeHtml(ti.tool_name)}</span>
                  </span>
                  <span class="text-xs muted mono">${escapeHtml(ti.duration_ms ?? 0)}ms · ${escapeHtml(formatRelativeTime(ti.created_at))}</span>
                </summary>
                <pre class="log-pre">${escapeHtml(JSON.stringify({ input: inputObj, output: outputObj, ...(ti.error_message ? { error: ti.error_message } : {}) }, null, 2))}</pre>
              </details>
            `;
          })
          .join('')
      : '<div class="text-xs muted">No bounded tool invocations logged for this incident.</div>';

    // Agent run summaries
    const agentRunsHtml = agentRuns.length
      ? `<div class="stack-sm" style="gap:6px;">
          ${agentRuns
            .map(
              (r) => `
              <div style="padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--surface-subtle);font-size:12.5px;">
                <div class="row-between" style="margin-bottom:3px;">
                  <span class="row-gap">
                    <span class="badge badge--info badge--mono">${escapeHtml(r.stream)}</span>
                    <span class="badge badge--neutral badge--mono">${escapeHtml(r.engine || 'deterministic-fallback')}</span>
                  </span>
                  <span class="text-xs muted mono">${r.confidence !== null && r.confidence !== undefined ? `${Math.round(Number(r.confidence) * 100)}% conf · ` : ''}${escapeHtml(formatRelativeTime(r.created_at))}</span>
                </div>
                <div>${escapeHtml(r.summary)}</div>
              </div>
            `
            )
            .join('')}
        </div>`
      : '';

    // Combined Evidence & Check Timeline
    const timelineItems = [
      ...evidence.map((ev) => ({
        ts: ev.created_at,
        kind: ev.type,
        tone: ev.type === 'SAFETY_LOCK' ? 'danger' : ev.type === 'REPAIR_LOG' ? 'info' : ev.type === 'DUPLICATE_REPORT' ? 'amber' : 'emerald',
        actor: `${ev.actor_name} (${ev.actor_role})`,
        body: ev.summary,
      })),
      ...checkExecs.map((ck) => ({
        ts: ck.observed_at,
        kind: `CHECK_${ck.outcome}`,
        tone: ck.outcome === 'PASS' ? 'emerald' : ck.outcome === 'FAIL' ? 'danger' : 'amber',
        actor: `${ck.actor_name} (${ck.actor_role})`,
        body: `${ck.check_id}: ${ck.title}${ck.note ? ' — ' + ck.note : ''}`,
      })),
      ...verChecks.map((vk) => ({
        ts: vk.observed_at,
        kind: `VERIFY_${vk.result}`,
        tone: vk.result === 'PASS' ? 'emerald' : 'danger',
        actor: `${vk.performed_by_name} (${vk.performed_by_role})`,
        body: `${Number(vk.voltage_v).toFixed(1)}V / ${Number(vk.current_a).toFixed(1)}A / ${Number(vk.temp_c).toFixed(1)}°C${vk.note ? ' — ' + vk.note : ''}`,
      })),
    ].sort((a, b) => Date.parse(b.ts || 0) - Date.parse(a.ts || 0));

    const timelineHtml = timelineItems.length
      ? timelineItems
          .map(
            (it) => `
            <div class="timeline-item">
              <span class="timeline-dot timeline-dot--${it.tone === 'emerald' ? 'info' : it.tone}" style="${it.tone === 'emerald' ? 'border-color:var(--accent);' : ''}"></span>
              <div class="timeline-head">
                <span class="badge badge--${it.tone === 'emerald' ? 'emerald' : it.tone === 'danger' ? 'danger' : it.tone === 'amber' ? 'amber' : 'info'} badge--mono">${escapeHtml(it.kind)}</span>
                <span class="fw-600 text-xs">${escapeHtml(it.actor)}</span>
                <span class="text-xs muted mono">${escapeHtml(formatDateTime(it.ts))}</span>
              </div>
              <div class="timeline-body">${escapeHtml(it.body)}</div>
            </div>
          `
          )
          .join('')
      : '<div class="text-sm muted">No timeline entries yet.</div>';

    // Closure gate checklist
    const gateRowsHtml = GATE_PREDICATES.map((pred) => {
      const ok = Boolean(gateChecks[pred.key]);
      return `
        <div class="gate-row ${ok ? 'gate-row--pass' : 'gate-row--fail'}">
          <span class="gate-row__label">
            <span class="gate-icon ${ok ? 'gate-icon--pass' : 'gate-icon--fail'}">${ok ? '✓' : '✕'}</span>
            <span>${escapeHtml(pred.label)}</span>
          </span>
          <span class="badge ${ok ? 'badge--emerald' : 'badge--danger'} badge--mono">${ok ? 'PASS' : 'BLOCK'}</span>
        </div>
      `;
    }).join('');

    // Incident Audit Events
    const auditHtml = auditEvents.length
      ? auditEvents
          .map(
            (ev) => `
            <tr>
              <td class="mono muted">#${escapeHtml(ev.seq)}</td>
              <td><span class="badge badge--neutral badge--mono">${escapeHtml(ev.event_type)}</span></td>
              <td class="mono text-xs">${ev.from_state || ev.to_state ? `${escapeHtml(ev.from_state || '∅')} → ${escapeHtml(ev.to_state || '∅')}` : '—'}</td>
              <td class="text-xs"><strong>${escapeHtml(ev.actor_name)}</strong> (${escapeHtml(ev.actor_role)})</td>
              <td class="hash-trunc" title="${escapeHtml(ev.event_hash)}">${escapeHtml(truncHash(ev.event_hash, 10))}</td>
              <td class="text-xs muted mono">${escapeHtml(formatDateTime(ev.created_at))}</td>
            </tr>
          `
          )
          .join('')
      : '<tr><td colspan="6"><div class="empty-state">No audit events for this incident.</div></td></tr>';

    const latestVer = verChecks[0] || null;
    const latestConf = confirmations[0] || null;

    container.innerHTML = `
      <div class="section-stack">
        <div class="page-header" style="margin-bottom:4px;">
          <div class="stack-sm" style="gap:6px;">
            <div class="row-gap">
              <button type="button" class="btn btn--sm" id="det-back-btn">← Back</button>
              <span class="mono fw-700" style="font-size:18px;">${escapeHtml(inc.code)}</span>
              ${stateBadge(inc.state)}
              ${severityBadge(inc.severity)}
              ${inc.safety_locked ? '<span class="badge badge--danger badge--mono">SAFETY LOCK</span>' : ''}
              ${Number(inc.duplicate_count || 0) > 0 ? `<span class="badge badge--amber badge--mono">+${escapeHtml(inc.duplicate_count)} duplicate${Number(inc.duplicate_count) > 1 ? 's' : ''}</span>` : ''}
            </div>
            <h1 class="page-title">${escapeHtml(inc.title)}</h1>
            <div class="page-subtitle">
              ${escapeHtml(station.name || inc.station_id)} (<span class="mono">${escapeHtml(inc.station_id)}</span>) ·
              <span class="mono">${escapeHtml(CATEGORY_LABELS[inc.category] || inc.category)}</span> ·
              Bays: <span class="mono fw-600">${escapeHtml(bays.join(', '))}</span> ·
              Impact: <span class="mono fw-600">${escapeHtml(inc.affected_capacity_slots ?? bays.length * 4)} swaps/hr</span> (sim)
              ${inc.sim_time_to_restore_min ? ` · Sim TTR: <span class="mono fw-600">${escapeHtml(Number(inc.sim_time_to_restore_min).toFixed(1))}m</span>` : ''}
            </div>
          </div>
          <div class="page-actions">
            <button type="button" class="btn btn--sm" id="det-refresh-btn">Refresh</button>
          </div>
        </div>

        ${inlineError ? renderErrorBanner(inlineError, inlineErrorTitle) : ''}

        ${
          flags.length
            ? `<div class="banner banner--danger">
                <div class="banner__content">
                  <div class="banner__title">Deterministic Safety Gate Flags (${flags.length})</div>
                  <ul class="banner__list">${flags.map((f) => `<li><span class="mono fw-600">${escapeHtml(f.code)}</span>: ${escapeHtml(f.message)}</li>`).join('')}</ul>
                </div>
              </div>`
            : ''
        }

        <div class="fsm-strip" aria-label="Incident state machine progress">
          ${fsmNodes}
          <span class="text-xs muted" style="flex-basis:100%;padding-top:4px;border-top:1px dashed var(--border);margin-top:4px;">
            Allowed next: <span class="mono">${escapeHtml(allowedTransitions.length ? allowedTransitions.join(', ') : 'None (terminal)')}</span>
          </span>
        </div>

        <div class="grid-detail">
          <!-- LEFT COLUMN -->
          <div class="section-stack">
            <section class="panel">
              <div class="panel-header">
                <div class="row-gap">
                  <h2 class="panel-title">Agent Multi-Stream Reasoning</h2>
                  <span class="badge badge--neutral badge--mono">${escapeHtml(engine)}</span>
                </div>
                <span class="mono text-xs muted">Confidence: ${inc.confidence !== null && inc.confidence !== undefined ? `${Math.round(Number(inc.confidence) * 100)}%` : '—'}</span>
              </div>
              <div class="panel-body stack-md">
                <p class="text-sm secondary" style="margin:0;">${escapeHtml(inc.description)}</p>
                <div>
                  <h3 class="subhead">Ranked Likely Causes</h3>
                  ${causesHtml}
                </div>
                ${
                  missingQs.length
                    ? `<div class="banner banner--amber">
                        <div class="banner__content">
                          <div class="banner__title">Missing Information Questions</div>
                          <ul class="banner__list">${missingQs.map((q) => `<li>${escapeHtml(q)}</li>`).join('')}</ul>
                        </div>
                      </div>`
                    : ''
                }
                ${agentRunsHtml ? `<div><h3 class="subhead">Stream Execution Summary</h3>${agentRunsHtml}</div>` : ''}
                <div>
                  <h3 class="subhead">Bounded Tool Invocation Log (${toolInvocations.length})</h3>
                  ${toolLogHtml}
                </div>
              </div>
            </section>

            <section class="panel">
              <div class="panel-header">
                <h2 class="panel-title">Evidence &amp; Check Timeline</h2>
                <span class="badge badge--neutral badge--mono">${timelineItems.length}</span>
              </div>
              <div class="panel-body">
                <div class="timeline">${timelineHtml}</div>
              </div>
            </section>

            <section class="panel">
              <div class="panel-header">
                <h2 class="panel-title">Incident Audit Events (Hash-Chained)</h2>
                <span class="badge badge--neutral badge--mono">${auditEvents.length}</span>
              </div>
              <div class="panel-body panel-body--flush">
                <div class="table-wrap">
                  <table class="data-table">
                    <thead>
                      <tr>
                        <th>Seq</th>
                        <th>Event</th>
                        <th>Transition</th>
                        <th>Actor</th>
                        <th>SHA-256</th>
                        <th>Time</th>
                      </tr>
                    </thead>
                    <tbody>${auditHtml}</tbody>
                  </table>
                </div>
              </div>
            </section>
          </div>

          <!-- RIGHT COLUMN -->
          <div class="section-stack">
            <section class="panel${closureGate.allowed ? '' : ' panel--danger'}">
              <div class="panel-header">
                <h2 class="panel-title">Safety &amp; Closure Gate Checklist</h2>
                <span class="badge ${closureGate.allowed ? 'badge--emerald' : 'badge--danger'} badge--mono">
                  ${closureGate.allowed ? 'GATE OPEN' : 'GATE BLOCKED'}
                </span>
              </div>
              <div class="panel-body stack-md">
                <div class="gate-list">${gateRowsHtml}</div>
                ${
                  (closureGate.reasons || []).length
                    ? `<div class="banner banner--danger" style="padding:10px 12px;font-size:12px;">
                        <div class="banner__content">
                          <div class="banner__title">Blocking Reasons</div>
                          <ul class="banner__list">${closureGate.reasons.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}</ul>
                        </div>
                      </div>`
                    : `<div class="banner banner--emerald" style="padding:10px 12px;font-size:12px;">
                        <div class="banner__content">All 7 deterministic predicates passed. Incident is eligible for closure.</div>
                      </div>`
                }

                ${
                  latestVer
                    ? `<div class="text-xs secondary" style="background:var(--surface-subtle);padding:8px 10px;border-radius:6px;border:1px solid var(--border);">
                        <strong>Latest check:</strong> <span class="mono">${escapeHtml(latestVer.result)}</span> ·
                        ${escapeHtml(Number(latestVer.voltage_v).toFixed(1))}V / ${escapeHtml(Number(latestVer.current_a).toFixed(1))}A / ${escapeHtml(Number(latestVer.temp_c).toFixed(1))}°C ·
                        ${freshnessBadge(gateChecks.verification_fresh, null, gateChecks.verification_fresh ? 'FRESH' : 'STALE')}
                        <div class="muted" style="margin-top:2px;">Observed ${escapeHtml(formatRelativeTime(latestVer.observed_at))} (${verChecks.length} total)</div>
                      </div>`
                    : ''
                }

                ${
                  !isClosed
                    ? `<button type="button" class="btn ${closureGate.allowed ? 'btn--primary' : 'btn--danger-outline'}" id="det-attempt-close-btn" style="width:100%;">
                        ${closureGate.allowed ? 'Close Incident & Restore Bays' : 'Attempt Close Incident (Test Gate Rejection)'}
                      </button>`
                    : `<div class="badge badge--emerald" style="justify-content:center;padding:8px;">Incident Closed · Bays Restored</div>`
                }
              </div>
            </section>

            ${
              !isClosed
                ? `
                <section class="panel">
                  <div class="panel-header">
                    <h2 class="panel-title">Verification Check Runner</h2>
                  </div>
                  <div class="panel-body stack-sm">
                    <form id="det-verify-form" class="stack-sm">
                      <select class="select" name="mode" aria-label="Verification simulation mode">
                        <option value="AUTO">AUTO (from live simulated telemetry)</option>
                        <option value="FORCE_PASS">FORCE_PASS (fresh healthy 58.1V / 14.0A)</option>
                        <option value="FORCE_FAIL">FORCE_FAIL (simulated voltage sag)</option>
                        <option value="FORCE_STALE">FORCE_STALE (expired >15m timestamp)</option>
                      </select>
                      <input class="input" name="note" type="text" placeholder="Optional verification note…" />
                      <button type="submit" class="btn btn--info-outline btn--sm">Run Health Verification Check</button>
                    </form>
                  </div>
                </section>

                <section class="panel">
                  <div class="panel-header">
                    <h2 class="panel-title">Human Closure Confirmation</h2>
                  </div>
                  <div class="panel-body stack-sm">
                    ${
                      latestConf
                        ? `<div class="text-xs muted">Latest: <span class="badge ${latestConf.decision === 'APPROVE' ? 'badge--emerald' : 'badge--danger'} badge--mono">${escapeHtml(latestConf.decision)}</span> by ${escapeHtml(latestConf.confirmed_by)} (${escapeHtml(latestConf.role)})</div>`
                        : ''
                    }
                    <form id="det-confirm-form" class="stack-sm">
                      <div class="form-grid">
                        <input class="input" name="confirmed_by" type="text" required value="Priya Nair" placeholder="Your name" />
                        <select class="select" name="role">
                          <option value="ops" selected>ops</option>
                          <option value="technician">technician</option>
                          <option value="partner">partner</option>
                        </select>
                      </div>
                      <input class="input" name="note" type="text" placeholder="Sign-off note…" value="Reviewed fresh passing telemetry and physical safety." />
                      <label class="checkbox-row text-xs">
                        <input type="checkbox" name="attestation" checked />
                        <span>I attest that I am a human reviewer confirming safe bay restoration.</span>
                      </label>
                      <div class="btn-group">
                        <button type="submit" name="decision" value="APPROVE" class="btn btn--primary btn--sm" style="flex:1;">Approve Closure</button>
                        <button type="submit" name="decision" value="REJECT" class="btn btn--danger-outline btn--sm" style="flex:1;">Reject → Repair</button>
                      </div>
                    </form>
                  </div>
                </section>

                <section class="panel">
                  <div class="panel-header">
                    <h2 class="panel-title">Contextual Workflow Actions</h2>
                  </div>
                  <div class="panel-body stack-md">
                    ${
                      inc.state === 'ESCALATED'
                        ? `<form id="det-assign-form" class="stack-sm">
                            <div class="subhead">Ops: Assign Technician</div>
                            <div class="form-grid">
                              <input class="input" name="technician_name" type="text" required value="Arjun Mehta" />
                              <input class="input" name="eta_minutes" type="number" min="5" max="240" value="20" />
                            </div>
                            <button type="submit" class="btn btn--sm">Assign Technician</button>
                          </form>`
                        : ''
                    }
                    ${
                      inc.state === 'TECH_ASSIGNED' || inc.state === 'AWAITING_REPAIR'
                        ? `<button type="button" class="btn btn--sm" id="det-start-repair-btn">Start Repair (→ IN_REPAIR)</button>`
                        : ''
                    }
                    ${
                      ['IN_REPAIR', 'TECH_ASSIGNED', 'AWAITING_REPAIR', 'GUIDED_CHECKS'].includes(inc.state)
                        ? `<form id="det-repair-form" class="stack-sm">
                            <div class="subhead">Log Repair Evidence</div>
                            <input class="input" name="summary" type="text" required minlength="5" placeholder="Repair summary…" value="Replaced faulty connector harness and tested rail continuity." />
                            <div class="row-between">
                              <label class="checkbox-row text-xs">
                                <input type="checkbox" name="ready_for_verification" checked />
                                <span>Ready for verification</span>
                              </label>
                              <button type="submit" class="btn btn--sm">Save Repair Log</button>
                            </div>
                          </form>`
                        : ''
                    }
                    ${
                      !inc.safety_locked && ['GUIDED_CHECKS', 'NEEDS_INFO', 'TRIAGING'].includes(inc.state)
                        ? `<form id="det-check-form" class="stack-sm">
                            <div class="subhead">Run Approved Partner Check</div>
                            <select class="select" name="check_id">
                              ${approvedChecks.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.id)} — ${escapeHtml(c.title)}</option>`).join('')}
                            </select>
                            <input class="input" name="note" type="text" placeholder="Observation note…" />
                            <div class="btn-group">
                              <button type="submit" name="outcome" value="PASS" class="btn btn--xs" style="border-color:var(--accent);color:var(--accent);">PASS</button>
                              <button type="submit" name="outcome" value="FAIL" class="btn btn--xs btn--danger-outline">FAIL</button>
                              <button type="submit" name="outcome" value="UNABLE" class="btn btn--xs">UNABLE</button>
                            </div>
                          </form>
                          <form id="det-info-form" class="stack-sm">
                            <div class="subhead">Submit Info Evidence</div>
                            <input class="input" name="notes" type="text" required minlength="3" placeholder="e.g., Amber LED steady, no burnt odor" />
                            <button type="submit" class="btn btn--xs">Submit Info</button>
                          </form>`
                        : ''
                    }
                    ${
                      ['REPORTED', 'TRIAGING', 'NEEDS_INFO', 'GUIDED_CHECKS', 'IN_REPAIR', 'AWAITING_REPAIR', 'VERIFYING'].includes(inc.state)
                        ? `<form id="det-escalate-form" class="stack-sm">
                            <div class="subhead">Manual Safety Escalation</div>
                            <input class="input" name="reason" type="text" required minlength="5" placeholder="Reason for escalation…" value="Requires certified technician inspection." />
                            <button type="submit" class="btn btn--danger-outline btn--xs">Escalate Incident</button>
                          </form>`
                        : ''
                    }
                  </div>
                </section>
              `
                : ''
            }
          </div>
        </div>
      </div>
    `;

    // Handlers
    container.querySelector('#det-back-btn')?.addEventListener('click', () => {
      ctx.navigateRole(ctx.lastRole || 'ops');
    });
    container.querySelector('#det-refresh-btn')?.addEventListener('click', () => {
      inlineError = null;
      loadAndRender();
    });

    const handleAction = async (fn, successMsg, failTitle = 'Action Rejected') => {
      inlineError = null;
      try {
        const res = await fn();
        if (successMsg) toast(typeof successMsg === 'function' ? successMsg(res) : successMsg, { type: 'success' });
        await loadAndRender();
      } catch (err) {
        inlineError = err;
        inlineErrorTitle = failTitle;
        toast(err.code === 'CLOSURE_GATE_BLOCKED' ? 'Closure Gate BLOCKED — see exact reasons above.' : err.message, {
          type: 'error',
          durationMs: 6500,
        });
        draw(bundle, catalog);
        container.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    };

    container.querySelector('#det-attempt-close-btn')?.addEventListener('click', () => {
      handleAction(
        () => api.closeIncident(incidentId, { actor_role: 'ops', actor_name: 'Priya Nair', note: 'Closure requested from Incident Detail console.' }),
        (r) => `${r?.incident?.code || inc.code} CLOSED and bays restored!`,
        'CLOSURE GATE BLOCKED'
      );
    });

    container.querySelector('#det-verify-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const mode = e.target.mode.value;
      const note = e.target.note.value.trim();
      handleAction(
        () => api.runVerification(incidentId, { actor_role: 'technician', actor_name: 'Arjun Mehta', mode, ...(note ? { note } : {}) }),
        (res) => {
          const ok = res?.verification_check?.result === 'PASS' && res?.gate?.allowed;
          if (!ok) {
            setTimeout(() => toast(`Verification gate blocked: ${(res?.gate?.reasons || []).join('; ') || 'failed/stale'}`, { type: 'error', durationMs: 6000 }), 10);
          }
          return ok ? `Fresh verification PASSED (${mode}) — state updated.` : null;
        },
        'Verification Failed'
      );
    });

    container.querySelector('#det-confirm-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const decision = e.submitter?.value || 'APPROVE';
      handleAction(
        () =>
          api.confirmClosure(incidentId, {
            verification_check_id: closureGate.latest_check?.id || verChecks[0]?.id,
            confirmed_by: e.target.confirmed_by.value.trim(),
            role: e.target.role.value,
            decision,
            attestation: Boolean(e.target.attestation.checked),
            note: e.target.note.value.trim(),
          }),
        `Human confirmation recorded: ${decision}.`,
        'Confirmation Rejected'
      );
    });

    container.querySelector('#det-assign-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      handleAction(
        () =>
          api.assignTech(incidentId, {
            assigned_by: 'Priya Nair (Ops)',
            assigned_by_role: 'ops',
            technician_name: e.target.technician_name.value.trim(),
            eta_minutes: Number(e.target.eta_minutes.value || 20),
          }),
        'Technician assigned.'
      );
    });

    container.querySelector('#det-start-repair-btn')?.addEventListener('click', () => {
      handleAction(
        () => api.startRepair(incidentId, { actor_role: 'technician', actor_name: 'Arjun Mehta', note: 'Started on-site repair.' }),
        'Repair started.'
      );
    });

    container.querySelector('#det-repair-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      handleAction(
        () =>
          api.recordRepairEvidence(incidentId, {
            actor_role: 'technician',
            actor_name: 'Arjun Mehta',
            summary: e.target.summary.value.trim(),
            ready_for_verification: Boolean(e.target.ready_for_verification.checked),
          }),
        'Repair evidence saved.'
      );
    });

    container.querySelector('#det-check-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const outcome = e.submitter?.value || 'PASS';
      const checkId = e.target.check_id.value;
      handleAction(
        () =>
          api.executeCheck(incidentId, {
            check_id: checkId,
            outcome,
            actor_role: 'partner',
            actor_name: inc.reporter_name || 'Rajesh Kumar',
            note: e.target.note.value.trim(),
          }),
        `Check ${checkId} recorded: ${outcome}.`
      );
    });

    container.querySelector('#det-info-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      handleAction(
        () =>
          api.submitInfo(incidentId, {
            actor_role: 'partner',
            actor_name: inc.reporter_name || 'Rajesh Kumar',
            answers: { notes: e.target.notes.value.trim() },
          }),
        'Info evidence submitted.'
      );
    });

    container.querySelector('#det-escalate-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      handleAction(
        () =>
          api.escalateIncident(incidentId, {
            actor_role: 'ops',
            actor_name: 'Priya Nair',
            reason: e.target.reason.value.trim(),
            safety_flag: false,
            priority: 'P2_URGENT',
          }),
        'Incident escalated with draft handoff.'
      );
    });
  }

  await loadAndRender();
}
