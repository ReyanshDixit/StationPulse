import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

export const CONFIG = {
  ROOT_DIR,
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
  LLM_PROVIDER: process.env.STATIONPULSE_LLM_PROVIDER || 'none',
  OPENAI_API_KEY: process.env.OPENAI_API_KEY || '',
  GEMINI_API_KEY: process.env.GEMINI_API_KEY || '',
  LLM_TIMEOUT_MS: Number(process.env.STATIONPULSE_LLM_TIMEOUT_MS || 6000),
};

for (const name of ["MAX_TELEMETRY_AGE_MS", "MAX_VERIFICATION_CHECK_AGE_MS", "DUPLICATE_REPORT_WINDOW_MS", "LLM_TIMEOUT_MS"]) {
  if (!Number.isFinite(CONFIG[name]) || CONFIG[name] <= 0) throw new Error(`Invalid positive finite configuration: ${name}`);
}
