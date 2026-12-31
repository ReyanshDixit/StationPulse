# StationPulse Frozen Integration Contract

All parallel work streams MUST build strictly against this contract without altering `src/config.js`, `src/shared/*`, `src/db/*`, or `docs/CONTRACT.md`.

## 1. Stream Ownership & File Boundaries

| Stream | Owned Files |
|---|---|
| Lead (Foundation — DONE) | `package.json`, `src/config.js`, `src/shared/schemas.js`, `src/shared/catalog.js`, `src/shared/state-machine.js`, `src/db/schema.sql`, `src/db/database.js`, `src/db/seed.js`, `docs/CONTRACT.md` |
| Stream A: Agent, Bounded Tools & Safety | `src/domain/safety-gate.js`, `src/domain/closure-gate.js`, `src/agent/llm-adapter.js`, `src/agent/tools.js`, `src/agent/streams/*.js`, `src/agent/orchestrator.js` |
| Stream B: Incident Workflow & API | `src/services/station-service.js`, `src/services/incident-service.js`, `src/server/app.js`, `src/server/routes.js`, `src/server/index.js` |
| Stream C: Role UI (Ops / Partner / Tech / Driver) | `public/index.html`, `public/styles.css`, `public/js/api.js`, `public/js/components.js`, `public/js/views/ops.js`, `public/js/views/partner.js`, `public/js/views/tech.js`, `public/js/views/driver.js`, `public/js/views/incident-detail.js`, `public/js/main.js` |
| Stream D: Simulation, Tests & Docs | `scripts/simulate.js`, `test/state-machine.test.js`, `test/gates-and-safety.test.js`, `test/agent-and-tools.test.js`, `test/api-e2e.test.js`, `README.md` |

## 2. Stream A Exports (used by Stream B & Stream D)

### `src/domain/safety-gate.js`
- `detectHazards({ text = '', symptoms = [], telemetry = null })` -> `{ hasHazard, safetyLock, flags: [{ code, severity, message }] }`
- `validateRecommendedChecks(checkIds)` -> `{ valid, approvedIds, rejectedIds, reasons }`
- `validateAgentTextSafety(text)` -> `{ safe, violations: [{ code, match }] }`
- `shouldEscalate({ confidence, failedChecksCount, failedVerificationsCount, safetyResult, telemetryFresh, category, telemetryAgeMinutes })` -> `{ escalate, reasons, priority }`

### `src/domain/closure-gate.js`
- `evaluateVerificationCheckRecord(check, { nowMs = Date.now(), maxAgeMs = CONFIG.MAX_VERIFICATION_CHECK_AGE_MS, minObservedAfterIso = null })` -> `{ passed, fresh, reasons: string[], age_minutes: number }`
- `evaluateVerificationGate(db, incident, { nowMs = Date.now() })` -> `{ allowed, reasons: string[], latest_check, is_fresh, stale_checks_ignored: number }`
- `evaluateClosureGate(db, incident, { nowMs = Date.now() })` -> `{ allowed, reasons: string[], checks: { verification_present, verification_passed, verification_fresh, verification_newer_than_repair, no_safety_lock, state_ready_to_close, human_confirmation_approved }, latest_check, latest_confirmation }`

### `src/agent/tools.js`
- `TOOL_DEFINITIONS`: array of `{ name, description, inputSchema, sideEffect: 'READ'|'WRITE_SIMULATED', handler }`
- `invokeTool(db, { toolName, input, incidentId = null, agentRunId = null })` -> validates input against `SCHEMAS.tools[toolName]`, runs handler, logs row in `tool_invocations`, returns `{ ok, tool_name, output, validation_ok, error? }`.

### `src/agent/orchestrator.js`
- `runTriageOrchestration(db, incidentId, { actorRole = 'agent', actorName = 'StationPulse Orchestrator' })` -> runs `triage`, `driver_impact`, and either `diagnostics` or `escalation` streams; persists `agent_runs`, updates incident state & fields via valid FSM transitions, appends audit events, returns `{ incident_id, engine, triage, driver_impact, next_state, safety_result }`.
- `runDiagnosticsAfterCheck(db, incidentId, checkExecution)` -> evaluates check outcomes via `diagnostics` stream + safety gate, returns `{ recommended_next_state, escalate, reason, agent_run }`.
- `runVerificationStream(db, incidentId, { actorRole, actorName, mode = 'AUTO', note = '' })` -> invokes `run_health_verification_check` tool, evaluates `evaluateVerificationGate`, returns `{ verification_check, gate, recommended_next_state, agent_run }`.

## 3. Stream B Exports & REST API (used by Stream C & Stream D)

### `src/server/app.js`
- `createApp({ db })` -> returns Node `http.Server` request handler `(req, res) => ...` (also usable with `http.createServer` on ephemeral port `0` in tests!).

