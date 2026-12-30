/**
 * Typed REST client wrapper for StationPulse API endpoints.
 * All server responses follow { ok: true, data } or { ok: false, error: { code, message, details? } }.
 */

export class ApiError extends Error {
  constructor(message, { status = 500, code = 'API_ERROR', details = null, replayed = false } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.replayed = replayed;
  }
}

const pending = new Map();
const uncertain = new Map();
const pendingReads = new Map();
let readEpoch = 0;
let sessionEpoch = 0;
let sessionController = new AbortController();
let authenticationRequired = null;
let expectedActor = null;

export function setClientPrincipal(username) {
  if (username !== null && (typeof username !== 'string' || !/^[a-z][a-z0-9._-]{1,63}$/.test(username))) throw new Error('Invalid principal for this session.');
  expectedActor = username;
}

export function setAuthenticationRequiredHandler(handler) {
  authenticationRequired = typeof handler === 'function' ? handler : null;
}

export function resetClientSession() {
  sessionEpoch++;
  readEpoch++;
  expectedActor = null;
  sessionController.abort();
  sessionController = new AbortController();
  pending.clear();
  uncertain.clear();
  pendingReads.clear();
}
const MAX_PENDING_READS = 12;
const REQUEST_TIMEOUT_MS = 25000;
const MAX_UNCERTAIN_WRITES = 64;
const RETRY_WINDOW_MS = 4 * 60 * 1000;
const PRE_STORE_TRANSIENT = new Set(['RATE_LIMITED', 'API_BUSY', 'MUTATION_BUSY', 'IDEMPOTENCY_CAPACITY']);

function makeKey() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

