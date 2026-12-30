/**
 * Typed REST client wrapper for StationPulse API endpoints.
 * All server responses follow { ok: true, data } or { ok: false, error: { code, message, details? } }.
 */

export class ApiError extends Error {
  constructor(message, { status = 500, code = 'API_ERROR', details = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function request(method, path, body = undefined) {
  const opts = {
    method,
    headers: { Accept: 'application/json' },
  };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(path, opts);
  } catch (networkErr) {
    throw new ApiError('Unable to reach StationPulse API server. Ensure the server is running.', {
      status: 0,
      code: 'NETWORK_ERROR',
      details: networkErr.message,
    });
  }

  let json = null;
  try {
    json = await res.json();
  } catch {
    throw new ApiError(`Unexpected non-JSON response (HTTP ${res.status})`, {
      status: res.status,
      code: 'INVALID_RESPONSE',
    });
  }

  if (!res.ok || !json || json.ok === false) {
    const err = json?.error || {};
    throw new ApiError(err.message || `Request failed with HTTP ${res.status}`, {
      status: res.status,
      code: err.code || `HTTP_${res.status}`,
      details: err.details ?? null,
    });
  }

  return json.data;
}

export const api = {
  getHealth: () => request('GET', '/api/health'),
  getCatalog: () => request('GET', '/api/catalog'),
  getDashboard: () => request('GET', '/api/dashboard'),

  getStations: () => request('GET', '/api/stations'),
  getStation: (id) => request('GET', `/api/stations/${encodeURIComponent(id)}`),
  getAlternatives: (id) => request('GET', `/api/stations/${encodeURIComponent(id)}/alternatives`),
  simulateTelemetry: (payload) => request('POST', '/api/simulate/telemetry', payload),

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
  resetDemo: () => request('POST', '/api/demo/reset', {}),
};
