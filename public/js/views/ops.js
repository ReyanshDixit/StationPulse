import { api } from '../api.js';
import {
  CATEGORY_LABELS,
  STATE_LABELS,
  escapeHtml,
  formatDateTime,
  formatRelativeTime,
  freshnessBadge,
  getAffectedBays,
  isAuditValid,
  openModal,
  renderErrorBanner,
  renderLoading,
  renderStationBayTiles,
  stateBadge,
  stationStatusBadge,
  toast,
  truncHash,
} from '../components.js';
import { routeGuard } from './view-policy.js';

const SYMPTOM_OPTIONS = [
  { id: 'no_current', label: 'No current' },
  { id: 'amber_blink', label: 'Amber LED blink' },
  { id: 'single_bay', label: 'Single bay only' },
  { id: 'mains_trip', label: 'Mains breaker tripped' },
  { id: 'burnt_odor', label: 'Burnt odor' },
  { id: 'overheat', label: 'High temperature' },
  { id: 'stalls_at_60_soc', label: 'Stalls near 60% SOC' },
  { id: 'network_drop', label: 'Telemetry offline' },
];

export function openNewFaultModal({ stations, defaultStationId = 'STN-NCR-01', reporterRole = 'ops', authenticatedUser = null, onCreated }) {
  const actualRole=reporterRole==='partner'?'partner':'ops';
  const reporterName=authenticatedUser?.username || (actualRole==='ops'?'Simulated Ops':'Simulated partner');
  if(!stations.length)return;
  defaultStationId=stations.find(s=>s.id===defaultStationId)?.id||stations[0].id;
  const stationOptions = stations
    .map((s) => `<option value="${escapeHtml(s.id)}"${s.id === defaultStationId ? ' selected' : ''}>${escapeHtml(s.name)} (${escapeHtml(s.id)})</option>`)
    .join('');

  const buildBayCheckboxes = (stationId, checked = ['B2']) => {
    const st = stations.find((s) => s.id === stationId) || stations[0];
    const bays = st?.bays?.length ? st.bays.map((b) => b.bay_code || b.id?.split(':').pop()) : [];
    return bays
      .map((code) => {
        const isOn = checked.includes(code);
        return `
          <label class="chip-toggle${isOn ? ' is-checked' : ''}">
            <input type="checkbox" name="bay_id" value="${escapeHtml(code)}"${isOn ? ' checked' : ''} />
            <span class="mono">${escapeHtml(code)}</span>
          </label>
        `;
      })
      .join('');
  };

  const bodyHtml = `
    <div id="fault-modal-error"></div>
    <div class="preset-row">
      <span class="preset-row__label">Presets</span>
      <button type="button" class="btn btn--xs" data-preset="normal">Simulated charger fault</button>
      <button type="button" class="btn btn--xs" data-preset="duplicate">Duplicate of INC-1001</button>
      <button type="button" class="btn btn--xs btn--danger-outline" data-preset="hazard">Simulated safety hazard</button>
    </div>

    <form id="new-fault-form" class="form-grid">
      <div class="form-field">
        <label class="form-label" for="nf-station">Station</label>
        <select class="select" id="nf-station" name="station_id" required>${stationOptions}</select>
      </div>
      <div class="form-field">
        <label class="form-label" for="nf-category">Fault category</label>
        <select class="select" id="nf-category" name="category" required>
          ${Object.entries(CATEGORY_LABELS)
            .map(([k, v]) => `<option value="${escapeHtml(k)}">${escapeHtml(v)}</option>`)
            .join('')}
        </select>
      </div>

      <div class="form-field form-field--full">
        <span class="form-label">Affected bays (select at least one)</span>
        <div class="chip-select-row" id="nf-bays">${buildBayCheckboxes(defaultStationId, ['B3'])}</div>
      </div>

      <div class="form-field form-field--full">
        <label class="form-label" for="nf-title">Fault title</label>
        <input class="input" id="nf-title" name="title" type="text" required minlength="5" maxlength="140" placeholder="e.g., Bay B3 charger indicator dark after swap" />
      </div>

      <div class="form-field form-field--full">
        <label class="form-label" for="nf-desc">Description</label>
        <textarea class="textarea" id="nf-desc" name="description" required minlength="5" maxlength="2000" placeholder="Describe the simulated fault observations…"></textarea>
      </div>

      <div class="form-field">
        <label class="form-label" for="nf-severity">Initial severity</label>
        <select class="select" id="nf-severity" name="severity">
          <option value="LOW">Low</option>
          <option value="MEDIUM" selected>Medium</option>
          <option value="HIGH">High</option>
          <option value="CRITICAL">Critical</option>
        </select>
      </div>

      <div class="form-field">
        <label class="form-label" for="nf-role">Reporter role</label>
        <input class="input" id="nf-role" value="${actualRole==='ops'?'Operations':'Partner'}" readonly />
        <input type="hidden" name="reporter_role" value="${actualRole}" />
      </div>

      <div class="form-field form-field--full">
        <label class="form-label" for="nf-reporter">Reporter name</label>
        <input class="input" id="nf-reporter" name="reporter_name" type="text" required minlength="2" maxlength="80" value="${escapeHtml(reporterName)}"${authenticatedUser?' readonly':''} />
      </div>

      <div class="form-field form-field--full">
        <span class="form-label">Observed symptoms</span>
        <div class="chip-select-row" id="nf-symptoms">
          ${SYMPTOM_OPTIONS.map(
            (s) => `
            <label class="chip-toggle">
              <input type="checkbox" name="symptom" value="${escapeHtml(s.id)}" />
              <span>${escapeHtml(s.label)}</span>
            </label>
          `
          ).join('')}
        </div>
      </div>

      <div class="form-field form-field--full" ${actualRole==='ops'?'':'style="display:none"'}>
        <label class="checkbox-row">
          <input type="checkbox" id="nf-force-new" name="force_new" />
          <span><strong>Justified separate incident</strong> (override duplicate detection)</span>
        </label>
        <input class="input" id="nf-force-reason" name="force_reason" type="text" maxlength="300" aria-label="Reason for overriding duplicate detection" placeholder="Required justification…" style="display:none;margin-top:4px;" />
      </div>
    </form>
  `;

  const footerHtml = `
    <button type="button" class="btn" data-modal-close>Cancel</button>
    <button type="submit" form="new-fault-form" class="btn btn--primary" id="nf-submit-btn">Submit fault report</button>
  `;

  const modal = openModal({ title: 'Report station fault', bodyHtml, footerHtml });
  const form = modal.root.querySelector('#new-fault-form');
  const errBox = modal.root.querySelector('#fault-modal-error');
  const baysWrap = modal.root.querySelector('#nf-bays');
  const forceCb = modal.root.querySelector('#nf-force-new');
  const forceReason = modal.root.querySelector('#nf-force-reason');

  const wireChipToggles = (container) => {
    container.querySelectorAll('.chip-toggle input').forEach((inp) => {
      inp.addEventListener('change', () => {
        inp.closest('.chip-toggle')?.classList.toggle('is-checked', inp.checked);
      });
    });
  };
  wireChipToggles(modal.root);

  forceCb?.addEventListener('change', () => {
    if (forceReason) forceReason.style.display = forceCb.checked ? 'block' : 'none';
  });

  const setStationAndBays = (stationId, bays) => {
    const chosen=stations.find(s=>s.id===stationId)||stations[0];
    form.station_id.value=chosen.id;
    baysWrap.innerHTML=buildBayCheckboxes(chosen.id,bays);
    wireChipToggles(baysWrap);
  };

  const setSymptoms = (ids) => {
    form.querySelectorAll('input[name="symptom"]').forEach((inp) => {
      inp.checked = ids.includes(inp.value);
      inp.closest('.chip-toggle')?.classList.toggle('is-checked', inp.checked);
    });
  };

  form.station_id.addEventListener('change', () => {
    baysWrap.innerHTML = buildBayCheckboxes(form.station_id.value, ['B1']);
    wireChipToggles(baysWrap);
  });

  modal.root.querySelectorAll('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = btn.getAttribute('data-preset');
      errBox.innerHTML = '';
      if (p === 'normal') {
        setStationAndBays('STN-NCR-04', ['B1']);
        form.category.value = 'CHARGER_FAULT';
        form.severity.value = 'MEDIUM';
        form.title.value = 'Simulated B1 charger blinking amber with no charge current';
        form.description.value = 'Synthetic B1 charger fault, amber status recorded. No smoke, burning smell, or visible damage in the fixture.';
        form.reporter_role.value = actualRole;
        form.reporter_name.value = reporterName;
        form.force_new.checked = false;
        forceReason.style.display = 'none';
        setSymptoms(['no_current', 'amber_blink', 'single_bay']);
      } else if (p === 'duplicate') {
        setStationAndBays('STN-NCR-01', ['B2']);
        form.category.value = 'CONNECTOR_ISSUE';
        form.severity.value = 'MEDIUM';
        form.title.value = 'Bay B2 still not charging pack';
        form.description.value = 'Second report for Sector 18 Hub Bay B2 not drawing charge current. Pack SOC remains stuck and amber LED blinks.';
        form.reporter_role.value = actualRole;
        form.reporter_name.value = reporterName;
        form.force_new.checked = false;
        forceReason.style.display = 'none';
        setSymptoms(['no_current', 'amber_blink']);
      } else if (p === 'hazard') {
        setStationAndBays('STN-NCR-05', ['B2']);
        form.category.value = 'THERMAL_ALERT';
        form.severity.value = 'CRITICAL';
        form.title.value = 'Burnt odor and smoke wisps from Bay B2 charger';
        form.description.value = 'Synthetic hazard reported: burnt odor and smoke in simulated Bay B2 charger fixture.';
        form.reporter_role.value = actualRole;
        form.reporter_name.value = reporterName;
        form.force_new.checked = false;
        forceReason.style.display = 'none';
        setSymptoms(['burnt_odor', 'mains_trip', 'overheat']);
      }
      toast('Preset loaded into form.', { type: 'info', durationMs: 2200 });
    });
  });

  let submitting=false;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if(submitting)return;
    errBox.innerHTML = '';
    const bayIds = [...form.querySelectorAll('input[name="bay_id"]:checked')].map((i) => i.value);
    if (!bayIds.length) {
      errBox.innerHTML = renderErrorBanner('Please select at least one affected bay.', 'Validation error');
      return;
    }
    const symptoms = [...form.querySelectorAll('input[name="symptom"]:checked')].map((i) => i.value);
    const payload = {
      station_id: form.station_id.value,
      affected_bay_ids: bayIds,
      category: form.category.value,
      severity: form.severity.value,
      title: form.title.value.trim(),
      description: form.description.value.trim(),
      reporter_role: actualRole,
      reporter_name: authenticatedUser ? reporterName : form.reporter_name.value.trim(),
      symptoms,
    };
    if (actualRole==='ops'&&form.force_new.checked) {
      const justification=form.force_reason.value.trim();
      if(justification.length<5){errBox.innerHTML=renderErrorBanner('Provide a justification for a separate incident.','Validation error');return;}
      payload.force_new=true;payload.force_reason=justification;
    }

    const submitBtn = modal.root.querySelector('#nf-submit-btn');
    submitting=true;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Submitting…';
    modal.setBusy(true);
    form.inert=true;
    const presets=[...modal.root.querySelectorAll('[data-preset]')];
    presets.forEach(btn=>btn.disabled=true);
    try {
      const result = await api.createIncident(payload);
      modal.close(true);
      if (result.duplicate) {
        toast(`Deduplicated into existing ${result.incident.code} (duplicate count incremented).`, { type: 'warn', durationMs: 6000 });
      } else if (result.incident?.safety_locked) {
        toast(`${result.incident.code} created & SAFETY LOCKED — escalated for human ops approval.`, { type: 'error', durationMs: 6500 });
      } else {
        toast(`${result.incident.code} created and triaged (${STATE_LABELS[result.incident.state] || result.incident.state}).`, { type: 'success' });
      }
      if (onCreated) onCreated(result);
    } catch (err) {
      errBox.innerHTML = renderErrorBanner(err, 'Could not submit fault report');
      submitting=false;
      form.inert=false;
      presets.forEach(btn=>btn.disabled=false);
      modal.setBusy(false);
      submitBtn.disabled = false;
      submitBtn.textContent = 'Submit fault report';
    }
  });
}

