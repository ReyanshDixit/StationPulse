import { CONFIG, getConfiguredEngineName } from '../config.js';
import { closeDb, initDatabase, setDb, verifyAuditChain } from '../db/database.js';
import { seedDatabase, preflightSeedTarget, assertSeedTargetUnchanged } from '../db/seed.js';
import { createApp } from './app.js';
import { createLocalHttpServer, loopbackBindHost } from './perimeter.js';
import { assertOutsidePublicPath } from '../shared/local-path-policy.js';

const bindHost = loopbackBindHost(CONFIG.HOST, { deployed: CONFIG.DEPLOYED_MODE });
if (!Number.isInteger(CONFIG.PORT) || CONFIG.PORT < 0 || CONFIG.PORT > 65535) throw new Error('Invalid local server port.');
let auth, organizationFresh = false;
if (CONFIG.MODE === 'organization') {
  const { createOrganizationAuth } = await import('./auth.js');
  auth = createOrganizationAuth({ file: CONFIG.AUTH_FILE });
  const { organizationStorage } = await import('../shared/organization-storage.js');
  process.umask(0o077);
  const storage = organizationStorage({ dbPath: CONFIG.DB_PATH, publicDir: CONFIG.PUBLIC_DIR, authFile: CONFIG.AUTH_FILE });
  CONFIG.DB_PATH = storage.dbPath;
  organizationFresh = storage.fresh;
}
const preflight=preflightSeedTarget();
if (CONFIG.MODE === 'organization' && !organizationFresh && !preflight.result) throw new Error('Organization database is unpopulated behind its existing storage marker; preserve it and require manual recovery.');
assertSeedTargetUnchanged(preflight);
const db = initDatabase(preflight.db_path);
setDb(db);
if (auth && CONFIG.DEPLOYED_MODE && CONFIG.DB_PATH !== ':memory:') auth.attachSessionFile(`${CONFIG.DB_PATH}.sessions`);

const seedResult = seedDatabase(db, { skipIfPopulated: true });
const auditStatus = verifyAuditChain(db);
const engine = getConfiguredEngineName();

let oidc = null;
if (CONFIG.OIDC_ISSUER) {
  if (!auth || !CONFIG.DEPLOYED_MODE) throw new Error('OIDC requires deployed organization mode.');
  const fs = await import('node:fs');
  const { createOidc } = await import('./oidc.js');
  oidc = createOidc({
    issuer: CONFIG.OIDC_ISSUER, clientId: CONFIG.OIDC_CLIENT_ID, clientSecret: CONFIG.OIDC_CLIENT_SECRET,
    redirectUri: `https://${CONFIG.PUBLIC_HOST}/api/auth/oidc/callback`,
    mapping: (() => {
      assertOutsidePublicPath(CONFIG.OIDC_MAPPING_FILE, CONFIG.PUBLIC_DIR, 'OIDC mapping file');
      const stat = fs.lstatSync(CONFIG.OIDC_MAPPING_FILE);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32768 ||
          (typeof process.getuid === 'function' && (stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600))) {
        throw new Error('OIDC mapping file must be a private 0600 file.');
      }
      const mapping = JSON.parse(fs.readFileSync(CONFIG.OIDC_MAPPING_FILE, 'utf8'));
      const subs = new Set();
      if (!Array.isArray(mapping) || !mapping.length || mapping.length > 64 ||
          mapping.some(m => !m || typeof m.sub !== 'string' || !m.sub || subs.has(m.sub) || !subs.add(m.sub) ||
            typeof m.username !== 'string' || !/^[a-z][a-z0-9._-]{1,63}$/.test(m.username) || Object.keys(m).length !== 3 || !['ops','partner','technician','driver'].includes(m.role))) {
        throw new Error('Invalid OIDC mapping file.');
      }
      return mapping;
    })(),
    requiredAmr: CONFIG.OIDC_REQUIRED_AMR || 'mfa',
  });
}
const app = createApp({ db, auth, oidc, publicDir: CONFIG.PUBLIC_DIR, dbPath: CONFIG.DB_PATH, onGenerationChange: setDb });
const server = createLocalHttpServer(app);

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[StationPulse] Received ${signal}. Shutting down gracefully...`);
  server.close(() => {
    try {
      if (auth) auth.closeSessions();
      closeDb();
    } catch {
      console.error(JSON.stringify({ event: 'database_close_failed' }));
    }
    console.log('[StationPulse] Server stopped.');
    process.exit(0);
  });
  setTimeout(() => {
    console.error('[StationPulse] Forced exit after shutdown timeout.');
    process.exit(1);
  }, 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server.listen(CONFIG.PORT, bindHost, () => {
  const line = '═'.repeat(58);
  console.log(line);
  console.log('  StationPulse — Track 3 Recovery Control Plane');
  console.log(line);
  console.log(`  URL      : http://${bindHost === '::1' ? '[::1]' : bindHost}:${server.address().port}`);
  console.log(`  Mode     : ${CONFIG.MODE === 'organization' ? 'authenticated single-organization synthetic rehearsal (not equipment-certified)' : 'simulation (zero external deps)'}`);
  console.log(`  Engine   : ${engine}`);
  console.log('  Storage  : local simulation database');
  console.log(`  Seed     : ${seedResult.seeded ? `seeded (${seedResult.stations} stations, ${seedResult.incidents} incidents)` : 'skipped (already populated)'}`);
  console.log(`  Audit    : ${auditStatus.valid ? 'VALID' : 'INVALID'} (${auditStatus.total_events} events)`);
  console.log(line);
});
