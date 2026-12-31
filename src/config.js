import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertOutsidePublicPath } from './shared/local-path-policy.js';
import { assertSimulationStorage } from './shared/organization-storage.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

export const CONFIG = {
  ROOT_DIR,
  MODE: process.env.STATIONPULSE_MODE || 'simulation',
  DEMO_MODE: process.env.STATIONPULSE_DEMO_MODE === 'true',
  DEPLOYED_MODE: process.env.STATIONPULSE_DEPLOYED_MODE === 'true',
  PUBLIC_HOST: (process.env.STATIONPULSE_PUBLIC_HOST || '').toLowerCase(),
  DEPLOYMENT_APPROVED_BY: process.env.STATIONPULSE_DEPLOYMENT_APPROVED_BY || '',
  DEPLOYMENT_APPROVED_AT: process.env.STATIONPULSE_DEPLOYMENT_APPROVED_AT || '',
  DEPLOYMENT_APPROVED_FOR: (process.env.STATIONPULSE_DEPLOYMENT_APPROVED_FOR || '').toLowerCase(),
  PROVENANCE_KEY_FILE: process.env.STATIONPULSE_PROVENANCE_KEY_FILE || '',
  ANCHOR_URL: process.env.STATIONPULSE_ANCHOR_URL || '',
  OIDC_ISSUER: process.env.STATIONPULSE_OIDC_ISSUER || '',
  OIDC_CLIENT_ID: process.env.STATIONPULSE_OIDC_CLIENT_ID || '',
  OIDC_CLIENT_SECRET: process.env.STATIONPULSE_OIDC_CLIENT_SECRET || '',
  OIDC_MAPPING_FILE: process.env.STATIONPULSE_OIDC_MAPPING_FILE || '',
  OIDC_REQUIRED_AMR: process.env.STATIONPULSE_OIDC_REQUIRED_AMR || '',
  AUTH_FILE: process.env.STATIONPULSE_AUTH_FILE || '',
  PUBLIC_DIR: path.join(ROOT_DIR, 'public'),
  DB_PATH: process.env.STATIONPULSE_DB_PATH || path.join(ROOT_DIR, 'data', 'stationpulse.db'),
  SCHEMA_PATH: path.join(ROOT_DIR, 'src', 'db', 'schema.sql'),
  PORT: Number(process.env.PORT || 3000),
  HOST: process.env.HOST || '127.0.0.1',

  // Freshness windows (ms)
  MAX_TELEMETRY_AGE_MS: Number(process.env.MAX_TELEMETRY_AGE_MS || 10 * 60 * 1000), // 10 min
  MAX_VERIFICATION_CHECK_AGE_MS: Number(process.env.MAX_VERIFICATION_CHECK_AGE_MS || 15 * 60 * 1000), // 15 min
  DUPLICATE_REPORT_WINDOW_MS: Number(process.env.DUPLICATE_REPORT_WINDOW_MS || 2 * 60 * 60 * 1000), // 2 hours

  // Deterministic safety & escalation thresholds
  MIN_AGENT_CONFIDENCE: 0.55,
  MAX_FAILED_GUIDED_CHECKS: 2,
  MAX_FAILED_VERIFICATIONS: 2,
  MAX_SAFE_TEMP_C: 45.0,
  MIN_SAFE_VOLTAGE_V: 195.0,
  MAX_SAFE_VOLTAGE_V: 255.0,
  MIN_PASSING_CHARGE_VOLTAGE_V: 56.0,
  MIN_PASSING_CHARGE_CURRENT_A: 8.0,

  // Capacity simulation constants
  SWAPS_PER_BAY_PER_HOUR: 4,

  // Optional LLM configuration (offline deterministic fallback is always default)
  LLM_PROVIDER: (process.env.STATIONPULSE_LLM_PROVIDER || 'none').toLowerCase(),
  OPENAI_API_KEY: process.env.OPENAI_API_KEY || '',
  GEMINI_API_KEY: process.env.GEMINI_API_KEY || '',
  LLM_TIMEOUT_MS: Number(process.env.STATIONPULSE_LLM_TIMEOUT_MS || 6000),
};

for (const name of ["MAX_TELEMETRY_AGE_MS", "MAX_VERIFICATION_CHECK_AGE_MS", "DUPLICATE_REPORT_WINDOW_MS", "LLM_TIMEOUT_MS"]) {
  if (!Number.isSafeInteger(CONFIG[name]) || CONFIG[name] <= 0) throw new Error(`Invalid positive integer configuration: ${name}`);
}

