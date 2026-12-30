import { api, resetClientSession, setAuthenticationRequiredHandler, setClientPrincipal } from './api.js';
import { normalizeSession, sessionWorkspace, sameSession, sessionIdentity, confirmedLoginSession } from './auth-session.js';
import { closeActiveModal, escapeHtml, openModal, renderErrorBanner, renderLoading, toast, truncHash, isAuditValid } from './components.js';
import { renderOpsView } from './views/ops.js';
import { renderPartnerView } from './views/partner.js';
import { renderTechView } from './views/tech.js';
import { renderDriverView } from './views/driver.js';
import { renderIncidentDetailView } from './views/incident-detail.js';
import { renderAllocationView, renderCustodyView, mayAllocate } from './views/battery-tracks.js';
import { guidedDemoStatus, confirmedDemoRotation, demoDestination, renderDemoWalkthrough } from './demo-guide.js';

const viewRoot = document.getElementById('app-view');
const auditBadgeBtn = document.getElementById('audit-badge-btn');
const auditBadgeDot = document.getElementById('audit-badge-dot');
const auditBadgeText = document.getElementById('audit-badge-text');
const readinessDot = document.getElementById('readiness-dot');
const readinessText = document.getElementById('readiness-text');
const resetDemoBtn = document.getElementById('reset-demo-btn');
const guidedDemoBtn = document.getElementById('guided-demo-btn');
const roleNav = document.querySelector('.role-tabs');
const trackNav = document.getElementById('track-navigation');
const trackTabs = [...trackNav.querySelectorAll('.track-tab')];
const workspaceActions = document.getElementById('workspace-actions');
const identityChip = document.getElementById('session-identity');
const signOutBtn = document.getElementById('sign-out-btn');
const roleTabs = [...document.querySelectorAll('.role-tab')];
const roles = ['ops', 'partner', 'tech', 'driver'];
let navigation = 0;
let auditRequest = 0;
let readyRequest = 0;
let resetPending = false;
let auditChecking = false;
let session = null;
let knownMode = null;
let authOperation = false;
let sessionRequest = 0;
const canOpenWorkspace = () => session?.mode === 'demo' || (session?.mode === 'organization' && session.authenticated);
const organizationMode = () => session?.mode === 'organization';
const state = { lastRole: 'ops', selectedPartnerStationId: 'STN-NCR-01', selectedDriverStationId: 'STN-NCR-02' };

function updateAuditBadge(chainStatus) {
  const valid = isAuditValid(chainStatus);
  const count = chainStatus?.total_events ?? chainStatus?.audit_events_count;
  auditBadgeBtn.classList.toggle('is-invalid', !valid);
  auditBadgeDot.className = `dot ${valid ? 'dot--emerald' : 'dot--danger'}`;
  auditBadgeText.textContent = valid ? `Audit valid${count === undefined ? '' : ` · ${count}`}` : 'Audit blocked';
}

async function refreshAuditBadge() {
  if (!canOpenWorkspace()) return null;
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
  if (!canOpenWorkspace()) return;
  const label = organizationMode() ? 'Organization' : 'Simulation';
  const seq = ++readyRequest;
  try {
    const ready = await api.getReady();
    if (seq !== readyRequest) return;
    const available = ready?.status === 'ready' && ['simulation','organization'].includes(ready?.mode) && isAuditValid(ready.audit_chain);
    readinessDot.className = `dot ${available ? 'dot--emerald' : 'dot--amber'}`;
    readinessText.textContent = available ? `${label} · Ready` : `${label} · Check status`;
  } catch (err) {
    if (seq !== readyRequest) return;
    readinessDot.className = 'dot dot--danger';
    readinessText.textContent = err.status === 503 ? `${label} · Blocked` : `${label} · Offline`;
  }
}