### REST API Endpoints (all JSON, `{ ok: true, data: ... }` or `{ ok: false, error: { code, message, details? } }`)
- `GET /api/health` -> `{ status: 'ok', mode: 'simulation', engine: 'deterministic-fallback', audit_chain: verifyAuditChain(db) }`
- `GET /api/catalog` -> `{ categories, approved_checks, states, allowed_transitions, config }`
- `GET /api/dashboard` -> `{ kpis, stations, incidents, audit_summary }`
  - `kpis`: `{ active_incidents, critical_escalated, closed_incidents, unavailable_bays, total_bays, sim_affected_swaps_per_hour, avg_sim_ttr_min, gate_blocked_incidents, audit_events_count, audit_chain_valid }`
- `GET /api/stations` -> array of stations with `bays`, `batteries`, `latest_telemetry`, `telemetry_fresh`, `telemetry_age_minutes`, `ready_batteries_count`
- `GET /api/stations/:id` -> single station detail
- `GET /api/stations/:id/alternatives` -> fresh simulated nearby stations ranked by ready packs + ETA (marks stale stations clearly!)
- `POST /api/simulate/telemetry` (body `SCHEMAS.simulateTelemetry`) -> inserts simulated telemetry snapshot (including `STALE` preset with old `observed_at`)
- `GET /api/incidents` (query `?state=&station_id=&category=`) -> list of incidents with summary fields
- `GET /api/incidents/:id` -> full incident bundle: `{ incident, station, bays, telemetry, evidence, check_executions, approved_checks, verification_checks, human_confirmations, handoffs, agent_runs, tool_invocations, audit_events, closure_gate, verification_gate, alternatives, allowed_transitions }`
- `POST /api/incidents` (body `SCHEMAS.createIncident`) -> checks duplicate window; if duplicate returns `200` with `{ duplicate: true, incident }`; else creates incident, runs `runTriageOrchestration`, returns `201` with `{ duplicate: false, incident, orchestration }`
- `POST /api/incidents/:id/info` (body `SCHEMAS.submitInfo`) -> records partner info evidence, re-runs safety check + triage
- `POST /api/incidents/:id/checks` (body `SCHEMAS.executeCheck`) -> validates check ID is in `APPROVED_CHECKS`, records check, runs `runDiagnosticsAfterCheck`, transitions state if appropriate
- `POST /api/incidents/:id/escalate` (body `SCHEMAS.escalateIncident`) -> manual/safety escalation + draft handoff creation (never auto-dispatches)
- `POST /api/incidents/:id/assign-tech` (body `SCHEMAS.assignTechnician`) -> human `ops` assigns technician (`ESCALATED -> TECH_ASSIGNED`)
- `POST /api/incidents/:id/start-repair` (body `SCHEMAS.startRepair`) -> `TECH_ASSIGNED/AWAITING_REPAIR -> IN_REPAIR`
- `POST /api/incidents/:id/repair-evidence` (body `SCHEMAS.recordRepairEvidence`) -> appends repair log evidence; optionally moves to `VERIFYING`
- `POST /api/incidents/:id/verify` (body `SCHEMAS.runVerification`) -> executes fresh health/charge check (simulated `FORCE_FAIL`/`FORCE_STALE`/`FORCE_PASS` fixtures only in explicit offline demo mode; otherwise HTTP 403 `VERIFICATION_MODE_REQUIRES_DEMO` with a `VERIFICATION_MODE_REJECTED` audit event), enforces verification gate (`VERIFYING -> VERIFIED` only on fresh PASS, else stays `IN_REPAIR`/`ESCALATED`)
- `POST /api/incidents/:id/confirm` (body `SCHEMAS.confirmClosure`) -> records human confirmation (`APPROVE`/`REJECT`); rejects `agent` role; `REJECT` moves `VERIFIED -> IN_REPAIR`
- `POST /api/incidents/:id/close` (body `SCHEMAS.closeIncident`) -> runs `evaluateClosureGate`; returns `409 CLOSURE_GATE_BLOCKED` with full `{ gate }` if ANY predicate fails; on success closes incident, restores safe bays, computes `sim_time_to_restore_min`
- `GET /api/audit` (query `?incident_id=&limit=`) -> recent append-only audit events + `chain_status`
- `GET /api/audit/verify` -> full SHA-256 hash chain verification result
- `POST /api/demo/reset` with exactly `{"actor_role":"ops","confirmation":"CREATE_NEW_SIMULATION"}` -> creates and selects a new verified seeded disk generation; retains prior history. For guided demo, add exactly `"offline_demo":true`; an effective external provider is rejected with HTTP 409 `DEMO_REQUIRES_OFFLINE` before rotation. Other extra fields or non-true values are rejected. Existing generation, audit, admission and idempotency checks remain in force.
