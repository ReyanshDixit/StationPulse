import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from '../config.js';
import { assertOutsidePublicPath } from '../shared/local-path-policy.js';

// Per-tenant database isolation: one organization = one SQLite file + one
// exact public host. Tenant is resolved from the Host header allowlist only,
// never from query, body, or cookie.

export function loadTenantRegistry(file, publicDir = CONFIG.PUBLIC_DIR) {
  assertOutsidePublicPath(file, publicDir, 'Tenant registry file');
  const stat = fs.lstatSync(path.resolve(file));
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536 ||
      (typeof process.getuid === 'function' && (stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600))) {
    throw new Error('Invalid tenant registry file.');
  }
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 16) throw new Error('Invalid tenant registry file.');
  const hosts = new Set();
  const dbs = new Set();
  for (const tenant of parsed) {
    if (!tenant || typeof tenant.tenant_id !== 'string' || !/^[a-z][a-z0-9-]{1,63}$/.test(tenant.tenant_id) ||
        typeof tenant.public_host !== 'string' || !/^[a-z0-9.-]+$/.test(tenant.public_host) ||
        typeof tenant.db_path !== 'string' || hosts.has(tenant.public_host) || dbs.has(path.resolve(tenant.db_path))) {
      throw new Error('Invalid tenant registry file.');
    }
    assertOutsidePublicPath(tenant.db_path, publicDir, 'Tenant database path');
    hosts.add(tenant.public_host);
    dbs.add(path.resolve(tenant.db_path));
  }
  return Object.freeze(parsed.map(t => Object.freeze({ ...t })));
}

export function tenantForHost(registry, hostHeader) {
  const host = String(hostHeader || '').toLowerCase().split(':')[0];
  return registry.find(t => t.public_host === host) || null;
}
