import http from 'node:http';
import { CONFIG } from '../config.js';
import { closeDb, initDatabase, setDb, verifyAuditChain } from '../db/database.js';
import { seedDatabase } from '../db/seed.js';
import { createApp } from './app.js';

const db = initDatabase(CONFIG.DB_PATH);
setDb(db);

const seedResult = seedDatabase(db, { skipIfPopulated: true });
const auditStatus = verifyAuditChain(db);
const engine =
  CONFIG.LLM_PROVIDER === 'openai' && CONFIG.OPENAI_API_KEY
    ? 'llm-openai'
    : CONFIG.LLM_PROVIDER === 'gemini' && CONFIG.GEMINI_API_KEY
      ? 'llm-gemini'
      : 'deterministic-fallback';

const app = createApp({ db, publicDir: CONFIG.PUBLIC_DIR });
const server = http.createServer(app);

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[StationPulse] Received ${signal}. Shutting down gracefully...`);
  server.close(() => {
    try {
      closeDb();
    } catch (err) {
      console.error('[StationPulse] Error closing DB:', err);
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

server.listen(CONFIG.PORT, CONFIG.HOST, () => {
  const line = '═'.repeat(58);
  console.log(line);
  console.log('  StationPulse — Track 3 Recovery Control Plane');
  console.log(line);
  console.log(`  URL      : http://${CONFIG.HOST}:${CONFIG.PORT}`);
  console.log(`  Mode     : simulation (zero external deps)`);
  console.log(`  Engine   : ${engine}`);
  console.log(`  DB Path  : ${CONFIG.DB_PATH}`);
  console.log(`  Seed     : ${seedResult.seeded ? `seeded (${seedResult.stations} stations, ${seedResult.incidents} incidents)` : 'skipped (already populated)'}`);
  console.log(`  Audit    : ${auditStatus.valid ? 'VALID' : 'INVALID'} (${auditStatus.total_events} events)`);
  console.log(line);
});
