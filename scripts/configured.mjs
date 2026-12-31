import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { assertOutsidePublicPath } from '../src/shared/local-path-policy.js';

const allowed = new Set([
  'HOST', 'PORT', 'STATIONPULSE_DB_PATH', 'STATIONPULSE_MODE', 'STATIONPULSE_DEMO_MODE', 'STATIONPULSE_DEPLOYED_MODE', 'STATIONPULSE_PUBLIC_HOST', 'STATIONPULSE_DEPLOYMENT_APPROVED_BY', 'STATIONPULSE_DEPLOYMENT_APPROVED_AT', 'STATIONPULSE_DEPLOYMENT_APPROVED_FOR', 'STATIONPULSE_PROVENANCE_KEY_FILE', 'STATIONPULSE_AUTH_FILE', 'STATIONPULSE_OIDC_ISSUER', 'STATIONPULSE_OIDC_CLIENT_ID', 'STATIONPULSE_OIDC_CLIENT_SECRET', 'STATIONPULSE_OIDC_MAPPING_FILE', 'STATIONPULSE_OIDC_REQUIRED_AMR', 'STATIONPULSE_ANCHOR_URL', 'STATIONPULSE_ANCHOR_SECRET', 'STATIONPULSE_LLM_PROVIDER', 'OPENAI_API_KEY', 'GEMINI_API_KEY',
  'STATIONPULSE_LLM_TIMEOUT_MS', 'MAX_TELEMETRY_AGE_MS', 'MAX_VERIFICATION_CHECK_AGE_MS', 'DUPLICATE_REPORT_WINDOW_MS',
]);
const limit = 65536;
const root = fileURLToPath(new URL('..', import.meta.url));

function readConfiguration(file) {
  const publicDir = path.join(root, 'public');
  assertOutsidePublicPath(file, publicDir, 'Configuration file');
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    const current = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || !current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino) throw new Error();
    assertOutsidePublicPath(file, publicDir, 'Configuration file');
    const bytes = Buffer.alloc(limit + 1);
    let total = 0;
    while (total < bytes.length) {
      const count = fs.readSync(fd, bytes, total, bytes.length - total, null);
      if (!count) break;
      total += count;
    }
    if (total > limit) throw new Error();
    const finalStat = fs.fstatSync(fd);
    if (!finalStat.isFile() || finalStat.nlink !== 1 || finalStat.dev !== stat.dev || finalStat.ino !== stat.ino) throw new Error();
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, total)), privateReadable: typeof process.getuid === 'function' && finalStat.uid === process.getuid() && [0o400, 0o600].includes(finalStat.mode & 0o7777) };
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error('Configuration file missing. Copy .env.example to .env or pass --config-file <file>.');
    throw new Error('Configuration file must be a readable UTF-8 regular file of at most 64 KiB (no symlink or hardlink).');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function applyConfiguration({ text, privateReadable }) {
  const values = new Map();
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    const match = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^'"#\r\n]*?)\s*(?:#.*)?$/.exec(line);
    if (!match || !allowed.has(match[1]) || values.has(match[1])) throw new Error(`Invalid, duplicate or unsupported configuration entry at line ${index + 1}.`);
    let value;
    try { value = parseEnv(line)[match[1]]; } catch {}
    if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) throw new Error(`Invalid configuration value at line ${index + 1}.`);
    values.set(match[1], value);
  }
  if ((values.get('OPENAI_API_KEY') || values.get('GEMINI_API_KEY')) && !privateReadable) throw new Error('Configuration file containing provider credentials must be owner-only (0400 or 0600 on POSIX); leave both fields blank if private permissions cannot be verified.');
  for (const [name, value] of values) {
    if (!Object.hasOwn(process.env, name)) process.env[name] = value;
  }
}