function encodeBody(body) {
  return JSON.stringify(body, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
}

async function exchange(method, path, encoded, key, protectedCall = true) {
  const epoch = sessionEpoch;
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const signal = protectedCall ? AbortSignal.any([timeout, sessionController.signal]) : timeout;
  const assertSession = () => {
    if (protectedCall && epoch !== sessionEpoch) throw new ApiError('The session changed. Open the workspace again.', { status: 401, code: 'SESSION_CHANGED' });
  };
  const opts = { method, headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store', signal };
  if (encoded !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = encoded;
  }
  if (key) opts.headers['Idempotency-Key'] = key;
  if (protectedCall && expectedActor !== null) opts.headers['X-StationPulse-Actor'] = expectedActor;
  let res;
  try {
    res = await fetch(path, opts);
  } catch {
    assertSession();
    throw new ApiError(method === 'GET' || method === 'HEAD' ? 'Unable to load the current StationPulse record. Refresh when the connection is available.' : 'Unable to reach StationPulse. A submitted write may already have completed; retry the same action or check the current record.', {
      status: 0, code: 'NETWORK_ERROR',
    });
  }
  assertSession();
  if (protectedCall && res.status === 401) {
    try { authenticationRequired?.(); } catch {}
    throw new ApiError('Sign in again to continue.', { status: 401, code: 'AUTHENTICATION_REQUIRED' });
  }
  let json;
  try { json = await res.json(); } catch {
    assertSession();
    throw new ApiError(`Unexpected response (HTTP ${res.status}). Verify the current record before changing it.`, { status: res.status, code: 'INVALID_RESPONSE' });
  }
  assertSession();
  if (!res.ok) {
    const err = json?.ok === false && typeof json.error?.code === 'string' ? json.error : null;
    if (!err) throw new ApiError(`Unexpected response (HTTP ${res.status}). Verify the current record before changing it.`, { status: res.status, code: 'INVALID_RESPONSE' });
    if (protectedCall && res.status === 403 && err.code === 'AUTH_ACTOR_CHANGED') {
      try { authenticationRequired?.('principal-mismatch'); } catch {}
      throw new ApiError('The account changed. Sign in again before submitting another action.', { status: 403, code: 'AUTH_ACTOR_CHANGED' });
    }
    const retryAfter = res.headers.get('Retry-After');
    const message = err.message || `Request failed with HTTP ${res.status}`;
    throw new ApiError(retryAfter ? `${message} Retry after ${retryAfter} seconds.` : message, {
      status: res.status, code: err.code, details: err.details ?? null, replayed: res.headers.get('Idempotency-Replayed') === 'true',
    });
  }
  if (!json || json.ok !== true || !Object.hasOwn(json, 'data')) {
    throw new ApiError('Unexpected response. Verify the current record.', { status: res.status, code: 'INVALID_RESPONSE' });
  }
  return json.data;
}

function request(method, path, body = undefined) {
  const epoch = sessionEpoch;
  const assertCurrent = () => { if (epoch !== sessionEpoch) throw new ApiError('The session changed. Open the workspace again.', { status: 401, code: 'SESSION_CHANGED' }); };
  const write = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  const encoded = body === undefined ? undefined : encodeBody(body);
  if (!write) {
    const signature = `${epoch} ${readEpoch} ${method} ${path}`;
    if (pendingReads.has(signature)) return pendingReads.get(signature);
    if (pendingReads.size >= MAX_PENDING_READS) return Promise.reject(new ApiError('Too many active read requests. Try refreshing after the current requests finish.', { status: 429, code: 'READ_QUEUE_LIMIT' }));
    const operation = exchange(method, path, encoded).then(data=>{ assertCurrent(); return data; }).finally(() => pendingReads.delete(signature));
    pendingReads.set(signature, operation);
    return operation;
  }
  const signature = `${epoch} ${method} ${path}\n${encoded ?? ''}`;
  if (pending.has(signature)) return pending.get(signature);
  const prior = uncertain.get(signature);
  if (prior?.inspectRequired) {
    return Promise.reject(new ApiError('The previous write may have completed but its result cannot be replayed. Inspect the current simulation record before attempting a new action.', { status: 409, code: 'WRITE_OUTCOME_UNCERTAIN' }));
  }
  if (prior && (Date.now() < prior.createdAt || Date.now() - prior.createdAt >= RETRY_WINDOW_MS)) {
    return Promise.reject(new ApiError('The previous write outcome is uncertain and its safe retry window elapsed. Review the current record before submitting a new action.', { status: 409, code: 'WRITE_OUTCOME_UNCERTAIN' }));
  }
  if (!prior && uncertain.size + pending.size >= MAX_UNCERTAIN_WRITES) {
    return Promise.reject(new ApiError('Too many unresolved requests. Check the current records before submitting more changes.', { status: 409, code: 'WRITE_QUEUE_LIMIT' }));
  }
  const lease = prior || { key: makeKey(), createdAt: Date.now() };
  readEpoch++;
  const operation = exchange(method, path, encoded, lease.key).then(data => {
    assertCurrent();
    uncertain.delete(signature);
    return data;
  }, err => {
    if (epoch !== sessionEpoch) throw err;
    if (['IDEMPOTENCY_RESULT_UNAVAILABLE','MUTATION_RESULT_UNAVAILABLE','IDEMPOTENCY_CONFLICT'].includes(err.code) || (err.status >= 500 && err.replayed)) uncertain.set(signature, { ...lease, inspectRequired: true });
    else if (['NETWORK_ERROR', 'INVALID_RESPONSE'].includes(err.code) || (PRE_STORE_TRANSIENT.has(err.code) ? Boolean(prior) : err.status >= 500)) uncertain.set(signature, lease);
    else uncertain.delete(signature);
    throw err;
  }).finally(() => { if (epoch === sessionEpoch) { pending.delete(signature); readEpoch++; } });
  pending.set(signature, operation);
  return operation;
}

export const api = {
  getSession: () => exchange('GET', '/api/auth/session', undefined, undefined, false),
  login: (username, password) => exchange('POST', '/api/auth/login', encodeBody({ username, password }), undefined, false),
  logout: () => exchange('POST', '/api/auth/logout', '{}', undefined, false),
  getHealth: () => request('GET', '/api/health'),
  getReady: () => request('GET', '/api/ready'),
  getCatalog: () => request('GET', '/api/catalog'),
  getDashboard: () => request('GET', '/api/dashboard'),

  getStations: () => request('GET', '/api/stations'),
  getStation: (id) => request('GET', `/api/stations/${encodeURIComponent(id)}`),
  getAlternatives: (id) => request('GET', `/api/stations/${encodeURIComponent(id)}/alternatives`),
  simulateTelemetry: (payload) => request('POST', '/api/simulate/telemetry', payload),

  allocateBattery: payload => request('POST', '/api/batteries/allocate', payload),
  getBatteryCustody: () => request('GET', '/api/batteries/custody'),
  recordBatteryHandover: payload => request('POST', '/api/batteries/handover', payload),
  openBatteryCase: payload => request('POST', '/api/batteries/cases', payload),
  addBatteryCaseEvidence: (id,payload) => request('POST', `/api/batteries/cases/${encodeURIComponent(id)}/evidence`, payload),
  respondBatteryCase: (id,payload) => request('POST', `/api/batteries/cases/${encodeURIComponent(id)}/respond`, payload),
  closeBatteryCase: (id,payload) => request('POST', `/api/batteries/cases/${encodeURIComponent(id)}/close`, payload),

  getIncidents: (params = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, v);
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request('GET', `/api/incidents${suffix}`);
  },
  getIncident: (id) => request('GET', `/api/incidents/${encodeURIComponent(id)}`),
  createIncident: (payload) => request('POST', '/api/incidents', payload),
  submitInfo: (id, payload) => request('POST', `/api/incidents/${encodeURIComponent(id)}/info`, payload),
  executeCheck: (id, payload) => request('POST', `/api/incidents/${encodeURIComponent(id)}/checks`, payload),
  escalateIncident: (id, payload) => request('POST', `/api/incidents/${encodeURIComponent(id)}/escalate`, payload),
  assignTech: (id, payload) => request('POST', `/api/incidents/${encodeURIComponent(id)}/assign-tech`, payload),
  startRepair: (id, payload) => request('POST', `/api/incidents/${encodeURIComponent(id)}/start-repair`, payload),
  recordRepairEvidence: (id, payload) => request('POST', `/api/incidents/${encodeURIComponent(id)}/repair-evidence`, payload),
  runVerification: (id, payload) => request('POST', `/api/incidents/${encodeURIComponent(id)}/verify`, payload),
  confirmClosure: (id, payload) => request('POST', `/api/incidents/${encodeURIComponent(id)}/confirm`, payload),
  closeIncident: (id, payload) => request('POST', `/api/incidents/${encodeURIComponent(id)}/close`, payload),

  getAudit: ({ incident_id = '', limit = 40 } = {}) => {
    const qs = new URLSearchParams();
    if (incident_id) qs.set('incident_id', incident_id);
    if (limit) qs.set('limit', String(limit));
    return request('GET', `/api/audit?${qs.toString()}`);
  },
  verifyAudit: () => request('GET', '/api/audit/verify'),
  resetDemo: () => request('POST', '/api/demo/reset', { actor_role: 'ops', confirmation: 'CREATE_NEW_SIMULATION' }),
  startGuidedDemo: () => request('POST', '/api/demo/reset', { actor_role: 'ops', confirmation: 'CREATE_NEW_SIMULATION', offline_demo: true }),
};
