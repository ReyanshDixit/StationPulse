import { api } from './api.js';
import { closeActiveModal, escapeHtml, openModal, renderErrorBanner, renderLoading, toast, truncHash } from './components.js';
import { renderOpsView } from './views/ops.js';
import { renderPartnerView } from './views/partner.js';
import { renderTechView } from './views/tech.js';
import { renderDriverView } from './views/driver.js';
import { renderIncidentDetailView } from './views/incident-detail.js';

const viewRoot = document.getElementById('app-view');
const auditBadgeBtn = document.getElementById('audit-badge-btn');
const auditBadgeDot = document.getElementById('audit-badge-dot');
const auditBadgeText = document.getElementById('audit-badge-text');
const readinessDot = document.getElementById('readiness-dot');
const readinessText = document.getElementById('readiness-text');
const resetDemoBtn = document.getElementById('reset-demo-btn');
const roleTabs = [...document.querySelectorAll('.role-tab')];
const roles = ['ops', 'partner', 'tech', 'driver'];
let navigation = 0;
let auditRequest = 0;
let readyRequest = 0;
let resetPending = false;
let auditChecking = false;
const state = { lastRole: 'ops', selectedPartnerStationId: 'STN-NCR-01', selectedDriverStationId: 'STN-NCR-02' };

function validAudit(chain) {
  return Boolean(chain && (chain.valid === true || chain.audit_chain_valid === true) && chain.semantic_history?.valid !== false && chain.hash_valid !== false);
}

function updateAuditBadge(chainStatus) {
  const valid = validAudit(chainStatus);
  const count = chainStatus?.total_events ?? chainStatus?.audit_events_count;
  auditBadgeBtn.classList.toggle('is-invalid', !valid);
  auditBadgeDot.className = `dot ${valid ? 'dot--emerald' : 'dot--danger'}`;
  auditBadgeText.textContent = valid ? `Audit valid${count === undefined ? '' : ` · ${count}`}` : 'Audit blocked';
}

async function refreshAuditBadge() {
  const seq = ++auditRequest;
  try {
    const chain = await api.verifyAudit();
    if (seq === auditRequest) updateAuditBadge(chain);
    return chain;
  } catch {
    if (seq === auditRequest) {
      auditBadgeText.textContent = 'Audit unavailable';
      auditBadgeDot.className = 'dot dot--amber';
      auditBadgeBtn.classList.add('is-invalid');
    }
    return null;
  }
}

async function refreshReadiness() {
  const seq = ++readyRequest;
  try {
    const ready = await api.getReady();
    if (seq !== readyRequest) return;
    const available = ready?.ready === true || ready?.status === 'ready' || ready?.status === 'ok';
    readinessDot.className = `dot ${available ? 'dot--emerald' : 'dot--amber'}`;
    readinessText.textContent = available ? 'Simulation · Ready' : 'Simulation · Check status';
  } catch (err) {
    if (seq !== readyRequest) return;
    readinessDot.className = 'dot dot--danger';
    readinessText.textContent = err.status === 503 ? 'Simulation · Blocked' : 'Simulation · Offline';
  }
}

