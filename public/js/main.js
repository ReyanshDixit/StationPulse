import { api } from './api.js';
import { escapeHtml, openModal, toast, truncHash } from './components.js';
import { renderOpsView } from './views/ops.js';
import { renderPartnerView } from './views/partner.js';
import { renderTechView } from './views/tech.js';
import { renderDriverView } from './views/driver.js';
import { renderIncidentDetailView } from './views/incident-detail.js';

const viewRoot = document.getElementById('app-view');
const auditBadgeBtn = document.getElementById('audit-badge-btn');
const auditBadgeDot = document.getElementById('audit-badge-dot');
const auditBadgeText = document.getElementById('audit-badge-text');
const resetDemoBtn = document.getElementById('reset-demo-btn');
const roleTabs = [...document.querySelectorAll('.role-tab')];

const state = {
  currentRole: 'ops',
  lastRole: 'ops',
  selectedPartnerStationId: 'STN-NCR-01',
  selectedDriverStationId: 'STN-NCR-02',
};

function updateAuditBadge(chainStatus) {
  if (!chainStatus) return;
  const valid = chainStatus.valid !== false && chainStatus.audit_chain_valid !== false;
  const count = chainStatus.total_events ?? chainStatus.audit_events_count ?? '?';
  if (auditBadgeBtn) {
    auditBadgeBtn.classList.toggle('is-invalid', !valid);
  }
  if (auditBadgeDot) {
    auditBadgeDot.className = `dot ${valid ? 'dot--emerald' : 'dot--danger'}`;
  }
  if (auditBadgeText) {
    auditBadgeText.textContent = valid ? `Audit Chain ✓ ${count}` : `Audit Chain ✕ ${count}`;
  }
}

async function refreshAuditBadge() {
  try {
    const res = await api.verifyAudit();
    updateAuditBadge(res);
    return res;
  } catch {
    if (auditBadgeText) auditBadgeText.textContent = 'Audit Offline';
    if (auditBadgeDot) auditBadgeDot.className = 'dot dot--amber';
    return null;
  }
}

function setActiveTab(role) {
  roleTabs.forEach((btn) => {
    btn.classList.toggle('is-active', btn.getAttribute('data-role') === role);
  });
}

