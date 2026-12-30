import { api } from '../api.js';
import {
  CATEGORY_LABELS,
  escapeHtml,
  formatRelativeTime,
  freshnessBadge,
  getAffectedBays,
  getMissingQuestions,
  getRecommendedCheckIds,
  renderErrorBanner,
  renderLoading,
  renderStationBayTiles,
  severityBadge,
  stateBadge,
  stationStatusBadge,
  toast,
} from '../components.js';
import { openNewFaultModal } from './ops.js';

export async function renderPartnerView(container, ctx) {
  container.classList.remove('app-main--narrow');
  container.innerHTML = renderLoading('Loading partner station workspace…');

  let selectedStationId = ctx.selectedPartnerStationId || 'STN-NCR-01';
  let lastError = null;

  async function loadAndRender() {
    try {
      const [stations, incidents, catalog] = await Promise.all([
        api.getStations(),
        api.getIncidents({ station_id: selectedStationId }),
        api.getCatalog(),
      ]);
      const station = stations.find((s) => s.id === selectedStationId) || stations[0];
      if (station) {
        selectedStationId = station.id;
        ctx.selectedPartnerStationId = station.id;
      }

      const activeIncidents = incidents.filter((i) => i.state !== 'CLOSED');
      const primaryIncSummary = activeIncidents[0] || incidents[0] || null;
      let incidentBundle = null;
      if (primaryIncSummary) {
        incidentBundle = await api.getIncident(primaryIncSummary.id || primaryIncSummary.code);
      }

      draw({ stations, station, incidents, incidentBundle, catalog });
    } catch (err) {
      container.innerHTML = renderErrorBanner(err, 'Partner workspace failed to load');
    }
  }

  function draw({ stations, station, incidents, incidentBundle, catalog }) {
    const tel = station?.latest_telemetry || incidentBundle?.telemetry || null;
    const isFresh = station?.telemetry_fresh !== false;
    const ageMin = station?.telemetry_age_minutes;
    const inc = incidentBundle?.incident || null;
    const approvedList = incidentBundle?.approved_checks || catalog?.approved_checks || [];
    const checkMap = Object.fromEntries(approvedList.map((c) => [c.id, c]));
    const recommendedIds = inc ? getRecommendedCheckIds(inc) : [];
    const checksToShow = recommendedIds.length
      ? recommendedIds.map((id) => checkMap[id]).filter(Boolean)
      : approvedList.slice(0, 4);
    const executions = incidentBundle?.check_executions || [];
    const execByCheck = {};
    executions.forEach((ex) => {
      execByCheck[ex.check_id] = ex;
    });
    const missingQuestions = inc ? getMissingQuestions(inc) : [];

    const stationOptions = stations
      .map(
        (s) => `<option value="${escapeHtml(s.id)}"${s.id === selectedStationId ? ' selected' : ''}>${escapeHtml(s.name)} (${escapeHtml(s.id)})</option>`
      )
      .join('');

    container.innerHTML = `
      <div class="section-stack">
        <div class="page-header">
          <div>
            <h1 class="page-title">Partner Station Workspace</h1>
            <p class="page-subtitle">Safe, non-invasive guided diagnostics for site operators. Escalation and hardware faults are handled by certified technicians.</p>
          </div>
          <div class="page-actions">
            <select class="select" id="partner-station-select" style="width:auto;min-width:240px;" aria-label="Select partner station">
              ${stationOptions}
            </select>
            <button type="button" class="btn btn--primary" id="partner-report-btn">+ Report Fault</button>
          </div>
        </div>

        ${lastError ? renderErrorBanner(lastError) : ''}

        <section class="panel">
          <div class="panel-header">
            <div class="row-gap">
              <h2 class="panel-title">${escapeHtml(station?.name || selectedStationId)}</h2>
              <span class="mono text-xs muted">${escapeHtml(station?.id || '')}</span>
              ${stationStatusBadge(station?.status)}
            </div>
            <div class="row-gap">
              ${freshnessBadge(isFresh, ageMin, isFresh ? 'TELEMETRY FRESH' : 'TELEMETRY STALE')}
              <span class="badge badge--neutral mono">${escapeHtml(station?.ready_batteries_count ?? 0)} ready packs</span>
            </div>
          </div>
          <div class="panel-body stack-md">
            <div class="bay-row" style="max-width:460px;">${renderStationBayTiles(station?.bays || [])}</div>
            ${
              tel
                ? `
                <div class="grid-telemetry">
                  <div class="metric-box">
                    <div class="metric-box__label">Mains Voltage</div>
                    <div class="metric-box__value${tel.mains_voltage_v < 195 || tel.mains_voltage_v > 255 ? ' metric-box__value--danger' : ''}">${escapeHtml(Number(tel.mains_voltage_v).toFixed(1))} V</div>
                  </div>
                  <div class="metric-box">
                    <div class="metric-box__label">Output Voltage</div>
                    <div class="metric-box__value">${escapeHtml(Number(tel.output_voltage_v).toFixed(1))} V</div>
                  </div>
                  <div class="metric-box">
                    <div class="metric-box__label">Output Current</div>
                    <div class="metric-box__value">${escapeHtml(Number(tel.output_current_a).toFixed(1))} A</div>
                  </div>
                  <div class="metric-box">
                    <div class="metric-box__label">Pack Temp</div>
                    <div class="metric-box__value${tel.pack_temp_c > 45 ? ' metric-box__value--danger' : ''}">${escapeHtml(Number(tel.pack_temp_c).toFixed(1))} °C</div>
                  </div>
                  <div class="metric-box">
                    <div class="metric-box__label">Error Code</div>
                    <div class="metric-box__value${tel.error_code ? ' metric-box__value--amber' : ' metric-box__value--emerald'}" style="font-size:13px;">${escapeHtml(tel.error_code || 'NONE')}</div>
                  </div>
                  <div class="metric-box">
                    <div class="metric-box__label">Observed</div>
                    <div class="metric-box__value" style="font-size:13px;">${escapeHtml(formatRelativeTime(tel.observed_at))}</div>
                  </div>
                </div>
              `
                : `<div class="muted text-sm">No simulated telemetry snapshot available for this station yet.</div>`
            }
          </div>
        </section>

        <div class="grid-partner">
          <div class="section-stack">
            ${
              inc
                ? `
                <section class="panel">
                  <div class="panel-header">
                    <div class="row-gap">
                      <span class="mono fw-700">${escapeHtml(inc.code)}</span>
                      ${stateBadge(inc.state)}
                      ${severityBadge(inc.severity)}
                      ${inc.safety_locked ? '<span class="badge badge--danger badge--mono">SAFETY LOCK</span>' : ''}
                    </div>
                    <button type="button" class="btn btn--xs" id="partner-open-detail">Full Detail</button>
                  </div>
                  <div class="panel-body stack-md">
                    <div>
                      <div class="fw-700" style="font-size:15px;">${escapeHtml(inc.title)}</div>
                      <div class="text-sm secondary" style="margin-top:3px;">${escapeHtml(inc.description)}</div>
                      <div class="text-xs muted" style="margin-top:6px;">
                        Category: <span class="mono">${escapeHtml(CATEGORY_LABELS[inc.category] || inc.category)}</span> · Bays: <span class="mono">${escapeHtml(getAffectedBays(inc).join(', '))}</span>
                      </div>
                    </div>

                    ${
                      inc.safety_locked
                        ? `<div class="banner banner--danger">
                            <div class="banner__content">
                              <div class="banner__title">Guided checks disabled by Safety Gate</div>
                              <div>Keep at least 2m clearance from the affected bays. Do not touch connectors or reset breakers. Await certified technician dispatch.</div>
                            </div>
                          </div>`
                        : `
                        <div>
                          <h3 class="subhead">Approved Non-Invasive Checks</h3>
                          <div class="check-list">
                            ${checksToShow
                              .map((chk) => {
                                const done = execByCheck[chk.id];
                                return `
                                  <div class="check-item">
                                    <div class="check-item__head">
                                      <div>
                                        <span class="check-item__title">${escapeHtml(chk.title)}</span>
                                        <span class="badge badge--neutral badge--mono" style="margin-left:6px;">${escapeHtml(chk.id)}</span>
                                      </div>
                                      ${
                                        done
                                          ? `<span class="badge ${done.outcome === 'PASS' ? 'badge--emerald' : done.outcome === 'FAIL' ? 'badge--danger' : 'badge--amber'} badge--mono">${escapeHtml(done.outcome)}</span>`
                                          : `<span class="text-xs muted">~${escapeHtml(chk.estimated_minutes || 2)}m</span>`
                                      }
                                    </div>
                                    <p class="check-item__desc">${escapeHtml(chk.instruction)}</p>
                                    <form class="check-item__controls" data-check-form="${escapeHtml(chk.id)}">
                                      <input class="input" name="note" type="text" placeholder="Optional observation note…" style="flex:1;min-width:160px;padding:6px 9px;font-size:12.5px;" />
                                      <button type="submit" name="outcome" value="PASS" class="btn btn--xs" style="border-color:var(--accent);color:var(--accent);">PASS</button>
                                      <button type="submit" name="outcome" value="FAIL" class="btn btn--xs btn--danger-outline">FAIL</button>
                                      <button type="submit" name="outcome" value="UNABLE" class="btn btn--xs">UNABLE</button>
                                    </form>
                                  </div>
                                `;
                              })
                              .join('')}
                          </div>
                        </div>
                      `
                    }
                  </div>
                </section>
              `
                : `
                <section class="panel">
                  <div class="panel-body">
                    <div class="empty-state">
                      <strong>No active incident at ${escapeHtml(station?.name || selectedStationId)}.</strong>
                      <span>All bays appear healthy. Use "+ Report Fault" if an operator notices an issue.</span>
                    </div>
                  </div>
                </section>
              `
            }
          </div>

          <div class="section-stack">
            <div class="banner banner--danger">
              <div class="banner__content">
                <div class="banner__title">What Partners Must Never Do</div>
                <ul class="banner__list">
                  <li>Never open, unscrew, or dismantle charger enclosures or cabinets.</li>
                  <li>Never force, hold, or tape a tripped MCB/RCCB breaker UP.</li>
                  <li>Never handle, pry, or force-charge swollen, venting, or hot battery packs.</li>
                  <li>Never touch metal dock pins or internal wiring during suspected faults.</li>
                </ul>
              </div>
            </div>

            ${
              inc
                ? `
                <section class="panel">
                  <div class="panel-header">
                    <h2 class="panel-title">Missing Info &amp; Site Observations</h2>
                  </div>
                  <div class="panel-body stack-md">
                    ${
                      missingQuestions.length
                        ? `<div class="banner banner--amber">
                            <div class="banner__content">
                              <div class="banner__title">Requested by Triage Agent</div>
                              <ul class="banner__list">${missingQuestions.map((q) => `<li>${escapeHtml(q)}</li>`).join('')}</ul>
                            </div>
                          </div>`
                        : `<div class="text-xs muted">No outstanding triage questions. You can still submit additional site observations below.</div>`
                    }
                    <form id="partner-info-form" class="stack-sm">
                      <div class="form-grid">
                        <div class="form-field">
                          <label class="form-label" for="pi-led">Front LED Color</label>
                          <select class="select" id="pi-led" name="led_color">
                            <option value="amber_blink">Amber blinking</option>
                            <option value="solid_green">Solid green</option>
                            <option value="solid_red">Solid red</option>
                            <option value="dark">Dark / off</option>
                          </select>
                        </div>
                        <div class="form-field">
                          <label class="form-label" for="pi-bays">Other Bays Working?</label>
                          <select class="select" id="pi-bays" name="other_bays_working">
                            <option value="yes">Yes — adjacent bays online</option>
                            <option value="no">No — station-wide outage</option>
                          </select>
                        </div>
                        <div class="form-field">
                          <label class="form-label" for="pi-odor">Burnt Odor / Smoke?</label>
                          <select class="select" id="pi-odor" name="burnt_odor_or_smoke">
                            <option value="no">No odor or smoke</option>
                            <option value="yes - burnt smell observed">Yes — burnt smell / smoke</option>
                          </select>
                        </div>
                        <div class="form-field">
                          <label class="form-label" for="pi-breaker">Main Breaker Position</label>
                          <select class="select" id="pi-breaker" name="breaker_status">
                            <option value="UP">UP (normal)</option>
                            <option value="DOWN">DOWN (tripped)</option>
                          </select>
                        </div>
                      </div>
                      <div class="form-field">
                        <label class="form-label" for="pi-notes">Additional Notes</label>
                        <textarea class="textarea" id="pi-notes" name="notes" placeholder="Describe what you observe from a safe distance…"></textarea>
                      </div>
                      <div>
                        <button type="submit" class="btn btn--primary btn--sm">Submit Info Evidence</button>
                      </div>
                    </form>
                  </div>
                </section>

                <section class="panel">
                  <div class="panel-header">
                    <h2 class="panel-title">Quick Partner Actions</h2>
                  </div>
                  <div class="panel-body stack-sm">
                    <form id="partner-repair-note" class="stack-sm">
                      <label class="form-label" for="pr-summary">Record Simple Remediation Note</label>
                      <input class="input" id="pr-summary" name="summary" type="text" placeholder="e.g., Reseated external dock plug; bay LED returned green" required minlength="5" />
                      <div class="btn-group">
                        <button type="submit" class="btn btn--sm">Log Repair Note</button>
                        <button type="button" class="btn btn--info-outline btn--sm" id="partner-run-verify">Run Fresh Verification</button>
                        <button type="button" class="btn btn--ghost btn--sm" id="partner-goto-detail">Open Incident Detail →</button>
                      </div>
                    </form>
                  </div>
                </section>
              `
                : ''
            }
          </div>
        </div>
      </div>
    `;

    container.querySelector('#partner-station-select')?.addEventListener('change', (e) => {
      selectedStationId = e.target.value;
      ctx.selectedPartnerStationId = selectedStationId;
      lastError = null;
      loadAndRender();
    });

    container.querySelector('#partner-report-btn')?.addEventListener('click', () => {
      openNewFaultModal({
        stations,
        defaultStationId: selectedStationId,
        onCreated: () => loadAndRender(),
      });
    });

    if (inc) {
      const openDet = () => ctx.openIncident(inc.id || inc.code);
      container.querySelector('#partner-open-detail')?.addEventListener('click', openDet);
      container.querySelector('#partner-goto-detail')?.addEventListener('click', openDet);

      container.querySelectorAll('[data-check-form]').forEach((form) => {
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          lastError = null;
          const checkId = form.getAttribute('data-check-form');
          const outcome = e.submitter?.value || 'PASS';
          const note = form.note.value.trim();
          try {
            await api.executeCheck(inc.id || inc.code, {
              check_id: checkId,
              outcome,
              actor_role: 'partner',
              actor_name: inc.reporter_name || 'Site Partner',
              ...(note ? { note } : {}),
            });
            toast(`Recorded ${checkId}: ${outcome}.`, { type: outcome === 'PASS' ? 'success' : 'warn' });
            await loadAndRender();
          } catch (err) {
            lastError = err;
            draw({ stations, station, incidents, incidentBundle, catalog });
          }
        });
      });

      container.querySelector('#partner-info-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        lastError = null;
        const fd = new FormData(e.target);
        try {
          await api.submitInfo(inc.id || inc.code, {
            actor_role: 'partner',
            actor_name: inc.reporter_name || 'Site Partner',
            answers: {
              led_color: fd.get('led_color'),
              other_bays_working: fd.get('other_bays_working'),
              burnt_odor_or_smoke: fd.get('burnt_odor_or_smoke'),
              breaker_status: fd.get('breaker_status'),
              notes: (fd.get('notes') || '').trim(),
            },
          });
          toast('Site observations recorded and re-checked by Safety Gate.', { type: 'success' });
          await loadAndRender();
        } catch (err) {
          lastError = err;
          draw({ stations, station, incidents, incidentBundle, catalog });
        }
      });

      container.querySelector('#partner-repair-note')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        lastError = null;
        const summary = e.target.summary.value.trim();
        try {
          await api.recordRepairEvidence(inc.id || inc.code, {
            actor_role: 'partner',
            actor_name: inc.reporter_name || 'Site Partner',
            summary,
            ready_for_verification: true,
          });
          toast('Remediation note recorded.', { type: 'success' });
          await loadAndRender();
        } catch (err) {
          lastError = err;
          draw({ stations, station, incidents, incidentBundle, catalog });
        }
      });

      container.querySelector('#partner-run-verify')?.addEventListener('click', async () => {
        lastError = null;
        try {
          const res = await api.runVerification(inc.id || inc.code, {
            actor_role: 'partner',
            actor_name: inc.reporter_name || 'Site Partner',
            mode: 'AUTO',
            note: 'Partner-triggered fresh simulated health check',
          });
          const passed = res?.verification_check?.result === 'PASS' && res?.gate?.allowed;
          toast(
            passed ? 'Fresh health verification PASSED!' : `Verification blocked: ${(res?.gate?.reasons || []).join('; ') || 'check failed'}`,
            { type: passed ? 'success' : 'error' }
          );
          await loadAndRender();
        } catch (err) {
          lastError = err;
          draw({ stations, station, incidents, incidentBundle, catalog });
        }
      });
    }
  }

  await loadAndRender();
}