function parseRoute() {
  const raw = (window.location.hash || '#ops').replace(/^#/, '').trim();
  if (raw.startsWith('incident/')) {
    try {
      const id = decodeURIComponent(raw.slice('incident/'.length));
      if (id) return { type: 'incident', id };
    } catch {}
  }
  return { type: 'role', role: roles.includes(raw) ? raw : 'ops' };
}

function setActiveTab(role) {
  roleTabs.forEach(btn => {
    const active = btn.dataset.role === role;
    btn.classList.toggle('is-active', active);
    if (active) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
  resetDemoBtn.hidden = role !== 'ops';
}

function navigateRole(role) {
  const target = `#${roles.includes(role) ? role : 'ops'}`;
  if (window.location.hash === target) renderCurrentRoute({ moveFocus: true });
  else window.location.hash = target;
}

function makeContext(seq, locationHash, role) {
  const isCurrent = () => navigation === seq && window.location.hash === locationHash && !resetPending;
  return Object.freeze({
    isCurrent,
    get lastRole() { return role; },
    get selectedPartnerStationId() { return state.selectedPartnerStationId; },
    set selectedPartnerStationId(val) { if (isCurrent()) state.selectedPartnerStationId = val; },
    get selectedDriverStationId() { return state.selectedDriverStationId; },
    set selectedDriverStationId(val) { if (isCurrent()) state.selectedDriverStationId = val; },
    updateAuditBadge(chain) { if (isCurrent()) { ++auditRequest; updateAuditBadge(chain); } },
    async refreshAuditBadge() { if (isCurrent()) { refreshReadiness(); return refreshAuditBadge(); } return null; },
    navigateRole(role) { if (isCurrent()) navigateRole(role); },
    openIncident(id) { if (id && isCurrent()) window.location.hash = `#incident/${encodeURIComponent(id)}`; },
  });
}

async function renderCurrentRoute({ moveFocus = false, preserveModal = false } = {}) {
  if (resetPending) return;
  const seq = ++navigation;
  const hash = window.location.hash;
  const route = parseRoute();
  if (route.type === 'role') state.lastRole = route.role;
  const role = state.lastRole;
  if (!preserveModal) closeActiveModal();
  setActiveTab(role);
  const ctx = makeContext(seq, hash, role);
  const outlet = document.createElement('div');
  outlet.className = 'route-view';
  outlet.innerHTML = renderLoading('Opening workspace…');
  viewRoot.replaceChildren(outlet);
  viewRoot.setAttribute('aria-busy', 'true');
  if (moveFocus) viewRoot.focus({ preventScroll: true });
  refreshReadiness();
  try {
    if (route.type === 'incident') await renderIncidentDetailView(outlet, route.id, ctx);
    else if (role === 'partner') await renderPartnerView(outlet, ctx);
    else if (role === 'tech') await renderTechView(outlet, ctx);
    else if (role === 'driver') await renderDriverView(outlet, ctx);
    else await renderOpsView(outlet, ctx);
  } catch (error) {
    if (ctx.isCurrent()) outlet.innerHTML = renderErrorBanner(error, 'Unable to open workspace');
  } finally {
    if (ctx.isCurrent()) viewRoot.setAttribute('aria-busy', 'false');
  }
}

roleTabs.forEach(btn => btn.addEventListener('click', () => navigateRole(btn.dataset.role)));
document.getElementById('brand-home').addEventListener('click', e => { e.preventDefault(); navigateRole('ops'); });
document.getElementById('skip-to-main').addEventListener('click', e => { e.preventDefault(); viewRoot.focus(); });

auditBadgeBtn.addEventListener('click', async () => {
  if (auditChecking || resetPending) return;
  auditChecking = true;
  const seq = navigation;
  auditBadgeBtn.setAttribute('aria-busy', 'true');
  const res = await refreshAuditBadge();
  auditChecking = false;
  auditBadgeBtn.removeAttribute('aria-busy');
  if (seq !== navigation || resetPending) return;
  if (!res) {
    toast('Audit verification is unavailable. Check the local server.', { type: 'error' });
    return;
  }
  const valid = validAudit(res);
  const semantic = res.semantic_history;
  openModal({
    title: 'Audit verification', maxWidth: '480px',
    bodyHtml: `
      <div class="banner ${valid ? 'banner--emerald' : 'banner--danger'}" role="status">
        <div class="banner__content"><div class="banner__title">${valid ? 'Audit valid' : 'Audit blocked'}</div>
        <div>${valid ? 'Hash and incident history checks passed for the current simulation.' : escapeHtml(res.reason || semantic?.reason || 'Audit verification failed. Recovery actions are blocked.')}</div></div>
      </div>
      <div class="stack-sm text-sm">
        <div><strong>Events:</strong> ${escapeHtml(res.total_events ?? 'Unknown')}</div>
        <div><strong>Hash integrity:</strong> ${res.hash_valid === true ? 'Valid' : res.hash_valid === false ? 'Invalid' : 'Unknown'}</div>
        <div><strong>Incident history:</strong> ${semantic?.valid === true ? 'Valid' : semantic?.valid === false ? 'Invalid' : 'Unknown'}</div>
        ${res.head_hash ? `<div><strong>Head:</strong> <span class="mono">${escapeHtml(truncHash(res.head_hash, 32))}</span></div>` : ''}
        ${res.broken_at_seq !== undefined ? `<div><strong>Broken sequence:</strong> ${escapeHtml(res.broken_at_seq)}</div>` : ''}
      </div>
      <p class="text-sm secondary">Audit records are append-only within this local simulation.</p>
    `,
    footerHtml: '<button type="button" class="btn btn--primary" data-modal-close>Done</button>',
  });
});

resetDemoBtn.addEventListener('click', () => {
  if (resetPending || state.lastRole !== 'ops') return;
  const modal = openModal({
    title: 'Start a new simulation?', maxWidth: '460px',
    bodyHtml: `<p class="secondary">Create a separate seeded simulation for the three demo scenarios. The previous database and audit history will be retained; this does not erase or overwrite them.</p><p class="text-sm secondary">Operations approval is required. No real station or technician is affected.</p>`,
    footerHtml: `<button type="button" class="btn" data-modal-close>Cancel</button><button type="button" class="btn btn--primary" id="confirm-reset-btn">Create new simulation</button>`,
  });
  const btn = modal.root.querySelector('#confirm-reset-btn');
  btn?.addEventListener('click', async () => {
    if (resetPending || btn.disabled) return;
    resetPending = true;
    btn.disabled = true;
    modal.setBusy(true);
    btn.textContent = 'Creating…';
    ++navigation; ++auditRequest; ++readyRequest;
    let result = null;
    try {
      result = await api.resetDemo();
      if (!result?.history_preserved || !result.generation_id) {
        result = null;
        throw new Error('The server did not confirm retained history. Verify the database before another attempt.');
      }
      modal.close(true);
      state.selectedPartnerStationId = 'STN-NCR-01'; state.selectedDriverStationId = 'STN-NCR-02';
      updateAuditBadge(result.audit_chain);
    } catch (err) {
      const message = err.status === 409 ? `${err.message} Existing history was not reset. Use a new isolated generation when available.` : err.message;
      toast(message, { type: 'error', durationMs: 8000 });
      modal.setBusy(false);
      btn.disabled = false;
      btn.textContent = 'Create new simulation';
    } finally {
      resetPending = false;
      refreshReadiness(); refreshAuditBadge();
      if (result) {
        window.history.replaceState(null, '', '#ops');
        await renderCurrentRoute();
        openModal({ title: 'New simulation created', maxWidth: '440px',
          bodyHtml: `<p role="status">Previous audit history was retained.</p><div class="stack-sm text-sm"><div>Generation: <strong class="mono">${escapeHtml(result.generation_id)}</strong></div>${result.previous_audit_head ? `<div>Previous head: <span class="mono">${escapeHtml(truncHash(result.previous_audit_head, 32))}</span></div>` : ''}</div>`,
          footerHtml: '<button type="button" class="btn btn--primary" data-modal-close>Done</button>' });
        toast('New isolated simulation is ready.', { type: 'success' });
      } else {
        await renderCurrentRoute({ preserveModal: true });
      }
    }
  });
});

window.addEventListener('hashchange', () => renderCurrentRoute({ moveFocus: true }));
refreshAuditBadge();
renderCurrentRoute();