function parseRoute() {
  const raw = (window.location.hash || '#ops').replace(/^#/, '').trim();
  if (raw === 'track/allocate' || raw === 'track/custody') return { type:'track', track:raw.slice(6) };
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
    btn.hidden = organizationMode() && !active;
    btn.classList.toggle('is-active', active);
    if (active) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
  resetDemoBtn.hidden = organizationMode() || role !== 'ops';
  guidedDemoBtn.hidden = organizationMode();
  const route = parseRoute();
  const activeTrack = route.type === 'track' ? route.track : 'recovery';
  trackTabs.forEach(btn=>{
    const valid=btn.dataset.track!=='allocate'||mayAllocate(role);
    btn.hidden=!valid;
    const active=valid&&btn.dataset.track===activeTrack;
    btn.classList.toggle('is-active',active);
    if(active)btn.setAttribute('aria-current','page');else btn.removeAttribute('aria-current');
  });
}

function navigateTrack(track) {
  if(!canOpenWorkspace()||resetPending)return;
  if(track==='recovery'){navigateRole(state.lastRole);return;}
  if(!['allocate','custody'].includes(track)||(track==='allocate'&&!mayAllocate(sessionWorkspace(session,state.lastRole))))return;
  const target='#track/'+track;
  if(window.location.hash===target)renderCurrentRoute({moveFocus:true});else window.location.hash=target;
}

function navigateRole(role) {
  const allowed = sessionWorkspace(session, role);
  if (!allowed || !canOpenWorkspace()) return;
  const target = `#${allowed}`;
  if (window.location.hash === target) renderCurrentRoute({ moveFocus: true });
  else window.location.hash = target;
}

function makeContext(seq, locationHash, role) {
  const isCurrent = () => canOpenWorkspace() && navigation === seq && window.location.hash === locationHash && !resetPending;
  return Object.freeze({
    isCurrent,
    get lastRole() { return role; },
    get authenticatedUser() { return organizationMode() ? session.user : null; },
    get selectedPartnerStationId() { return state.selectedPartnerStationId; },
    set selectedPartnerStationId(val) { if (isCurrent()) state.selectedPartnerStationId = val; },
    get selectedDriverStationId() { return state.selectedDriverStationId; },
    set selectedDriverStationId(val) { if (isCurrent()) state.selectedDriverStationId = val; },
    updateAuditBadge(chain) { if (isCurrent()) { ++auditRequest; updateAuditBadge(chain); } },
    async refreshAuditBadge() { if (isCurrent()) { refreshReadiness(); return refreshAuditBadge(); } return null; },
    navigateRole(role) { if (isCurrent()) navigateRole(role); },
    openTrack(track) { if (isCurrent()) navigateTrack(track); },
    openIncident(id) { if (id && isCurrent()) window.location.hash = `#incident/${encodeURIComponent(id)}`; },
  });
}

async function renderCurrentRoute({ moveFocus = false, preserveModal = false } = {}) {
  if (resetPending || !canOpenWorkspace()) return;
  const seq = ++navigation;
  let route = parseRoute();
  const permitted = sessionWorkspace(session, route.type === 'role' ? route.role : state.lastRole);
  if (!permitted) return;
  if ((organizationMode() && ((route.type === 'role' && route.role !== permitted) || (route.type === 'incident' && permitted === 'driver'))) || (route.type==='track'&&route.track==='allocate'&&!mayAllocate(permitted))) {
    route = { type: 'role', role: permitted };
    window.history.replaceState(null, '', `#${permitted}`);
  }
  const hash = window.location.hash;
  if (route.type === 'role' || organizationMode()) state.lastRole = permitted;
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
    if (route.type === 'track') await (route.track==='allocate'?renderAllocationView(outlet,ctx):renderCustodyView(outlet,ctx));
    else if (route.type === 'incident') await renderIncidentDetailView(outlet, route.id, ctx);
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
trackTabs.forEach(btn=>btn.addEventListener('click',()=>navigateTrack(btn.dataset.track)));
document.getElementById('brand-home').addEventListener('click', e => { e.preventDefault(); navigateRole('ops'); });
document.getElementById('skip-to-main').addEventListener('click', e => { e.preventDefault(); viewRoot.focus(); });

auditBadgeBtn.addEventListener('click', async () => {
  if (!canOpenWorkspace() || auditChecking || resetPending) return;
  auditChecking = true;
  const seq = navigation;
  auditBadgeBtn.setAttribute('aria-busy', 'true');
  const res = await refreshAuditBadge();
  auditChecking = false;
  auditBadgeBtn.removeAttribute('aria-busy');
  if (seq !== navigation || resetPending || document.getElementById('modal-root')?.childElementCount) return;
  if (!res) {
    toast('Audit verification is unavailable. Check the local server.', { type: 'error' });
    return;
  }
  const valid = isAuditValid(res);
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

async function executeNewSimulation(modal, btn, guided = false) {
  if (!canOpenWorkspace() || organizationMode() || resetPending || btn.disabled || state.lastRole !== 'ops') return;
  const label = btn.textContent;
  resetPending = true;
  btn.disabled = true;
  modal.setBusy(true);
  btn.textContent = 'Creating…';
  if (guided) modal.root.querySelectorAll('[data-demo-destination], [data-demo-track]').forEach(control => control.disabled = true);
  ++navigation; ++auditRequest; ++readyRequest;
  let result = null;
  try {
    if (guided && guidedDemoStatus(await api.getHealth()) !== 'ready') {
      throw new Error('Offline simulation and valid audit are required. Use a separate npm run demo process.');
    }
    const response = await (guided ? api.startGuidedDemo() : api.resetDemo());
    if (!confirmedDemoRotation(response)) {
      throw new Error('The server did not confirm a verified generation and retained history. Verify the database before another attempt.');
    }
    result = response;
    modal.close(true);
    state.selectedPartnerStationId = 'STN-NCR-01'; state.selectedDriverStationId = 'STN-NCR-02';
    updateAuditBadge(result.audit_chain);
  } catch (err) {
    toast(`${err.message} Inspect the current simulation before retrying if the outcome is uncertain.`, { type: 'error', durationMs: 8000 });
    modal.setBusy(false);
    btn.disabled = guided;
    btn.textContent = label;
    if (guided) {
      const status = modal.root.querySelector('#guided-demo-status');
      if (status) status.textContent = 'Demo activation was not confirmed. Inspect the current simulation and reopen this guide to verify readiness before retrying.';
    }
  } finally {
    resetPending = false;
    refreshReadiness(); refreshAuditBadge();
    if (result) {
      window.history.replaceState(null, '', '#ops');
      await renderCurrentRoute();
      if (guided) openGuidedDemo(result);
      else openModal({ title: 'New simulation created', maxWidth: '440px',
        bodyHtml: `<p role="status">Previous audit history was retained.</p><div class="stack-sm text-sm"><div>Generation: <strong class="mono">${escapeHtml(result.generation_id)}</strong></div>${result.previous_audit_head ? `<div>Previous head: <span class="mono">${escapeHtml(truncHash(result.previous_audit_head, 32))}</span></div>` : ''}</div>`,
        footerHtml: '<button type="button" class="btn btn--primary" data-modal-close>Done</button>' });
      toast('New isolated simulation is ready.', { type: 'success' });
    } else {
      await renderCurrentRoute({ preserveModal: true });
    }
  }
}

function followDemoDestination(destination, modal) {
  if (!destination || !canOpenWorkspace() || organizationMode() || resetPending) return;
  modal.close();
  if (destination.station && destination.role === 'partner') state.selectedPartnerStationId = destination.station;
  if (destination.station && destination.role === 'driver') state.selectedDriverStationId = destination.station;
  state.lastRole = destination.role;
  if (!destination.incident) return navigateRole(destination.role);
  const target = `#incident/${encodeURIComponent(destination.incident)}`;
  if (window.location.hash === target) renderCurrentRoute({ moveFocus: true });
  else window.location.hash = target;
}

async function openGuidedDemo(generation = null) {
  if (!canOpenWorkspace() || organizationMode() || resetPending || auditChecking) return;
  const seq = navigation;
  const modal = openModal({
    title: 'Guided demo', maxWidth: '720px',
    bodyHtml: `<div id="guided-demo-guide" class="stack-md">
      ${generation ? `<div class="banner banner--emerald" role="status"><div class="banner__content"><strong>Fresh demo created</strong><p>Verified generation: <span class="mono">${escapeHtml(generation.generation_id)}</span>. Previous audit history was retained.</p></div></div>` : ''}
      <div class="banner banner--amber" role="status"><div class="banner__content" id="guided-demo-status">Checking the offline engine and audit…</div></div>
      <p class="text-sm secondary" id="guided-demo-approval">Starting fresh creates a separate seeded database and changes the active local simulation for this server. It retains the previous generation; it does not erase or overwrite it. Existing tabs will use the new generation. Explicit simulated Operations approval is required.</p>
      <div><button type="button" class="btn btn--primary" id="start-guided-demo-btn" aria-describedby="guided-demo-approval" disabled>Start fresh demo</button></div>
      ${renderDemoWalkthrough()}
    </div>`,
    footerHtml: '<button type="button" class="btn" data-modal-close>Close guide</button>',
  });
  const guide = modal.root?.querySelector('#guided-demo-guide');
  const btn = modal.root?.querySelector('#start-guided-demo-btn');
  const status = guide?.querySelector('#guided-demo-status');
  if (!guide || !btn || !status) return;
  let availability = 'unavailable';
  try { availability = guidedDemoStatus(await api.getHealth()); } catch {}
  if (!guide.isConnected || seq !== navigation || resetPending) return;
  if (availability !== 'ready') {
    status.textContent = availability === 'provider'
      ? 'An external provider is configured or the offline engine could not be established. Start a separate offline server from the repository root: use npm run demo with an unused loopback port (for example, PORT=3001 npm run demo). No guided actions or reset are enabled here.'
      : 'Local offline readiness or the audit could not be verified. Check the server or use a separate npm run demo process. No guided actions or reset are enabled here.';
    return;
  }
  status.closest('.banner')?.classList.replace('banner--amber', 'banner--emerald');
  status.textContent = generation
    ? 'Offline engine and current audit verified. Start with the first scenario below.'
    : state.lastRole === 'ops'
      ? 'Offline engine and audit verified. Start a fresh demo or follow the walkthrough in the current simulation.'
      : 'Offline engine and audit verified. Switch to the Operations workspace before starting a fresh demo, or follow the current walkthrough.';
  btn.disabled = state.lastRole !== 'ops' || Boolean(generation);
  if (generation) btn.hidden = true;
  btn.addEventListener('click', () => executeNewSimulation(modal, btn, true));
  guide.querySelectorAll('[data-demo-destination]').forEach(control => {
    control.disabled = false;
    control.addEventListener('click', () => followDemoDestination(demoDestination(control.dataset.demoDestination), modal));
  });
  guide.querySelectorAll('[data-demo-track]').forEach(control=>{
    control.disabled=false;
    control.addEventListener('click',()=>{
      if(!canOpenWorkspace()||organizationMode()||resetPending)return;
      const role=control.dataset.demoRole;
      if(!roles.includes(role))return;
      modal.close();
      state.lastRole=role;
      navigateTrack(control.dataset.demoTrack);
    });
  });
}

resetDemoBtn.addEventListener('click', () => {
  if (!canOpenWorkspace() || organizationMode() || resetPending || auditChecking || state.lastRole !== 'ops') return;
  const modal = openModal({
    title: 'Start a new simulation?', maxWidth: '460px',
    bodyHtml: `<p class="secondary">Create a separate seeded simulation for all three tracks and recovery scenarios. The previous database and audit history will be retained; this does not erase or overwrite them.</p><p class="text-sm secondary">Operations approval is required. No real station or technician is affected.</p>`,
    footerHtml: `<button type="button" class="btn" data-modal-close>Cancel</button><button type="button" class="btn btn--primary" id="confirm-reset-btn">Create new simulation</button>`,
  });
  const btn = modal.root.querySelector('#confirm-reset-btn');
  btn?.addEventListener('click', () => executeNewSimulation(modal, btn));
});

guidedDemoBtn.addEventListener('click', () => openGuidedDemo());

function clearWorkspace() {
  resetClientSession();
  ++navigation; ++auditRequest; ++readyRequest; ++sessionRequest;
  resetPending = false;
  auditChecking = false;
  closeActiveModal(true);
  document.getElementById('toast-root').replaceChildren();
  roleNav.hidden = true;
  trackNav.hidden = true;
  workspaceActions.hidden = true;
  identityChip.hidden = true;
  identityChip.textContent = '';
  signOutBtn.hidden = true;
  state.lastRole = 'ops';
  state.selectedPartnerStationId = 'STN-NCR-01';
  state.selectedDriverStationId = 'STN-NCR-02';
  readinessText.textContent = 'Checking session';
  auditBadgeText.textContent = 'Audit unavailable';
  viewRoot.replaceChildren();
  viewRoot.setAttribute('aria-busy', 'false');
}

function showLocked(message, { login = false, retrySignOut = false } = {}) {
  clearWorkspace();
  window.history.replaceState(null, '', '#signin');
  viewRoot.innerHTML = `<section class="auth-card panel"><div class="stack-md">
    <h1 class="page-title">${login ? 'Organization sign in' : 'Workspace locked'}</h1>
    <p class="secondary">${login ? 'Use your assigned organization account to continue. Equipment and telemetry in this environment are simulated.' : 'A verified session is required before this workspace can display station records.'}</p>
    <p id="auth-status" role="status" class="text-sm secondary">${escapeHtml(message || '')}</p>
    ${login ? `<form id="organization-login" method="post" class="stack-md">
      <label class="form-label" for="auth-username">Username</label>
      <input class="input" id="auth-username" name="username" autocomplete="username" required minlength="2" maxlength="64" autocapitalize="none" spellcheck="false" />
      <label class="form-label" for="auth-password">Password</label>
      <input class="input" id="auth-password" name="password" type="password" autocomplete="current-password" required minlength="15" maxlength="128" />
      <button type="submit" class="btn btn--primary">Sign in</button>
    </form>` : `<button type="button" class="btn btn--primary" id="auth-retry">${retrySignOut ? 'Retry sign out' : 'Check connection'}</button>`}
    <p class="text-xs secondary">For an isolated offline walkthrough, run the separate demo process. Organization mode does not reset incident history or control physical equipment.</p>
  </div></section>`;
  if (login) {
    const form = document.getElementById('organization-login');
    form.addEventListener('submit', submitLogin);
    form.elements.username.focus({ preventScroll: true });
  } else {
    const retry = document.getElementById('auth-retry');
    retry.addEventListener('click', retrySignOut ? signOut : () => checkSession({ explicit: true }));
    retry.focus({ preventScroll: true });
  }
}

function applySession(next, message = '') {
  if (!next) return false;
  if (knownMode === 'organization' && next.mode !== 'organization') {
    session = null;
    showLocked('The server mode changed. Have an administrator verify the configuration before reloading.');
    return false;
  }
  knownMode = next.mode;
  if (next.mode === 'organization' && !next.authenticated) {
    session = next;
    showLocked(message, { login: true });
    return true;
  }
  if (sameSession(session, next) && !workspaceActions.hidden) return true;
  clearWorkspace();
  session = next;
  if (organizationMode()) {
    setClientPrincipal(session.user.username);
    identityChip.textContent = sessionIdentity(session);
    identityChip.hidden = false;
    signOutBtn.hidden = false;
  }
  roleNav.hidden = false;
  trackNav.hidden = false;
  workspaceActions.hidden = false;
  setActiveTab(sessionWorkspace(session, parseRoute().role));
  refreshAuditBadge();
  renderCurrentRoute({ moveFocus: organizationMode() });
  return true;
}

async function checkSession({ explicit = false } = {}) {
  if (authOperation) return;
  const ticket = ++sessionRequest;
  try {
    const next = normalizeSession(await api.getSession());
    if (ticket !== sessionRequest || authOperation) return;
    if (!next) throw new Error('Invalid session response');
    if (sameSession(session, next) && (canOpenWorkspace() && !workspaceActions.hidden || !canOpenWorkspace() && !explicit)) return;
    if (knownMode === 'organization' && next.mode === 'organization' && next.authenticated && !sameSession(session, next)) {
      session = Object.freeze({ mode: 'organization', authenticated: false, user: null });
      showLocked('The account changed or the session could not be confirmed. Sign in again before continuing.', { login: true });
      return;
    }
    applySession(next, session?.authenticated && !next.authenticated ? 'Your session ended. Sign in again.' : '');
  } catch {
    if (ticket !== sessionRequest || authOperation) return;
    session = null;
    showLocked('Unable to verify the local session. Check the connection and try again.');
  }
}

async function submitLogin(event) {
  event.preventDefault();
  if (authOperation || knownMode !== 'organization' || canOpenWorkspace()) return;
  const form = event.currentTarget;
  if (!form.reportValidity()) return;
  authOperation = true;
  ++sessionRequest;
  const control = form.querySelector('button[type="submit"]');
  control.disabled = true;
  form.setAttribute('aria-busy', 'true');
  const status = document.getElementById('auth-status');
  status.textContent = 'Signing in…';
  try {
    const username = form.elements.username.value;
    let password = form.elements.password.value;
    form.elements.password.value = '';
    let operation;
    try { operation = api.login(username, password); }
    finally { password = ''; }
    const login = await operation;
    const next = confirmedLoginSession(username, login, await api.getSession());
    if (!next) throw new Error('Session unavailable');
    applySession(next);
  } catch (err) {
    if (form.isConnected) {
      status.textContent = err.status === 429 ? 'Too many attempts. Wait before trying again.' : 'Sign-in was not confirmed. Check the assigned credentials and try again.';
      form.elements.password.focus({ preventScroll: true });
    }
  } finally {
    authOperation = false;
    if (form.isConnected) {
      form.elements.password.value = '';
      form.removeAttribute('aria-busy');
      control.disabled = false;
    }
  }
}

async function signOut() {
  if (authOperation || knownMode !== 'organization') return;
  authOperation = true;
  session = null;
  clearWorkspace();
  window.history.replaceState(null, '', '#signin');
  viewRoot.innerHTML = renderLoading('Signing out…');
  try { await api.logout(); } catch {}
  try {
    const next = normalizeSession(await api.getSession());
    if (next?.mode !== 'organization' || next.authenticated) throw new Error('Sign-out not confirmed');
    applySession(next, 'Signed out.');
  } catch {
    showLocked('Sign-out could not be confirmed. Retry before accessing another account.', { retrySignOut: true });
  } finally { authOperation = false; }
}

setAuthenticationRequiredHandler(reason => {
  if (organizationMode() && session.authenticated && !authOperation) {
    session = Object.freeze({ mode: 'organization', authenticated: false, user: null });
    showLocked(reason==='principal-mismatch'?'The account changed in another tab. Sign in again before continuing.':'Your session ended. Sign in again.', { login: true });
  }
});
signOutBtn.addEventListener('click', signOut);
window.addEventListener('hashchange', () => renderCurrentRoute({ moveFocus: true }));
window.addEventListener('focus', () => { if (organizationMode() && session.authenticated) checkSession(); });
window.addEventListener('pageshow', event => { if (event.persisted) checkSession({ explicit: true }); });
document.addEventListener('visibilitychange', () => { if (!document.hidden && organizationMode() && session.authenticated) checkSession(); });
setInterval(() => { if (organizationMode() && session.authenticated) checkSession(); }, 30000);
checkSession({ explicit: true });
