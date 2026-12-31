import { CONFIG, getConfiguredEngineName } from '../config.js';
import { closeDb, initDatabase, setDb, verifyAuditChain } from '../db/database.js';
import { seedDatabase, preflightSeedTarget, assertSeedTargetUnchanged } from '../db/seed.js';
import { createApp } from './app.js';
import { createLocalHttpServer, loopbackBindHost } from './perimeter.js';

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

const app = createApp({ db, auth, publicDir: CONFIG.PUBLIC_DIR, dbPath: CONFIG.DB_PATH, onGenerationChange: setDb });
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