function parseRoute() {
  const raw = (window.location.hash || '#ops').replace(/^#/, '').trim();
  if (raw.startsWith('incident/')) {
    const id = decodeURIComponent(raw.slice('incident/'.length));
    if (id) return { type: 'incident', id };
  }
  if (['ops', 'partner', 'tech', 'driver'].includes(raw)) {
    return { type: 'role', role: raw };
  }
  return { type: 'role', role: 'ops' };
}

const ctx = {
  get lastRole() {
    return state.lastRole;
  },
  get selectedPartnerStationId() {
    return state.selectedPartnerStationId;
  },
  set selectedPartnerStationId(val) {
    state.selectedPartnerStationId = val;
  },
  get selectedDriverStationId() {
    return state.selectedDriverStationId;
  },
  set selectedDriverStationId(val) {
    state.selectedDriverStationId = val;
  },
  updateAuditBadge,
  refreshAuditBadge,
  navigateRole(role) {
    if (!['ops', 'partner', 'tech', 'driver'].includes(role)) role = 'ops';
    window.location.hash = `#${role}`;
  },
  openIncident(id) {
    if (!id) return;
    window.location.hash = `#incident/${encodeURIComponent(id)}`;
  },
};

async function renderCurrentRoute() {
  const route = parseRoute();
  if (route.type === 'incident') {
    setActiveTab(null);
    await renderIncidentDetailView(viewRoot, route.id, ctx);
    return;
  }
  state.currentRole = route.role;
  state.lastRole = route.role;
  setActiveTab(route.role);

  if (route.role === 'partner') {
    await renderPartnerView(viewRoot, ctx);
  } else if (route.role === 'tech') {
    await renderTechView(viewRoot, ctx);
  } else if (route.role === 'driver') {
    await renderDriverView(viewRoot, ctx);
  } else {
    await renderOpsView(viewRoot, ctx);
  }
}

roleTabs.forEach((btn) => {
  btn.addEventListener('click', () => {
    const role = btn.getAttribute('data-role');
    if (role) ctx.navigateRole(role);
  });
});

document.getElementById('brand-home')?.addEventListener('click', (e) => {
  e.preventDefault();
  ctx.navigateRole('ops');
});

auditBadgeBtn?.addEventListener('click', async () => {
  const res = await refreshAuditBadge();
  if (!res) {
    toast('Unable to verify audit hash chain — check server status.', { type: 'error' });
    return;
  }
  openModal({
    title: 'SHA-256 Audit Chain Verification',
    maxWidth: '480px',
    bodyHtml: `
      <div class="banner ${res.valid ? 'banner--emerald' : 'banner--danger'}">
        <div class="banner__content">
          <div class="banner__title">${res.valid ? 'Chain Integrity Verified' : 'Chain Tamper / Corruption Detected'}</div>
          <div>${res.valid ? `All ${escapeHtml(res.total_events)} append-only audit events linked accurately via SHA-256.` : escapeHtml(res.reason || 'Hash mismatch detected.')}</div>
        </div>
      </div>
      <div class="stack-sm text-xs mono" style="background:var(--surface-subtle);padding:12px;border-radius:6px;border:1px solid var(--border);">
        <div><strong>Total events:</strong> ${escapeHtml(res.total_events)}</div>
        ${res.head_hash ? `<div><strong>Head hash:</strong> ${escapeHtml(truncHash(res.head_hash, 32))}</div>` : ''}
        ${res.broken_at_seq ? `<div><strong>Broken at seq:</strong> #${escapeHtml(res.broken_at_seq)}</div>` : ''}
        ${res.verified_at ? `<div><strong>Verified at:</strong> ${escapeHtml(res.verified_at)}</div>` : ''}
      </div>
      <p class="text-xs muted" style="margin:0;">SQLite triggers prevent any UPDATE or DELETE on <span class="mono">audit_events</span>.</p>
    `,
    footerHtml: `<button type="button" class="btn btn--primary btn--sm" data-modal-close>Done</button>`,
  });
});

resetDemoBtn?.addEventListener('click', () => {
  const modal = openModal({
    title: 'Reset Demo Database?',
    maxWidth: '420px',
    bodyHtml: `
      <p style="margin:0;" class="text-sm secondary">
        This will restore the database to the initial 5 Delhi NCR stations and 3 demo scenarios:
      </p>
      <ul class="banner__list text-sm">
        <li><span class="mono fw-600">INC-1001</span> — Guided Resolution (Sector 18 Hub)</li>
        <li><span class="mono fw-600">INC-1002</span> — Safety Escalation Lock (Indirapuram Plaza)</li>
        <li><span class="mono fw-600">INC-1003</span> — Failed Verification Gate (Vaishali Metro)</li>
      </ul>
    `,
    footerHtml: `
      <button type="button" class="btn btn--sm" data-modal-close>Cancel</button>
      <button type="button" class="btn btn--danger btn--sm" id="confirm-reset-btn">Reset Demo Data</button>
    `,
  });

  modal.root.querySelector('#confirm-reset-btn')?.addEventListener('click', async () => {
    const btn = modal.root.querySelector('#confirm-reset-btn');
    btn.disabled = true;
    btn.textContent = 'Resetting…';
    try {
      await api.resetDemo();
      modal.close();
      state.selectedPartnerStationId = 'STN-NCR-01';
      state.selectedDriverStationId = 'STN-NCR-02';
      toast('Demo database reset to initial 3 scenarios.', { type: 'success' });
      await refreshAuditBadge();
      if (parseRoute().type === 'incident') {
        ctx.navigateRole('ops');
      } else {
        await renderCurrentRoute();
      }
    } catch (err) {
      toast(`Reset failed: ${err.message}`, { type: 'error' });
      btn.disabled = false;
      btn.textContent = 'Reset Demo Data';
    }
  });
});

window.addEventListener('hashchange', renderCurrentRoute);

// Boot
refreshAuditBadge();
renderCurrentRoute();
