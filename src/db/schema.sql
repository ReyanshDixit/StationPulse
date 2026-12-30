PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS stations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  area TEXT NOT NULL,
  city TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  total_bays INTEGER NOT NULL,
  swaps_per_bay_per_hour INTEGER NOT NULL DEFAULT 4,
  status TEXT NOT NULL DEFAULT 'ONLINE', -- ONLINE | DEGRADED | OFFLINE
  is_simulated INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bays (
  id TEXT PRIMARY KEY, -- e.g. STN-NCR-01:B1
  station_id TEXT NOT NULL REFERENCES stations(id) ON DELETE CASCADE,
  bay_code TEXT NOT NULL, -- B1, B2, ...
  status TEXT NOT NULL DEFAULT 'AVAILABLE', -- AVAILABLE | CHARGING | UNAVAILABLE | DEGRADED | LOCKED_SAFETY
  charger_model TEXT NOT NULL,
  current_battery_id TEXT,
  status_reason TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(station_id, bay_code)
);

CREATE TABLE IF NOT EXISTS batteries (
  id TEXT PRIMARY KEY, -- e.g. BAT-901
  station_id TEXT NOT NULL REFERENCES stations(id) ON DELETE CASCADE,
  bay_code TEXT,
  serial TEXT NOT NULL UNIQUE,
  chemistry TEXT NOT NULL DEFAULT 'LFP-48V',
  soc_pct INTEGER NOT NULL CHECK(soc_pct >= 0 AND soc_pct <= 100),
  soh_pct INTEGER NOT NULL CHECK(soh_pct >= 0 AND soh_pct <= 100),
  cycle_count INTEGER NOT NULL DEFAULT 0,
  temp_c REAL NOT NULL DEFAULT 30.0,
  status TEXT NOT NULL DEFAULT 'READY', -- READY | CHARGING | FAULTY | QUARANTINE
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS telemetry_snapshots (
  id TEXT PRIMARY KEY,
  station_id TEXT NOT NULL REFERENCES stations(id) ON DELETE CASCADE,
  bay_code TEXT,
  mains_voltage_v REAL NOT NULL,
  mains_frequency_hz REAL NOT NULL,
  output_voltage_v REAL NOT NULL,
  output_current_a REAL NOT NULL,
  ambient_temp_c REAL NOT NULL,
  pack_temp_c REAL NOT NULL,
  error_code TEXT,
  network_status TEXT NOT NULL DEFAULT 'CONNECTED', -- CONNECTED | INTERMITTENT | OFFLINE
  observed_at TEXT NOT NULL,
  is_simulated INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS incidents (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  station_id TEXT NOT NULL REFERENCES stations(id),
  affected_bay_ids_json TEXT NOT NULL,
  category TEXT NOT NULL,
  severity TEXT NOT NULL,
  state TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  symptoms_json TEXT NOT NULL DEFAULT '[]',
  reporter_role TEXT NOT NULL,
  reporter_name TEXT NOT NULL,
  likely_causes_json TEXT NOT NULL DEFAULT '[]',
  confidence REAL,
  missing_info_questions_json TEXT NOT NULL DEFAULT '[]',
  recommended_check_ids_json TEXT NOT NULL DEFAULT '[]',
  safety_flags_json TEXT NOT NULL DEFAULT '[]',
  safety_locked INTEGER NOT NULL DEFAULT 0,
  active_handoff_id TEXT,
  affected_capacity_slots INTEGER NOT NULL DEFAULT 0,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  is_duplicate_of TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  first_response_at TEXT,
  restored_at TEXT,
  closed_at TEXT,
  sim_time_to_restore_min REAL
);

CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  type TEXT NOT NULL, -- FAULT_REPORT | TELEMETRY_REF | PARTNER_INFO | CHECK_RESULT | REPAIR_LOG | DUPLICATE_REPORT | SAFETY_LOCK | SYSTEM_NOTE
  actor_role TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  summary TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS check_executions (
  id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  check_id TEXT NOT NULL,
  title TEXT NOT NULL,
  instruction TEXT NOT NULL,
  outcome TEXT NOT NULL, -- PASS | FAIL | UNABLE
  actor_role TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  note TEXT,
  observed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS verification_checks (
  id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  station_id TEXT NOT NULL REFERENCES stations(id),
  bay_ids_json TEXT NOT NULL,
  health_ok INTEGER NOT NULL,
  charge_cycle_ok INTEGER NOT NULL,
  soh_ok INTEGER NOT NULL,
  voltage_v REAL NOT NULL,
  current_a REAL NOT NULL,
  temp_c REAL NOT NULL,
  result TEXT NOT NULL, -- PASS | FAIL
  failure_reasons_json TEXT NOT NULL DEFAULT '[]',
  performed_by_role TEXT NOT NULL,
  performed_by_name TEXT NOT NULL,
  note TEXT,
  is_simulated INTEGER NOT NULL DEFAULT 1,
  observed_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS human_confirmations (
  id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  verification_check_id TEXT REFERENCES verification_checks(id),
  confirmed_by TEXT NOT NULL,
  role TEXT NOT NULL,
  decision TEXT NOT NULL, -- APPROVE | REJECT
  attestation INTEGER NOT NULL,
  note TEXT,
  confirmed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS handoffs (
  id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  priority TEXT NOT NULL, -- P1_SAFETY | P2_URGENT | P3_STANDARD
  status TEXT NOT NULL, -- DRAFT | ASSIGNED | IN_PROGRESS | RESOLVED
  reason TEXT NOT NULL,
  required_skills_json TEXT NOT NULL DEFAULT '[]',
  safety_precautions_json TEXT NOT NULL DEFAULT '[]',
  dossier_json TEXT NOT NULL,
  assigned_tech_name TEXT,
  assigned_by TEXT,
  eta_minutes INTEGER,
  created_at TEXT NOT NULL,
  assigned_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  stream TEXT NOT NULL, -- triage | diagnostics | driver_impact | escalation | verification
  engine TEXT NOT NULL, -- deterministic-fallback | llm-validated
  confidence REAL,
  summary TEXT NOT NULL,
  structured_output_json TEXT NOT NULL,
  safety_verdict_json TEXT NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tool_invocations (
  id TEXT PRIMARY KEY,
  agent_run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
  incident_id TEXT REFERENCES incidents(id) ON DELETE CASCADE,
  tool_name TEXT NOT NULL,
  input_json TEXT NOT NULL,
  output_json TEXT NOT NULL,
  validation_ok INTEGER NOT NULL,
  error_message TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  incident_id TEXT,
  event_type TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT,
  actor_role TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  event_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Strict append-only enforcement at the database engine level
CREATE TRIGGER IF NOT EXISTS trg_audit_events_no_update
BEFORE UPDATE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit_events is strictly append-only; UPDATE is prohibited');
END;

CREATE TRIGGER IF NOT EXISTS trg_audit_events_no_delete
BEFORE DELETE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit_events is strictly append-only; DELETE is prohibited');
END;

CREATE INDEX IF NOT EXISTS idx_incidents_station ON incidents(station_id);
CREATE INDEX IF NOT EXISTS idx_incidents_state ON incidents(state);
CREATE INDEX IF NOT EXISTS idx_telemetry_station_time ON telemetry_snapshots(station_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_evidence_incident ON evidence(incident_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_audit_incident ON audit_events(incident_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_verifications_incident ON verification_checks(incident_id, observed_at DESC);
