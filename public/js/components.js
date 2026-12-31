/**
 * Shared UI helpers, safe escaping, badges, toasts, modals, and data normalizers.
 */

export const STATE_LABELS = {
  REPORTED: 'Reported',
  TRIAGING: 'Triaging',
  NEEDS_INFO: 'Needs Info',
  GUIDED_CHECKS: 'Guided Checks',
  ESCALATED: 'Escalated',
  TECH_ASSIGNED: 'Tech Assigned',
  IN_REPAIR: 'In Repair',
  AWAITING_REPAIR: 'Awaiting Repair',
  VERIFYING: 'Verifying',
  VERIFIED: 'Verified',
  CLOSED: 'Closed',
};

export const CATEGORY_LABELS = {
  CHARGER_FAULT: 'Charger Fault',
  POWER_OUTAGE: 'Power Outage',
  BATTERY_NOT_CHARGING: 'Battery Not Charging',
  THERMAL_ALERT: 'Thermal Alert',
  CONNECTOR_ISSUE: 'Connector Issue',
  NETWORK_OFFLINE: 'Network / Telemetry Offline',
};

export const FLOW_STATES = [
  'REPORTED',
  'TRIAGING',
  'NEEDS_INFO',
  'GUIDED_CHECKS',
  'ESCALATED',
  'TECH_ASSIGNED',
  'IN_REPAIR',
  'VERIFYING',
  'VERIFIED',
  'CLOSED',
];