const [action, option, filename, ...rest] = process.argv.slice(2);
if (!['check', 'start', 'demo', 'organization'].includes(action) || rest.length || (option !== undefined && (option !== '--config-file' || !filename))) {
  console.error('Usage: node scripts/configured.mjs <check|start|demo|organization> [--config-file <file>]');
  process.exitCode = 2;
} else {
  try {
    applyConfiguration(readConfiguration(filename ? path.resolve(filename) : path.join(root, '.env')));
    if (action === 'demo') {
      if (process.env.STATIONPULSE_MODE === 'organization' || process.env.STATIONPULSE_AUTH_FILE) throw new Error('Organization configuration cannot be used by the demo launcher. Use an independent simulation configuration.');
      process.env.STATIONPULSE_LLM_PROVIDER = 'none';
      process.env.OPENAI_API_KEY = '';
      process.env.GEMINI_API_KEY = '';
    }
    const { CONFIG, getConfiguredProvider, getConfiguredEngineName } = await import('../src/config.js');
    const { loopbackBindHost } = await import('../src/server/perimeter.js');
    const host = loopbackBindHost(CONFIG.HOST, { deployed: CONFIG.DEPLOYED_MODE });
    if (action === 'organization' && (!filename || CONFIG.MODE !== 'organization')) throw new Error('Organization startup requires --config-file and STATIONPULSE_MODE=organization.');
    if (action === 'start' && CONFIG.MODE === 'organization') throw new Error('Organization startup requires npm run organization:start with the explicit configuration.');
    let storageStatus;
    if (CONFIG.MODE === 'organization') {
      const { createOrganizationAuth } = await import('../src/server/auth.js');
      createOrganizationAuth({ file: CONFIG.AUTH_FILE });
      const { organizationStorage } = await import('../src/shared/organization-storage.js');
      process.umask(0o077);
      storageStatus = organizationStorage({ dbPath: CONFIG.DB_PATH, publicDir: CONFIG.PUBLIC_DIR, authFile: CONFIG.AUTH_FILE, initialize: action === 'organization', allowUnmarked: action === 'check' });
    }
    if (action === 'check') {
      const configured = CONFIG.LLM_PROVIDER;
      const effective = getConfiguredProvider();
      const { ADAPTER_LIMITS } = await import('../src/agent/llm-adapter.js');
      console.log(JSON.stringify({
        ok: true, mode: CONFIG.MODE === 'organization' ? 'organization-rehearsal' : 'simulation', host, port: CONFIG.PORT,
        storage: CONFIG.DB_PATH === ':memory:' ? 'memory' : process.env.STATIONPULSE_DB_PATH ? 'custom-file' : 'default-file',
        configured_provider: configured, effective_engine: getConfiguredEngineName(),
        credential_status: ['none','ollama'].includes(configured) ? 'not-required' : effective === 'none' ? 'missing-offline-fallback' : 'present-not-validated',
        llm_timeout_ms: Math.min(CONFIG.LLM_TIMEOUT_MS, ADAPTER_LIMITS.timeoutCeilingMs),
        freshness: { max_telemetry_age_ms: CONFIG.MAX_TELEMETRY_AGE_MS, max_verification_check_age_ms: CONFIG.MAX_VERIFICATION_CHECK_AGE_MS, duplicate_report_window_ms: CONFIG.DUPLICATE_REPORT_WINDOW_MS },
        provider_network_test: 'not-run', database_test: 'not-run', production_ready: false,
        ...(storageStatus ? { organization_storage: storageStatus.state, account_file: 'validated', equipment_certified: false } : {}),
      }, null, 2));
    } else if (action === 'demo') {
      const { startDemo } = await import('./start-demo.mjs');
      await startDemo();
    } else {
      await import('../src/server/index.js');
    }
  } catch (error) {
    const known = /^(?:Configuration file |Simulation database |Invalid, duplicate |Invalid configuration value |Invalid positive integer configuration: |Invalid local server port\.|Invalid STATIONPULSE_MODE: |Invalid STATIONPULSE_DEMO_MODE: |Invalid STATIONPULSE_DEPLOYED_MODE: |Deployed mode |Demo mode |Invalid organization account file\.|Organization |Invalid STATIONPULSE_LLM_PROVIDER: |Invalid credential format: |StationPulse must bind to )/.test(error?.message || '');
    console.error(known ? error.message : 'Configuration or startup failed. Check the local setup and database ownership; no configuration values were logged.');
    process.exitCode = 1;
  }
}