if (!['simulation', 'organization'].includes(CONFIG.MODE)) throw new Error('Invalid STATIONPULSE_MODE: use simulation or organization.');
if (process.env.STATIONPULSE_DEMO_MODE !== undefined && !['true', 'false'].includes(process.env.STATIONPULSE_DEMO_MODE)) throw new Error('Invalid STATIONPULSE_DEMO_MODE: use true or false.');
if (CONFIG.MODE === 'organization' && CONFIG.DEMO_MODE) throw new Error('Demo mode cannot be enabled in organization mode.');
if (process.env.STATIONPULSE_DEPLOYED_MODE !== undefined && !['true', 'false'].includes(process.env.STATIONPULSE_DEPLOYED_MODE)) throw new Error('Invalid STATIONPULSE_DEPLOYED_MODE: use true or false.');
if (CONFIG.DEPLOYED_MODE) {
  if (CONFIG.MODE !== 'organization') throw new Error('Deployed mode requires organization mode.');
  if (CONFIG.DEMO_MODE) throw new Error('Deployed mode cannot be enabled with demo mode.');
  if (String(CONFIG.LLM_PROVIDER || 'none').toLowerCase() !== 'none') throw new Error('Deployed mode requires the offline provider.');
  if (!CONFIG.PROVENANCE_KEY_FILE) throw new Error('Deployed mode requires a provenance key file.');
  if (!CONFIG.DEPLOYMENT_APPROVED_BY.trim() || !Number.isFinite(Date.parse(CONFIG.DEPLOYMENT_APPROVED_AT)) || Date.parse(CONFIG.DEPLOYMENT_APPROVED_AT) > Date.now() || Date.now() - Date.parse(CONFIG.DEPLOYMENT_APPROVED_AT) > 90*24*60*60*1000 || CONFIG.DEPLOYMENT_APPROVED_FOR !== CONFIG.PUBLIC_HOST) throw new Error('Deployed mode requires recorded deployment approval.');
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(CONFIG.PUBLIC_HOST) || CONFIG.PUBLIC_HOST.includes('..') || CONFIG.PUBLIC_HOST === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(CONFIG.PUBLIC_HOST)) throw new Error('Deployed mode requires a valid public host allowlist entry.');
}
if (CONFIG.MODE === 'simulation') {
  if (CONFIG.AUTH_FILE) throw new Error('Organization account file requires explicit organization mode.');
  assertSimulationStorage(CONFIG.DB_PATH);
} else {
  if (!CONFIG.AUTH_FILE || !process.env.STATIONPULSE_DB_PATH || CONFIG.DB_PATH === ':memory:') throw new Error('Organization mode requires an explicit private disk database and account file.');
  assertOutsidePublicPath(CONFIG.AUTH_FILE, CONFIG.PUBLIC_DIR, 'Organization account file');
  if (CONFIG.LLM_PROVIDER !== 'none' || CONFIG.OPENAI_API_KEY || CONFIG.GEMINI_API_KEY) throw new Error('Organization rehearsal requires provider none and blank provider keys.');
}
if (CONFIG.DB_PATH !== ':memory:') assertOutsidePublicPath(CONFIG.DB_PATH, CONFIG.PUBLIC_DIR, 'Simulation database');
if (!Number.isInteger(CONFIG.PORT) || CONFIG.PORT < 0 || CONFIG.PORT > 65535) throw new Error('Invalid local server port.');
if (!['none', 'openai', 'gemini', 'ollama'].includes(CONFIG.LLM_PROVIDER)) throw new Error('Invalid STATIONPULSE_LLM_PROVIDER: use none, openai, gemini or ollama.');
for (const name of ['OPENAI_API_KEY', 'GEMINI_API_KEY']) {
  if (/[^\x21-\x7e]/.test(CONFIG[name])) throw new Error(`Invalid credential format: ${name}.`);
}

export function getConfiguredProvider() {
  const provider = String(CONFIG.LLM_PROVIDER || 'none').toLowerCase();
  if (provider === 'ollama' && CONFIG.MODE === 'simulation') return 'ollama';
  if (provider === 'openai' && CONFIG.OPENAI_API_KEY) return 'openai';
  if (provider === 'gemini' && CONFIG.GEMINI_API_KEY) return 'gemini';
  return 'none';
}

export function getConfiguredEngineName() {
  const provider = getConfiguredProvider();
  return provider === 'none' ? 'deterministic-fallback' : `llm-${provider}`;
}

export function isDemoMode() {
  return CONFIG.MODE === 'simulation' && CONFIG.DEMO_MODE === true && String(CONFIG.LLM_PROVIDER || 'none').toLowerCase() === 'none';
}

export function isDeployedMode() {
  return CONFIG.DEPLOYED_MODE === true && CONFIG.MODE === 'organization' && CONFIG.DEMO_MODE !== true;
}