export function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function safeJsonParse(raw, fallback = null) {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function pickField(obj, key, jsonKey, fallback) {
  if (!obj) return fallback;
  if (obj[key] !== undefined && obj[key] !== null) {
    return typeof obj[key] === 'string' && (Array.isArray(fallback) || (typeof fallback === 'object' && fallback !== null))
      ? safeJsonParse(obj[key], fallback)
      : obj[key];
  }
  if (jsonKey && obj[jsonKey] !== undefined && obj[jsonKey] !== null) {
    return safeJsonParse(obj[jsonKey], fallback);
  }
  return fallback;
}

export function getAffectedBays(inc) {
  return pickField(inc, 'affected_bay_ids', 'affected_bay_ids_json', []);
}

export function getSafetyFlags(inc) {
  return pickField(inc, 'safety_flags', 'safety_flags_json', []);
}

export function getLikelyCauses(inc) {
  return pickField(inc, 'likely_causes', 'likely_causes_json', []);
}

export function getMissingQuestions(inc) {
  return pickField(inc, 'missing_info_questions', 'missing_info_questions_json', []);
}

export function getRecommendedCheckIds(inc) {
  return pickField(inc, 'recommended_check_ids', 'recommended_check_ids_json', []);
}

export function getSymptoms(inc) {
  return pickField(inc, 'symptoms', 'symptoms_json', []);
}

export function formatRelativeTime(iso) {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return escapeHtml(iso);
  const diffSec = Math.round((Date.now() - ts) / 1000);
  if (diffSec < -60) return 'future timestamp';
  if (diffSec < 10) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.round(diffHr / 24)}d ago`;
}

export function formatDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function truncHash(hash, len = 10) {
  if (!hash) return '—';
  if (hash === 'GENESIS') return 'GENESIS';
  const s = String(hash);
  return s.length > len ? `${s.slice(0, len)}…` : s;
}

export function formatErrorDetails(err) {
  if (!err) return [];
  const d = err.details;
  if (!d) return [];
  if (Array.isArray(d)) return d.map((item) => (typeof item === 'string' ? item : JSON.stringify(item)));
  if (d.gate?.reasons && Array.isArray(d.gate.reasons)) return d.gate.reasons;
  if (d.reasons && Array.isArray(d.reasons)) return d.reasons;
  if (d.allowed && Array.isArray(d.allowed)) return [`Allowed next states: ${d.allowed.join(', ') || 'none'}`];
  return [typeof d === 'string' ? d : JSON.stringify(d)];
}

export function renderErrorBanner(err, title = 'Action rejected') {
  if (!err) return '';
  const message = typeof err === 'string' ? err : err.message || 'Unknown error';
  const code = typeof err === 'object' && err.code ? err.code : '';
  const reasons = typeof err === 'object' ? formatErrorDetails(err) : [];
  const messageRepeatsReasons = reasons.length > 0 && reasons.some((r) => message.includes(r));
  const summary = messageRepeatsReasons
    ? `${reasons.length} requirement${reasons.length === 1 ? '' : 's'} not met — case remains open:`
    : message;
  return `
    <div class="banner banner--danger" role="alert">
      <div class="banner__content">
        <div class="banner__title">${escapeHtml(title)}${code ? ` <span class="badge badge--danger badge--mono">${escapeHtml(code)}</span>` : ''}</div>
        <div>${escapeHtml(summary)}</div>
        ${
          reasons.length
            ? `<ul class="banner__list">${reasons.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}</ul>`
            : ''
        }
      </div>
    </div>
  `;
}

function statusLabel(value) {
  return String(value).replaceAll('_', ' ').toLowerCase().replace(/^./, char => char.toUpperCase());
}

export function stateBadge(state) {
  const s = String(state || 'REPORTED');
  const label = statusLabel(STATE_LABELS[s] || s);
  let tone = 'neutral';
  if (s === 'ESCALATED') tone = 'danger';
  else if (s === 'CLOSED' || s === 'VERIFIED') tone = 'emerald';
  else if (s === 'TECH_ASSIGNED' || s === 'IN_REPAIR' || s === 'VERIFYING') tone = 'info';
  else if (s === 'GUIDED_CHECKS' || s === 'NEEDS_INFO' || s === 'AWAITING_REPAIR') tone = 'amber';
  return `<span class="badge badge-status badge--${tone}">${escapeHtml(label)}</span>`;
}

export function severityBadge(severity) {
  const s = String(severity || 'MEDIUM').toUpperCase();
  let tone = 'neutral';
  if (s === 'CRITICAL') tone = 'danger';
  else if (s === 'HIGH') tone = 'amber';
  else if (s === 'MEDIUM') tone = 'info';
  return `<span class="badge badge-status badge--${tone}" data-status="${escapeHtml(s)}">${escapeHtml(statusLabel(s))}</span>`;
}

export function stationStatusBadge(status) {
  const s = String(status || 'UNKNOWN').toUpperCase();
  let tone = s === 'ONLINE' ? 'emerald' : 'neutral';
  if (s === 'OFFLINE') tone = 'danger';
  else if (s === 'DEGRADED' || s === 'PARTIAL') tone = 'amber';
  return `<span class="badge badge-status badge--${tone}" data-status="${escapeHtml(s)}">${escapeHtml(statusLabel(s))}</span>`;
}

export function freshnessBadge(isFresh, ageMinutes, labelOverride = null) {
  let ageText = '';
  if (ageMinutes !== undefined && ageMinutes !== null && Number.isFinite(Number(ageMinutes))) {
    const n = Number(ageMinutes);
    ageText = ` · ${n < 10 ? n.toFixed(1) : Math.round(n)}m old`;
  }
  if (isFresh === true) {
    return `<span class="badge badge-status badge--emerald">${escapeHtml(labelOverride || 'Fresh')}${escapeHtml(ageText)}</span>`;
  }
  return `<span class="badge badge-status badge--amber">${escapeHtml(labelOverride || 'Stale')}${escapeHtml(ageText)}</span>`;
}

export function priorityBadge(priority) {
  const p = String(priority || 'P3_STANDARD');
  let tone = 'info';
  if (p === 'P1_SAFETY') tone = 'danger';
  else if (p === 'P2_URGENT') tone = 'amber';
  return `<span class="badge badge-status badge--${tone}" data-status="${escapeHtml(p)}">${escapeHtml(({P1_SAFETY:'P1 safety',P2_URGENT:'P2 urgent',P3_STANDARD:'P3 standard'})[p] || statusLabel(p))}</span>`;
}

export function toast(message, { type = 'success', durationMs = 4500 } = {}) {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast toast--${['success','error','warn','info'].includes(type) ? type : 'info'}`;
  if (type === 'error') el.setAttribute('role', 'alert');
  el.innerHTML = `
    <span>${escapeHtml(message)}</span>
    <button type="button" class="toast__close" aria-label="Dismiss">&times;</button>
  `;
  let timer;
  const remove = () => {
    clearTimeout(timer);
    if (el.parentNode) el.parentNode.removeChild(el);
  };
  while (root.childElementCount >= 4) { const oldest = root.firstElementChild; const close = oldest.querySelector('.toast__close'); if (close) close.click(); else oldest.remove(); }
  el.querySelector('.toast__close')?.addEventListener('click', remove);
  root.appendChild(el);
  if (durationMs > 0) timer = setTimeout(remove, durationMs);
}

let activeModal = null;

export function closeActiveModal(force = false) {
  activeModal?.close(force);
}

