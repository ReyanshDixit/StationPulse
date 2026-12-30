import { CONFIG } from '../src/config.js';
import { createFreshDemoGeneration } from '../src/db/seed.js';
import { loopbackBindHost } from '../src/server/perimeter.js';

loopbackBindHost(CONFIG.HOST);
if (!Number.isInteger(CONFIG.PORT) || CONFIG.PORT < 0 || CONFIG.PORT > 65535) throw new Error('Invalid local demo port.');
CONFIG.LLM_PROVIDER = 'none';
CONFIG.OPENAI_API_KEY = '';
CONFIG.GEMINI_API_KEY = '';
const generation = createFreshDemoGeneration(CONFIG.DB_PATH);
CONFIG.DB_PATH = generation.db_path;
console.log(`[StationPulse] New simulation database: ${generation.db_path}`);
console.log('[StationPulse] Previous history retained; external provider disabled for this run.');
await import('../src/server/index.js');
