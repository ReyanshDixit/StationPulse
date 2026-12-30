const roleNames = Object.freeze({ ops: 'Operations', partner: 'Partner', technician: 'Technician', driver: 'Driver' });
const workspaces = Object.freeze({ ops: 'ops', partner: 'partner', technician: 'tech', driver: 'driver' });

export function normalizeSession(value) {
  if (value?.mode === 'demo' && typeof value.authenticated === 'boolean' && value.user === null) {
    return Object.freeze({ mode: 'demo', authenticated: value.authenticated, user: null });
  }
  if (value?.mode !== 'organization' || typeof value.authenticated !== 'boolean') return null;
  if (!value.authenticated) return value.user === null ? Object.freeze({ mode: 'organization', authenticated: false, user: null }) : null;
  const { username, role } = value.user || {};
  if (typeof username !== 'string' || !/^[a-z][a-z0-9._-]{1,63}$/.test(username) || !Object.hasOwn(workspaces, role)) return null;
  return Object.freeze({ mode: 'organization', authenticated: true, user: Object.freeze({ username, role }) });
}

export function sessionWorkspace(session, requested = 'ops') {
  if (session?.mode === 'demo') return ['ops', 'partner', 'tech', 'driver'].includes(requested) ? requested : 'ops';
  if (session?.mode === 'organization' && session.authenticated) return workspaces[session.user.role] || null;
  return null;
}

export function sameSession(a, b) {
  return Boolean(a && b && a.mode === b.mode && a.authenticated === b.authenticated &&
    a.user?.username === b.user?.username && a.user?.role === b.user?.role);
}

export function confirmedLoginSession(username, loginResponse, observedResponse) {
  const login = normalizeSession(loginResponse);
  const observed = normalizeSession(observedResponse);
  return login?.mode === 'organization' && login.authenticated && login.user.username === username && sameSession(login, observed) ? observed : null;
}

export function sessionIdentity(session) {
  return session?.mode === 'organization' && session.authenticated
    ? `${session.user.username} · ${roleNames[session.user.role]}` : '';
}