export function openModal({ title, bodyHtml, footerHtml = '', onClose = null, maxWidth = null }) {
  const root = document.getElementById('modal-root');
  if (!root) return { close: () => {}, setBusy: () => {} };
  closeActiveModal();
  if (activeModal) return activeModal;
  const previous = document.activeElement;
  const backgrounds = [...document.querySelectorAll('.topbar, #track-navigation, #app-view, #skip-to-main')];
  const inertBefore = backgrounds.map(el => el.inert);
  backgrounds.forEach(el => { el.inert = true; });
  document.body.classList.add('modal-open');
  const headingId = 'stationpulse-modal-title';
  root.innerHTML = `
    <div class="modal-backdrop">
      <section class="modal-dialog" role="dialog" aria-modal="true" aria-labelledby="${headingId}" tabindex="-1"${maxWidth && /^\d{2,4}px$/.test(maxWidth) ? ` style="max-width:${maxWidth}"` : ''}>
        <div class="modal-header">
          <h2 class="modal-title" id="${headingId}">${escapeHtml(title)}</h2>
          <button type="button" class="btn btn--ghost btn--sm" data-modal-close aria-label="Close dialog">Close</button>
        </div>
        <div class="modal-body">${bodyHtml}</div>
        ${footerHtml ? `<div class="modal-footer">${footerHtml}</div>` : ''}
      </section>
    </div>
  `;
  const backdrop = root.querySelector('.modal-backdrop');
  const dialog = root.querySelector('.modal-dialog');
  let busy = false;
  let closed = false;
  function focusable() {
    return [...dialog.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])')]
      .filter(el => !el.hidden && el.getClientRects().length > 0);
  }
  function close(force = false) {
    if (closed || (busy && force !== true)) return;
    closed = true;
    root.replaceChildren();
    document.removeEventListener('keydown', onKey, true);
    backgrounds.forEach((el, i) => { el.inert = inertBefore[i]; });
    document.body.classList.remove('modal-open');
    activeModal = null;
    if (previous?.isConnected && typeof previous.focus === 'function') previous.focus({ preventScroll: true });
    if (onClose) onClose();
  }
  function onKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
      return;
    }
    if (e.key !== 'Tab') return;
    const els = focusable();
    if (!els.length) { e.preventDefault(); dialog.focus(); return; }
    const current = document.activeElement;
    if (e.shiftKey && (current === els[0] || current === dialog || !dialog.contains(current))) {
      e.preventDefault(); els.at(-1).focus();
    } else if (!e.shiftKey && (current === els.at(-1) || current === dialog || !dialog.contains(current))) {
      e.preventDefault(); els[0].focus();
    }
  }
  function setBusy(val) {
    if (closed) return;
    busy = Boolean(val);
    dialog.setAttribute('aria-busy', String(busy));
    root.querySelectorAll('[data-modal-close]').forEach(btn => { btn.disabled = busy; });
  }
  document.addEventListener('keydown', onKey, true);
  backdrop.addEventListener('click', e => { if (e.target === backdrop) close(); });
  root.querySelectorAll('[data-modal-close]').forEach(btn => btn.addEventListener('click', () => close()));
  activeModal = { root, close, setBusy };
  dialog.focus({ preventScroll: true });
  return activeModal;
}

export function renderLoading(text = 'Loading…') {
  return `
    <div class="loading-panel" role="status">
      <span class="spinner" aria-hidden="true"></span>
      <span>${escapeHtml(text)}</span>
    </div>
  `;
}

export function renderStationBayTiles(bays = []) {
  return bays
    .map((b) => {
      const code = escapeHtml(b.bay_code || b.id?.split(':').pop() || '?');
      const status = String(b.status || 'UNKNOWN').toUpperCase();
      const shortState =
        status === 'LOCKED_SAFETY'
          ? 'Locked'
          : status === 'UNAVAILABLE'
            ? 'Down'
            : status === 'AVAILABLE'
              ? 'Available'
              : statusLabel(status);
      return `
        <div class="bay-tile bay-tile--${escapeHtml(status)}" title="${escapeHtml(`${code}: ${status}${b.status_reason ? ' — ' + b.status_reason : ''}`)}">
          <div class="bay-tile__code">${code}</div>
          <div class="bay-tile__state">${escapeHtml(shortState)}</div>
        </div>
      `;
    })
    .join('');
}

export function isAuditValid(chain) {
  return Boolean(chain?.valid === true && chain?.hash_valid === true && chain?.semantic_history?.valid === true);
}