export async function renderOpsView(container, ctx) {
  container.classList.remove('app-main--narrow');
  container.innerHTML = renderLoading('Loading operations control plane…');

  const guard=routeGuard(ctx);
  let stateFilter = '';
  let auditVerifyResult = null;
  let lastError = null;
  let mutationPending=false, auditPending=false;
  let page=0;
  const pageSize=25;

  async function loadAndRender() {
    const ticket=guard.next();
    if(!guard.current(ticket))return;
    container.innerHTML=renderLoading('Loading operations control plane…');
    try {
      const [dashboard, auditRes] = await Promise.all([
        api.getDashboard(),
        api.getAudit({ limit: 25 }),
      ]);
      if(!guard.current(ticket))return;
      auditVerifyResult=null;
      ctx.updateAuditBadge(auditRes.chain_status || dashboard.audit_summary);
      draw(dashboard, auditRes,ticket);
    } catch (err) {
      if(!guard.current(ticket))return;
      container.innerHTML = `
        <div class="section-stack">
          ${renderErrorBanner(err, 'Operations dashboard failed to load')}
          <div><button type="button" class="btn btn--primary" id="ops-retry-btn">Retry</button></div>
        </div>
      `;
      container.querySelector('#ops-retry-btn')?.addEventListener('click', loadAndRender);
    }
  }

  function draw(dashboard, auditRes,ticket) {
    const k = dashboard.kpis || {};
    const stations = dashboard.stations || [];
    const allIncidents = dashboard.incidents || [];
    const incidents = stateFilter ? allIncidents.filter((i) => i.state === stateFilter) : allIncidents;
    const auditEvents = auditRes.events || auditRes.items || auditRes || [];
    const chainStatus = auditVerifyResult || auditRes.chain_status || dashboard.audit_summary || {};
    const chainValid = isAuditValid(chainStatus);
    const pages=Math.max(1,Math.ceil(incidents.length/pageSize));
    page=Math.min(page,pages-1);
    const visibleIncidents=incidents.slice(page*pageSize,(page+1)*pageSize);

    const kpiHtml = `
      <div class="kpi-strip" aria-label="Simulated operations KPIs">
        <div class="kpi-cell">
          <span class="kpi-label">Active incidents</span>
          <span class="kpi-value">${escapeHtml(k.active_incidents ?? 0)}</span>
          <span class="kpi-foot">${escapeHtml(k.critical_escalated ?? 0)} critical / escalated</span>
        </div>
        <div class="kpi-cell">
          <span class="kpi-label">Unavailable bays</span>
          <span class="kpi-value">${escapeHtml(k.unavailable_bays ?? 0)} <span class="muted text-sm">/ ${escapeHtml(k.total_bays ?? 0)}</span></span>
        </div>
        <div class="kpi-cell">
          <span class="kpi-label">Avg restoration time</span>
          <span class="kpi-value">${k.avg_sim_ttr_min !== null && k.avg_sim_ttr_min !== undefined ? `${escapeHtml(Number(k.avg_sim_ttr_min).toFixed(1))} min` : '—'}</span>
        </div>
      </div>
      <div class="kpi-secondary" aria-label="Additional simulated capacity and gate metrics">
        <span>Swaps/hr lost <strong class="tabular">${escapeHtml(k.sim_affected_swaps_per_hour ?? 0)}</strong></span>
        <span>Blocked cases <strong class="tabular">${escapeHtml(k.gate_blocked_incidents ?? 0)}</strong></span>
      </div>
    `;

    const incidentRows = visibleIncidents.length
      ? visibleIncidents.map(inc => {
          const bays = getAffectedBays(inc);
          const locked = Boolean(inc.safety_locked);
          const dupCount = Number(inc.duplicate_count || 0);
          const severity = String(inc.severity || 'MEDIUM').toLowerCase();
          const severityClass = ['low', 'medium', 'high', 'critical'].includes(severity) ? severity : 'medium';
          const station = inc.station_name || inc.station_id;
          const category = CATEGORY_LABELS[inc.category] || inc.category;
          const age = formatRelativeTime(inc.updated_at || inc.created_at);
          const capacity = inc.affected_capacity_slots ?? bays.length * 4;
          const stateName = STATE_LABELS[inc.state] || inc.state;
          const accessibleLabel = `Open incident ${inc.code}: ${inc.title}, ${stateName}, ${station}, severity ${severity}${locked ? ', safety lock active' : ''}, bays ${bays.join(', ') || 'none'}, ${capacity} simulated swaps/hr, ${category}, ${age}${dupCount > 0 ? `, ${dupCount} duplicate reports` : ''}`;
          return `
            <li class="incident-row incident-row--${severityClass}${locked ? ' is-locked' : ''}">
              <button type="button" class="incident-open" data-open-incident="${escapeHtml(inc.id || inc.code)}" aria-label="${escapeHtml(accessibleLabel)}" title="${escapeHtml(`Severity: ${severity}`)}">
                <span class="incident-main">
                  ${stateBadge(inc.state)}
                  <strong class="cell-primary">${escapeHtml(inc.title)}</strong>
                  <span class="cell-secondary">${escapeHtml(station)}</span>
                  ${severityClass === 'critical' ? '<span class="badge badge--danger">Critical</span>' : ''}
                  ${locked ? '<span class="badge badge--danger">Safety lock</span>' : ''}
                </span>
                <span class="incident-meta text-xs muted">
                  <span>Bays <span class="mono">${escapeHtml(bays.join(', ') || '—')}</span></span>
                  <span class="tabular">${escapeHtml(capacity)} swaps/hr</span>
                  ${severityClass === 'critical' ? '' : `<span class="severity-label" aria-hidden="true" title="${escapeHtml(severityClass[0].toUpperCase()+severityClass.slice(1))} severity"></span>`}
                  <span class="mono">${escapeHtml(inc.code)}</span>
                  <span>${escapeHtml(category)}</span>
                  <span>${escapeHtml(age)}</span>
                  ${dupCount > 0 ? `<span>${escapeHtml(dupCount)} duplicate${dupCount === 1 ? '' : 's'}</span>` : ''}
                </span>
                <span class="incident-chevron" aria-hidden="true">›</span>
              </button>
            </li>
          `;
        }).join('')
      : '<li class="empty-state">No incidents match this filter.</li>';

    const stationCards = stations
      .map((st) => {
        const fresh = st.telemetry_fresh===true;
        return `
          <div class="station-card">
            <div class="station-card__head">
              <div>
                <div class="station-card__name">${escapeHtml(st.name)}</div>
                <div class="station-card__id">${escapeHtml(st.id)} · ${escapeHtml(st.area || '')}</div>
              </div>
              ${stationStatusBadge(st.status)}
            </div>
            <div class="bay-row">${renderStationBayTiles(st.bays || [])}</div>
            <div class="station-card__foot">
              <span>${freshnessBadge(fresh, st.telemetry_age_minutes)}</span>
              <span class="ready-pack"><strong class="mono">${escapeHtml(st.ready_batteries_count ?? 0)}</strong><span>ready packs</span></span>
            </div>
          </div>
        `;
      })
      .join('');

    const auditValue = (value, short, label) => {
      if (!value) return '—';
      const full = String(value);
      return full === short ? escapeHtml(full) : `<details class="audit-disclosure"><summary class="audit-hash mono" aria-label="${escapeHtml(label + ': ' + short)}">${escapeHtml(short)}</summary><code class="audit-full">${escapeHtml(full)}</code></details>`;
    };
    const incidentCodeById = new Map(allIncidents.map((i) => [i.id, i.code]));
    const auditRows = (Array.isArray(auditEvents) ? auditEvents : [])
      .slice(0, 25)
      .map(
        (ev) => {
          const incLabel = ev.incident_code || (ev.incident_id ? incidentCodeById.get(ev.incident_id) || ev.incident_id : '—');
          return `
        <tr>
          <td class="mono muted">#${escapeHtml(ev.seq)}</td>
          <td class="audit-event"><span class="mono text-xs">${escapeHtml(ev.event_type)}</span></td>
          <td class="audit-transition mono text-xs">${ev.from_state || ev.to_state ? `${escapeHtml(ev.from_state || '∅')} → ${escapeHtml(ev.to_state || '∅')}` : '—'}</td>
          <td>
            <div class="audit-actor text-sm fw-600">${escapeHtml(ev.actor_name)}</div>
            <div class="text-xs muted">${escapeHtml(ev.actor_role)}</div>
          </td>
          <td class="audit-incident mono text-xs">${ev.incident_id ? auditValue(ev.incident_id, String(incLabel), `Full incident identifier for audit event ${ev.seq}`) : '—'}</td>
          <td class="audit-hash">${auditValue(ev.prev_hash, truncHash(ev.prev_hash, 12), `Previous hash for audit event ${ev.seq}`)}</td>
          <td class="audit-hash">${auditValue(ev.event_hash, truncHash(ev.event_hash, 12), `Event hash for audit event ${ev.seq}`)}</td>
          <td class="audit-time text-xs muted mono">${escapeHtml(formatDateTime(ev.created_at))}</td>
        </tr>
      `;
        }
      )
      .join('');

    container.innerHTML = `
      <div class="section-stack">
        <div class="page-header">
          <div>
            <h1 class="page-title">Operations Recovery Control</h1>
            <p class="page-subtitle">Monitor simulated faults and capacity across Delhi NCR swap stations.</p>
          </div>
          <div class="page-actions">
            <button type="button" class="btn" id="ops-refresh-btn">Refresh</button>
            <button type="button" class="btn btn--primary" id="ops-new-fault-btn"${chainValid?'':' disabled'}>+ New fault report</button>
          </div>
        </div>

        ${lastError ? renderErrorBanner(lastError) : ''}
        ${kpiHtml}

        <section class="panel">
          <div class="panel-header">
            <h2 class="panel-title">Incident queue${stateFilter ? ` <span class="panel-meta">${escapeHtml(incidents.length)} cases</span>` : ''}</h2>
            <div class="row-gap">
              <label class="text-xs muted fw-600" for="ops-state-filter">State</label>
              <select class="select" id="ops-state-filter" >
                <option value="">All states (${allIncidents.length})</option>
                ${Object.entries(STATE_LABELS)
                  .map(([k, v]) => `<option value="${escapeHtml(k)}"${stateFilter === k ? ' selected' : ''}>${escapeHtml(v)}</option>`)
                  .join('')}
              </select>
            </div>
          </div>
          <div class="panel-body panel-body--flush">
            <ul class="incident-list" aria-label="Incidents">${incidentRows}</ul>${pages>1?`<nav class="row-between panel-body" aria-label="Incident queue pages"><button type="button" class="btn btn--sm" id="ops-page-prev"${page===0?' disabled':''}>Previous</button><span class="text-sm muted">Page ${page+1} of ${pages}</span><button type="button" class="btn btn--sm" id="ops-page-next"${page+1>=pages?' disabled':''}>Next</button></nav>`:''}
          </div>
        </section>

        <section class="panel">
          <div class="panel-header">
            <h2 class="panel-title">Station Health Overview</h2>
            <form id="ops-sim-tel-form" class="inline-toolbar">
              <select class="select" name="station_id"  aria-label="Station for simulated telemetry">
                ${stations.map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.id)} — ${escapeHtml(s.name)}</option>`).join('')}
              </select>
              <select class="select" name="bay_id"  aria-label="Bay for simulated telemetry">
                ${(stations[0]?.bays||[]).map(b=>`<option value="${escapeHtml(b.bay_code)}">Bay ${escapeHtml(b.bay_code)}</option>`).join('')}
              </select>
              <select class="select" name="preset"  aria-label="Telemetry preset">
                <option value="HEALTHY">Healthy</option>
                <option value="FAULT_CONNECTOR">Connector fault</option>
                <option value="POWER_OUTAGE">Power outage</option>
                <option value="THERMAL_SPIKE">Thermal spike</option>
                <option value="STALE">Stale (old timestamp)</option>
              </select>
              <button type="submit" class="btn btn--sm"${chainValid?'':' disabled'}>Simulate telemetry</button>
            </form>
          </div>
          <div class="panel-body">
            <div class="grid-stations">${stationCards}</div>
          </div>
        </section>

        <section class="panel">
          <div class="panel-header">
            <div class="row-gap">
              <h2 class="panel-title">Append-only audit trail</h2>
              <span class="panel-meta">${escapeHtml(chainStatus.total_events ?? auditEvents.length)} events</span>${chainValid ? '' : '<span class="badge badge--danger">Audit not verified</span>'}
            </div>
            <button type="button" class="btn btn--sm" id="ops-verify-audit-btn">Verify hash chain</button>
          </div>
          ${
            auditVerifyResult
              ? `<div class="panel-body banner ${auditVerifyResult.valid ? 'banner--emerald' : 'banner--danger'}">
                  <strong>${auditVerifyResult.valid ? 'Verified intact:' : 'Verification failed:'}</strong>
                  ${auditVerifyResult.valid ? `All ${escapeHtml(auditVerifyResult.total_events)} events pass integrity and semantic-history checks. Head: ${auditValue(auditVerifyResult.head_hash, truncHash(auditVerifyResult.head_hash, 18), 'Full audit head hash')}` : escapeHtml(auditVerifyResult.reason || 'Hash mismatch')}
                </div>`
              : ''
          }
          <div class="panel-body panel-body--flush">
            <div class="table-wrap audit-scroll" role="region" aria-label="Audit events" tabindex="0">
              <table class="data-table audit-table">
                <thead>
                  <tr>
                    <th scope="col">Seq</th>
                    <th scope="col">Event Type</th>
                    <th scope="col">Transition</th>
                    <th scope="col">Actor</th>
                    <th scope="col">Incident</th>
                    <th scope="col">Prev Hash</th>
                    <th scope="col">Event Hash</th>
                    <th scope="col">Time</th>
                  </tr>
                </thead>
                <tbody>${auditRows || '<tr><td colspan="8"><div class="empty-state">No audit events recorded yet.</div></td></tr>'}</tbody>
              </table>
            </div>
          </div>
        </section>
      </div>
    `;

    container.querySelector('#ops-page-prev')?.addEventListener('click',()=>{if(!mutationPending&&guard.current(ticket)&&page>0){page--;draw(dashboard,auditRes,ticket);}});
    container.querySelector('#ops-page-next')?.addEventListener('click',()=>{if(!mutationPending&&guard.current(ticket)&&page+1<pages){page++;draw(dashboard,auditRes,ticket);}});
    container.querySelector('#ops-refresh-btn')?.addEventListener('click', () => {
      if(mutationPending||!guard.current(ticket))return;
      lastError = null;
      loadAndRender();
    });

    container.querySelector('#ops-new-fault-btn')?.addEventListener('click', () => {
      if(mutationPending||!guard.current(ticket)||!chainValid)return;
      openNewFaultModal({
        stations, authenticatedUser:ctx.authenticatedUser,
        onCreated: (res) => {
          loadAndRender();
          if (res?.incident) ctx.openIncident(res.incident.id || res.incident.code);
        },
      });
    });

    container.querySelector('#ops-state-filter')?.addEventListener('change', (e) => {
      if(mutationPending||!guard.current(ticket))return;
      stateFilter = e.target.value;page=0;
      draw(dashboard, auditRes,ticket);
    });

    container.querySelector('.incident-list')?.addEventListener('click', (e) => {
      const control = e.target.closest('[data-open-incident]');
      if (!control || !e.currentTarget.contains(control) || !guard.current(ticket)) return;
      const id = control.getAttribute('data-open-incident');
      if (id) ctx.openIncident(id);
    });

    const telemetryForm=container.querySelector('#ops-sim-tel-form');
    telemetryForm?.querySelector('[name="station_id"]')?.addEventListener('change',event=>{
      const station=stations.find(s=>s.id===event.target.value);
      telemetryForm.querySelector('[name="bay_id"]').innerHTML=(station?.bays||[]).map(b=>`<option value="${escapeHtml(b.bay_code)}">Bay ${escapeHtml(b.bay_code)}</option>`).join('');
    });
    telemetryForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if(mutationPending||!guard.current(ticket)||!chainValid)return;
      lastError = null;
      const fd = new FormData(e.target);
      const preset = fd.get('preset');
      const submit=e.target.querySelector('button[type="submit"]');
      if(submit.disabled)return;submit.disabled=true;mutationPending=true;
      const payload = {
        station_id: fd.get('station_id'),
        bay_id: fd.get('bay_id'),
        preset,
        ...(preset === 'STALE' ? { age_minutes: 32 } : { age_minutes: 0 }),
      };
      try {
        await api.simulateTelemetry(payload);
        toast(`Simulated ${preset} telemetry pushed for ${payload.station_id}:${payload.bay_id}.`, { type: preset === 'STALE' ? 'warn' : 'success' });
      } catch (err) {
        lastError = err;
      } finally { mutationPending=false;submit.disabled=false;if(guard.current(ticket))await loadAndRender(); }
    });

    container.querySelector('#ops-verify-audit-btn')?.addEventListener('click', async (event) => {
      if(auditPending||mutationPending||!guard.current(ticket))return;
      auditPending=true;const control=event.currentTarget;control.disabled=true;
      try {
        const res = await api.verifyAudit();
        if(!guard.current(ticket)||mutationPending)return;
        auditVerifyResult = res;
        ctx.updateAuditBadge(res);
        toast(isAuditValid(res) ? `Audit chain verified (${res.total_events} events intact).` : `Audit chain INVALID: ${res.reason}`, {
          type: isAuditValid(res) ? 'success' : 'error',
        });
        await loadAndRender();
      } catch (err) {
        if(guard.current(ticket))toast(err.message, { type: 'error' });
      } finally { auditPending=false;control.disabled=false; }
    });
  }

  await loadAndRender();
}
