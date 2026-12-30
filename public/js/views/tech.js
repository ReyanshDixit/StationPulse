import { api } from '../api.js';
import {
  escapeHtml,
  formatRelativeTime,
  freshnessBadge,
  getAffectedBays,
  getSafetyFlags,
  priorityBadge,
  renderErrorBanner,
  renderLoading,
  safeJsonParse,
  severityBadge,
  stateBadge,
  toast,
} from '../components.js';

const TECH_QUEUE_STATES = new Set(['ESCALATED', 'TECH_ASSIGNED', 'IN_REPAIR', 'AWAITING_REPAIR', 'VERIFYING', 'VERIFIED']);

export async function renderTechView(container, ctx) {
  container.classList.remove('app-main--narrow');
  container.innerHTML = renderLoading('Loading technician handoffs & repair queue…');

  let lastError = null;

  async function loadAndRender() {
    try {
      const incidents = await api.getIncidents();
      const queue = incidents
        .filter((i) => TECH_QUEUE_STATES.has(i.state) || i.safety_locked)
        .sort((a, b) => {
          const score = (x) => (x.safety_locked ? 0 : x.state === 'ESCALATED' ? 1 : x.state === 'IN_REPAIR' ? 2 : 3);
          return score(a) - score(b);
        });

      const bundles = await Promise.all(queue.map((i) => api.getIncident(i.id || i.code)));
      draw(bundles);
    } catch (err) {
      container.innerHTML = renderErrorBanner(err, 'Technician console failed to load');
    }
  }

  function draw(bundles) {
    const cardsHtml = bundles.length
      ? bundles
          .map((bundle) => {
            const inc = bundle.incident;
            const handoff = (bundle.handoffs || [])[0] || null;
            const flags = getSafetyFlags(inc);
            const skills = handoff ? (handoff.required_skills || safeJsonParse(handoff.required_skills_json, [])) : [];
            const precautions = handoff ? (handoff.safety_precautions || safeJsonParse(handoff.safety_precautions_json, [])) : [];
            const prio = handoff?.priority || (inc.safety_locked ? 'P1_SAFETY' : 'P2_URGENT');
            const prioCls = prio === 'P1_SAFETY' ? 'p1' : prio === 'P2_URGENT' ? 'p2' : 'p3';
            const isDraft = !handoff || handoff.status === 'DRAFT';
            const tel = Array.isArray(bundle.telemetry) ? (bundle.telemetry[0] || null) : (bundle.telemetry || null);
            const fmtNum = (val, digits = 1) => (val !== null && val !== undefined && Number.isFinite(Number(val)) ? Number(val).toFixed(digits) : '—');
            const checks = bundle.check_executions || [];
            const latestVer = (bundle.verification_checks || [])[0] || null;
            const gate = bundle.verification_gate || bundle.closure_gate || {};

            return `
              <article class="handoff-card handoff-card--${prioCls}" data-inc-card="${escapeHtml(inc.id || inc.code)}">
                <div class="handoff-head">
                  <div class="stack-sm" style="gap:5px;">
                    <div class="row-gap">
                      <span class="mono fw-700" style="font-size:15px;">${escapeHtml(inc.code)}</span>
                      ${priorityBadge(prio)}
                      ${stateBadge(inc.state)}
                      ${severityBadge(inc.severity)}
                      ${inc.safety_locked ? '<span class="badge badge--danger badge--mono">SAFETY LOCK</span>' : ''}
                    </div>
                    <div class="fw-700" style="font-size:15px;">${escapeHtml(inc.title)}</div>
                    <div class="text-xs muted">
                      ${escapeHtml(bundle.station?.name || inc.station_id)} (<span class="mono">${escapeHtml(inc.station_id)}</span>) · Bays: <span class="mono">${escapeHtml(getAffectedBays(inc).join(', '))}</span> · Updated ${escapeHtml(formatRelativeTime(inc.updated_at))}
                    </div>
                  </div>
                  <div class="row-gap">
                    ${
                      isDraft
                        ? '<span class="badge badge--amber">Awaiting Human Ops Approval — No Auto-Dispatch</span>'
                        : `<span class="badge badge--info mono">${escapeHtml(handoff.status)} · ${escapeHtml(handoff.assigned_tech_name || 'Assigned')}</span>`
                    }
                    <button type="button" class="btn btn--xs" data-open-detail="${escapeHtml(inc.id || inc.code)}">Open Detail</button>
                  </div>
                </div>

                <div class="handoff-body">
                  ${
                    flags.length
                      ? `<div class="banner banner--danger">
                          <div class="banner__content">
                            <div class="banner__title">Active Safety Flags (${flags.length})</div>
                            <ul class="banner__list">${flags.map((f) => `<li><span class="mono fw-600">${escapeHtml(f.code)}</span>: ${escapeHtml(f.message)}</li>`).join('')}</ul>
                          </div>
                        </div>`
                      : ''
                  }

                  <div class="grid-2">
                    <div class="stack-sm">
                      <div>
                        <div class="subhead">Required Skills</div>
                        <div class="tag-list">
                          ${skills.length ? skills.map((s) => `<span class="badge badge--info">${escapeHtml(s)}</span>`).join('') : '<span class="text-xs muted">Standard field EV swap diagnostics</span>'}
                        </div>
                      </div>
                      <div>
                        <div class="subhead">PPE &amp; Safety Precautions</div>
                        ${
                          precautions.length
                            ? `<ul class="banner__list" style="margin-top:2px;color:var(--ink-secondary);">${precautions.map((p) => `<li>${escapeHtml(p)}</li>`).join('')}</ul>`
                            : '<span class="text-xs muted">Standard lockout/tagout (LOTO) and insulated gloves required.</span>'
                        }
                      </div>
                    </div>

                    <div class="stack-sm">
                      <div>
                        <div class="subhead">Telemetry Snapshot</div>
                        ${
                          tel
                            ? `<div class="row-gap text-xs mono" style="background:var(--surface-subtle);padding:8px 10px;border-radius:6px;border:1px solid var(--border);flex-wrap:wrap;">
                                <span>Mains: <strong>${escapeHtml(fmtNum(tel.mains_voltage_v))}V</strong></span>
                                <span>Out: <strong>${escapeHtml(fmtNum(tel.output_voltage_v))}V / ${escapeHtml(fmtNum(tel.output_current_a))}A</strong></span>
                                <span>Temp: <strong>${escapeHtml(fmtNum(tel.pack_temp_c))}°C</strong></span>
                                ${tel.error_code ? `<span class="badge badge--amber badge--mono">${escapeHtml(tel.error_code)}</span>` : ''}
                              </div>`
                            : '<span class="text-xs muted">No telemetry snapshot.</span>'
                        }
                      </div>
                      <div>
                        <div class="subhead">Attempted Partner Checks (${checks.length})</div>
                        ${
                          checks.length
                            ? `<div class="stack-sm" style="gap:4px;">${checks
                                .map(
                                  (c) => `<div class="text-xs"><span class="badge ${c.outcome === 'PASS' ? 'badge--emerald' : 'badge--danger'} badge--mono">${escapeHtml(c.outcome)}</span> <span class="mono">${escapeHtml(c.check_id)}</span> — ${escapeHtml(c.note || c.title)}</div>`
                                )
                                .join('')}</div>`
                            : '<span class="text-xs muted">None executed (safety lock or direct escalation).</span>'
                        }
                      </div>
                      ${
                        latestVer
                          ? `<div class="banner ${latestVer.result === 'PASS' && gate.is_fresh !== false ? 'banner--emerald' : 'banner--danger'}" style="padding:8px 10px;font-size:12px;">
                              <div class="banner__content">
                                <strong>Latest Verification: ${escapeHtml(latestVer.result)}</strong> · ${escapeHtml(Number(latestVer.voltage_v).toFixed(1))}V / ${escapeHtml(Number(latestVer.current_a).toFixed(1))}A
                                ${freshnessBadge(gate.is_fresh !== false, null, gate.is_fresh === false ? 'STALE' : 'FRESH')}
                              </div>
                            </div>`
                          : ''
                      }
                    </div>
                  </div>

                  <hr class="divider" />

                  <div class="grid-2">
                    ${
                      inc.state === 'ESCALATED'
                        ? `
                        <form class="stack-sm" data-assign-form="${escapeHtml(inc.id || inc.code)}">
                          <div class="subhead">Human Ops: Assign Technician</div>
                          <div class="form-grid">
                            <input class="input" name="technician_name" type="text" required value="Arjun Mehta" placeholder="Technician name" />
                            <input class="input" name="eta_minutes" type="number" min="5" max="240" value="25" placeholder="ETA min" />
                          </div>
                          <div>
                            <button type="submit" class="btn btn--primary btn--sm">Approve &amp; Assign Technician</button>
                          </div>
                        </form>
                      `
                        : inc.state === 'TECH_ASSIGNED' || inc.state === 'AWAITING_REPAIR'
                          ? `
                        <form class="stack-sm" data-start-repair-form="${escapeHtml(inc.id || inc.code)}">
                          <div class="subhead">Field Dispatch Ready</div>
                          <input class="input" name="note" type="text" placeholder="On-site inspection / LOTO note…" value="Arrived on site, LOTO verified." />
                          <div>
                            <button type="submit" class="btn btn--primary btn--sm">Start Repair</button>
                          </div>
                        </form>
                      `
                          : `
                        <form class="stack-sm" data-repair-form="${escapeHtml(inc.id || inc.code)}">
                          <div class="subhead">Record Repair Evidence</div>
                          <input class="input" name="summary" type="text" required minlength="5" placeholder="Describe repair completed (parts, torque, thermal check)…" />
                          <div class="form-grid">
                            <input class="input" name="parts_replaced" type="text" placeholder="Parts (comma-separated)" />
                            <input class="input" name="photo_ref" type="text" placeholder="Photo ref (e.g., sim://bay-repair.jpg)" />
                          </div>
                          <div class="row-between">
                            <label class="checkbox-row text-xs">
                              <input type="checkbox" name="ready_for_verification" checked />
                              <span>Move to VERIFYING</span>
                            </label>
                            <button type="submit" class="btn btn--sm">Save Repair Log</button>
                          </div>
                        </form>
                      `
                    }

                    <form class="stack-sm" data-verify-form="${escapeHtml(inc.id || inc.code)}">
                      <div class="subhead">Run Health Verification Check</div>
                      <div class="form-grid">
                        <select class="select" name="mode" aria-label="Verification simulation mode">
                          <option value="AUTO">AUTO (from telemetry)</option>
                          <option value="FORCE_PASS">FORCE_PASS (fresh healthy)</option>
                          <option value="FORCE_FAIL">FORCE_FAIL (voltage sag)</option>
                          <option value="FORCE_STALE">FORCE_STALE (expired timestamp)</option>
                        </select>
                        <input class="input" name="note" type="text" placeholder="Verification note…" />
                      </div>
                      <div class="row-gap">
                        <button type="submit" class="btn btn--info-outline btn--sm">Run Verification Check</button>
                        <span class="text-xs muted">Stale/failed checks block closure.</span>
                      </div>
                    </form>
                  </div>
                </div>
              </article>
            `;
          })
          .join('')
      : `<div class="panel"><div class="empty-state"><strong>No escalated or active repair incidents.</strong><span>Safety locks and failed verifications will appear here automatically.</span></div></div>`;

    container.innerHTML = `
      <div class="section-stack">
        <div class="page-header">
          <div>
            <h1 class="page-title">Technician &amp; Escalation Console</h1>
            <p class="page-subtitle">Structured handoff dossiers awaiting human Ops approval. No incident is ever auto-dispatched without human sign-off.</p>
          </div>
          <div class="page-actions">
            <span class="badge badge--neutral mono">${bundles.length} active cases</span>
            <button type="button" class="btn" id="tech-refresh-btn">Refresh</button>
          </div>
        </div>

        ${lastError ? renderErrorBanner(lastError) : ''}
        <div class="section-stack">${cardsHtml}</div>
      </div>
    `;

    container.querySelector('#tech-refresh-btn')?.addEventListener('click', () => {
      lastError = null;
      loadAndRender();
    });

    container.querySelectorAll('[data-open-detail]').forEach((btn) => {
      btn.addEventListener('click', () => ctx.openIncident(btn.getAttribute('data-open-detail')));
    });

    container.querySelectorAll('[data-assign-form]').forEach((form) => {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        lastError = null;
        const id = form.getAttribute('data-assign-form');
        try {
          await api.assignTech(id, {
            assigned_by: 'Priya Nair (Ops)',
            assigned_by_role: 'ops',
            technician_name: form.technician_name.value.trim(),
            eta_minutes: Number(form.eta_minutes.value || 25),
          });
          toast(`Technician assigned to ${id}.`, { type: 'success' });
          await loadAndRender();
        } catch (err) {
          lastError = err;
          draw(bundles);
        }
      });
    });

    container.querySelectorAll('[data-start-repair-form]').forEach((form) => {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        lastError = null;
        const id = form.getAttribute('data-start-repair-form');
        try {
          await api.startRepair(id, {
            actor_role: 'technician',
            actor_name: 'Arjun Mehta',
            note: form.note.value.trim(),
          });
          toast('Repair started (state -> IN_REPAIR).', { type: 'success' });
          await loadAndRender();
        } catch (err) {
          lastError = err;
          draw(bundles);
        }
      });
    });

    container.querySelectorAll('[data-repair-form]').forEach((form) => {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        lastError = null;
        const id = form.getAttribute('data-repair-form');
        const parts = form.parts_replaced.value
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        try {
          await api.recordRepairEvidence(id, {
            actor_role: 'technician',
            actor_name: 'Arjun Mehta',
            summary: form.summary.value.trim(),
            ...(parts.length ? { parts_replaced: parts } : {}),
            ...(form.photo_ref.value.trim() ? { photo_ref: form.photo_ref.value.trim() } : {}),
            ready_for_verification: Boolean(form.ready_for_verification.checked),
          });
          toast('Repair evidence logged.', { type: 'success' });
          await loadAndRender();
        } catch (err) {
          lastError = err;
          draw(bundles);
        }
      });
    });

    container.querySelectorAll('[data-verify-form]').forEach((form) => {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        lastError = null;
        const id = form.getAttribute('data-verify-form');
        const mode = form.mode.value;
        try {
          const res = await api.runVerification(id, {
            actor_role: 'technician',
            actor_name: 'Arjun Mehta',
            mode,
            note: form.note.value.trim() || `Verification check (${mode})`,
          });
          const passed = res?.verification_check?.result === 'PASS' && res?.gate?.allowed;
          toast(
            passed
              ? `Verification PASSED (${mode}) — ready for human sign-off.`
              : `Gate rejected (${mode}): ${(res?.gate?.reasons || []).join('; ') || 'failed or stale check'}`,
            { type: passed ? 'success' : 'error', durationMs: 6000 }
          );
          await loadAndRender();
        } catch (err) {
          lastError = err;
          draw(bundles);
        }
      });
    });
  }

  await loadAndRender();
}
