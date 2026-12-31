import { pathToFileURL } from 'node:url';

export async function startDemo() {
  if (process.env.STATIONPULSE_MODE === 'organization' || process.env.STATIONPULSE_AUTH_FILE) throw new Error('Organization configuration cannot be used by the demo launcher. Use an independent simulation configuration.');
  process.env.STATIONPULSE_LLM_PROVIDER = 'none';
  process.env.STATIONPULSE_DEMO_MODE = 'true';
  process.env.OPENAI_API_KEY = '';
  process.env.GEMINI_API_KEY = '';
  const { CONFIG } = await import('../src/config.js');
  const { createFreshDemoGeneration } = await import('../src/db/seed.js');
  const { loopbackBindHost } = await import('../src/server/perimeter.js');
  loopbackBindHost(CONFIG.HOST);
  if (!Number.isInteger(CONFIG.PORT) || CONFIG.PORT < 0 || CONFIG.PORT > 65535) throw new Error('Invalid local demo port.');
  CONFIG.LLM_PROVIDER = 'none';
  CONFIG.DEMO_MODE = true;
  CONFIG.OPENAI_API_KEY = '';
  CONFIG.GEMINI_API_KEY = '';
  const generation = createFreshDemoGeneration(CONFIG.DB_PATH);
  CONFIG.DB_PATH = generation.db_path;
  console.log(`[StationPulse] New simulation database: ${generation.db_path}`);
  console.log('[StationPulse] Previous history retained; external provider disabled for this run.');
  await import('../src/server/index.js');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  const usage = 'Usage: npm run demo [-- --help]';
  if (args.length === 0) await startDemo();
  else if (args.length === 1 && args[0] === '--help') console.log(usage);
  else { console.error(usage); process.exitCode = 2; }
}
