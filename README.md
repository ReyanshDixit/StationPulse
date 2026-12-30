# StationPulse

> **HackSmart 2.0 — Track 3: Station Back in Service**  
> Deterministic multi-agent EV battery swap station fault recovery with external safety gates, bounded tool schemas, human-confirmed closure, and an append-only SHA-256 hash-chained audit trail.

> **Disclosure — Simulated Environment Only**  
> - **Simulated Data**: All stations, bays, batteries, telemetry snapshots, and verification checks are synthetic simulations seeded for the Delhi NCR corridor.  
> - **No Real Equipment Control**: StationPulse never connects to, commands, resets, or energizes real EV swap hardware or electrical breakers.  
> - **No Auto-Dispatch**: Escalations produce `DRAFT` technician handoff dossiers only. A human Ops operator must explicitly review and assign every technician.

---

## Track 3 Overview

When an EV battery swap bay stops charging, every minute offline costs swap capacity and strands riders. StationPulse keeps **human safety and operational proof** outside the LLM:

- **Role-specific workbench** for **Ops**, **Station Partner**, **Technician**, and **Driver** workflows.
- **Offline-first deterministic multi-agent orchestration** (`triage`, `diagnostics`, `driver_impact`, `escalation`, `verification`) that works out-of-the-box with zero API keys.
- **Strict external gates** implemented in plain deterministic JavaScript and enforced at the SQLite trigger layer — no agent or LLM output can bypass safety locks, skip verification, self-confirm closure, or rewrite audit history.

---

## Architecture

```mermaid
flowchart TD
    UI["Role UI (public/)\nOps | Partner | Technician | Driver"]
    API["Node 22 HTTP REST API\nsrc/server/app.js & routes.js"]
    SVC["Domain Services\nstation-service.js | incident-service.js"]
    ORCH["Orchestrator & Agent Streams\ntriage | diagnostics | driver_impact | escalation | verification"]
    LLM["LLM Adapter\n(default: deterministic-fallback)"]
    TOOLS["7 Bounded Tools\nstrict additionalProperties: false"]
    SG["External Safety Gate\nsrc/domain/safety-gate.js"]
    CG["External Verification & Closure Gate\nsrc/domain/closure-gate.js"]
    FSM["Explicit State Machine\nsrc/shared/state-machine.js"]
    DB[("SQLite (node:sqlite)\nAppend-Only Triggers + SHA-256 Audit Chain")]

    UI -->|JSON REST| API
    API --> SVC
    SVC --> FSM
    SVC --> SG
    SVC --> CG
    SVC --> ORCH
    ORCH --> LLM
    ORCH --> TOOLS
    TOOLS --> SG
    TOOLS --> DB
    SVC --> DB
```

```text
Role UI (Ops / Partner / Tech / Driver)
            │  JSON REST (/api/*)
            ▼
Node 22 HTTP Server (src/server/)
            │
            ▼
Incident & Station Services (src/services/)
   ├── Explicit State Machine (src/shared/state-machine.js)
   ├── External Safety Gate (src/domain/safety-gate.js)
   ├── External Closure Gate (src/domain/closure-gate.js)
   └── Orchestrator (src/agent/orchestrator.js)
          ├── Streams: triage, diagnostics, driver_impact, escalation, verification
          ├── Adapter: offline deterministic fallback (optional LLM validated)
          └── 7 Bounded Tools (schema-validated, logged to tool_invocations)
            │
            ▼
SQLite Database (node:sqlite) + Append-Only Triggers + SHA-256 Hash Chain
```

---

## Incident State Machine

Every transition is validated outside the LLM via `assertTransition()` in [`src/shared/state-machine.js`](src/shared/state-machine.js). `CLOSED` is strictly terminal (reopen prohibited). Database state and restoration guards reject illegal direct updates. The hash chain and semantic replay are verified separately; an old database with invalid history is not silently repaired.

```mermaid
stateDiagram-v2
    [*] --> REPORTED
    REPORTED --> TRIAGING
    REPORTED --> ESCALATED
    TRIAGING --> NEEDS_INFO
    TRIAGING --> GUIDED_CHECKS
    TRIAGING --> ESCALATED
    NEEDS_INFO --> TRIAGING
    NEEDS_INFO --> ESCALATED
    GUIDED_CHECKS --> AWAITING_REPAIR
    GUIDED_CHECKS --> ESCALATED
    GUIDED_CHECKS --> VERIFYING
    GUIDED_CHECKS --> NEEDS_INFO
    ESCALATED --> TECH_ASSIGNED
    ESCALATED --> AWAITING_REPAIR
    TECH_ASSIGNED --> IN_REPAIR
    TECH_ASSIGNED --> ESCALATED
    IN_REPAIR --> AWAITING_REPAIR
    IN_REPAIR --> VERIFYING
    IN_REPAIR --> ESCALATED
    AWAITING_REPAIR --> IN_REPAIR
    AWAITING_REPAIR --> VERIFYING
    AWAITING_REPAIR --> ESCALATED
    VERIFYING --> VERIFIED
    VERIFYING --> IN_REPAIR
    VERIFYING --> ESCALATED
    VERIFIED --> CLOSED
    VERIFIED --> IN_REPAIR
    CLOSED --> [*]
```

Invalid jumps such as `REPORTED -> CLOSED`, `GUIDED_CHECKS -> CLOSED`, `ESCALATED -> CLOSED`, or `VERIFYING -> CLOSED` return HTTP `409 INVALID_TRANSITION`. Any attempt to transition out of `CLOSED` returns HTTP `409 TERMINAL_STATE`.

---

## External Safety, Verification & Closure Gates

All thresholds live in [`src/config.js`](src/config.js) and [`src/shared/catalog.js`](src/shared/catalog.js):

| Gate | Module | Key Rules |
|---|---|---|
| **Hazard Detection** | `src/domain/safety-gate.js` | Flags smoke/fire/burnt odor (`SMOKE_OR_FIRE`), swollen/venting pack (`BATTERY_SWELL_VENT`), shock/arcing (`ELECTRIC_SHOCK`), water ingress (`WATER_INGRESS`), pack temp `> 45.0°C`, and mains voltage `< 195.0V` or `> 255.0V`. Sets `safety_locked = 1` and blocks hands-on partner checks. |
| **Approved Check Catalog** | `src/domain/safety-gate.js` | Only non-invasive check IDs in `APPROVED_CHECKS` (`CHK_LED_STATUS`, `CHK_VISUAL_CABLE_DEBRIS`, `CHK_RESEAT_CONNECTOR_OFF`, `CHK_OTHER_BAYS_POWER`, `CHK_EXT_BREAKER_OBSERVE`, `CHK_TRY_KNOWN_GOOD_PACK`, `CHK_PACK_SERIAL_SCAN`, `CHK_ROUTER_LINK_LED`, `CHK_VENT_CLEARANCE`) are permitted. |
| **Invasive Output Denylist** | `src/domain/safety-gate.js` | Blocks agent prose instructing anyone to open enclosures, bypass MCB/RCCB/fuse/BMS, touch live wires, force breakers up, or puncture/force-charge swollen packs. |
| **Escalation Rules** | `src/domain/safety-gate.js` | Auto-escalates on any safety flag, confidence `< 0.55`, `>= 2` failed guided checks, or `>= 2` failed verifications. |
| **Verification Gate** | `src/domain/closure-gate.js` | Requires `health_ok`, `charge_cycle_ok`, `soh_ok`, voltage `>= 56.0V`, current `>= 8.0A`, temp `<= 45.0°C`, check age `<= 15 min`, and check timestamp newer than the latest `REPAIR_LOG`. |
| **Closure Gate** | `src/domain/closure-gate.js` | Requires ALL 7 predicates: `verification_present`, `verification_passed`, `verification_fresh`, `verification_newer_than_repair`, `no_safety_lock`, `state_ready_to_close` (`VERIFIED`), and `human_confirmation_approved` (`role !== 'agent'`, `decision === 'APPROVE'`, `attestation === true`). Returns `409 CLOSURE_GATE_BLOCKED` otherwise. |
| **Audit Trail Integrity** | `src/db/schema.sql` & `database.js` | SQLite `BEFORE UPDATE` and `BEFORE DELETE` triggers make `audit_events` strictly append-only. Every row links via SHA-256 `prev_hash` → `event_hash`, verified via `GET /api/audit/verify`. |

---

## Bounded Tools & Offline Fallback

All agent tool calls pass through `invokeTool()` with zero-dependency strict JSON schema validation (`additionalProperties: false`). Every call — valid or rejected (`validation_ok = 0`) — is logged in `tool_invocations`.

| Tool | Side Effect | Safety Constraint |
|---|---|---|
| `read_station_telemetry` | `READ` | Reads latest simulated snapshot & flags staleness (`> 10 min`). |
| `get_approved_checks` | `READ` | Returns only non-invasive checks from `APPROVED_CHECKS` for the fault category. |
| `record_check_result` | `WRITE_SIMULATED` | Rejects unknown check IDs and non-human actor roles. |
| `update_bay_availability` | `WRITE_SIMULATED` | Restores a bay only inside a verified and human-confirmed atomic closure; a caller-supplied boolean is not proof. |
| `find_driver_alternatives` | `READ` | Excludes origin station, counts `READY` batteries, surfaces telemetry freshness. |
| `prepare_technician_handoff` | `WRITE_SIMULATED` | **Always** creates `status: 'DRAFT'` — never auto-dispatches. |
| `run_health_verification_check` | `WRITE_SIMULATED` | Executes simulated verification (`AUTO`, `FORCE_PASS`, `FORCE_FAIL`, `FORCE_STALE`). |

### Offline-First Engine
- By default (`STATIONPULSE_LLM_PROVIDER=none`), every orchestration stream runs the **deterministic offline fallback** engine with zero network calls or API keys required.
- Optional external LLM providers can be explicitly configured with `STATIONPULSE_LLM_PROVIDER` and the corresponding key. The provider may rank existing validated diagnostic causes only; local rules retain all action authority. Live provider compatibility is not part of the offline demo verification.

---

## Quick Start & Commands

Requires **Node.js >= 22.0.0** (uses built-in `node:sqlite`, `node:test`, and `node:http` — zero external npm dependencies).

```bash
# 1. Start the server (auto-seeds on first run if DB is empty)
npm start

# 2. Start with auto-reload during development
npm run dev

# 3. Seed database (idempotent)
npm run seed

# 4. Start a fresh simulation generation (existing history is preserved)
STATIONPULSE_DB_PATH="./data/demo-$(date +%s).db" npm run seed

# 5. Run the standalone end-to-end CLI simulation (isolated temp DB)
npm run simulate
# Or pure JSON output:
node --disable-warning=ExperimentalWarning scripts/simulate.js --json

# 6. Run the full unit + integration + API E2E test suite
npm test
```

Server defaults to `http://127.0.0.1:3000`; `PORT`, `STATIONPULSE_DB_PATH`, and loopback-only `HOST` (`localhost`, `127.0.0.1`, or `::1`) are configurable. Roles are simulated, not real authentication. Do not expose this local prototype through a public proxy or tunnel.

Operations **New simulation** explicitly creates a fresh sibling database directory instead of deleting prior history. Its generated ID is shown in the UI. The running server uses the new generation; a restart with the original configuration opens the original database. To resume the new generation, explicitly set `STATIONPULSE_DB_PATH` to its `stationpulse.db` file. For the default `./data/stationpulse.db`, use `STATIONPULSE_DB_PATH="./data/<generation-id>/stationpulse.db" npm start`. A custom database creates the new directory alongside that database. Never delete a previous generation to reset it.

Optional browser verification with an already installed Chromium/Chrome binary: `CHROMIUM_BIN="/path/to/chromium" node scripts/verify-role-ui.mjs`. It uses isolated fixtures and prints its screenshot/results directory; no package installation, live provider, or equipment access. See [interface verification](docs/INTERFACE-VERIFICATION.md).

---

## Seeded Demo Scenarios

| Incident | Station / Bay | State | What It Demonstrates |
|---|---|---|---|
| **`INC-1001`** | `STN-NCR-01` (`B2`) — Sector 18 Noida Hub | `GUIDED_CHECKS` | **Safe Guided Resolution**: fresh safe telemetry (`231.2V`, `31.4°C`, `ERR_CONNECTOR_SEAT_04`), 4 approved non-invasive checks queued, ready for end-to-end resolution & human-confirmed closure. |
| **`INC-1002`** | `STN-NCR-02` (`B1`, `B2`) — Indirapuram Plaza | `ESCALATED` (`safety_locked = 1`) | **Hard Safety Escalation**: burnt odor + `49.2°C` pack temp + `184.5V` mains sag. Guided checks blocked; `DRAFT` `P1_SAFETY` handoff awaits human Ops assignment. Also carries 1 merged duplicate driver report. |
| **`INC-1003`** | `STN-NCR-03` (`B1`) — Vaishali Metro Annex | `IN_REPAIR` | **Closure Gate Blocking Failed & Stale Checks**: has a stale `PASS` check (45 min old, pre-repair), a repair log (18 min old), and a fresh `FAIL` check (`54.1V / 4.3A`, 4 min old). Attempting to close returns `409 CLOSURE_GATE_BLOCKED`. |

Backup healthy stations **`STN-NCR-04`** (Mayur Vihar Phase 1) and **`STN-NCR-05`** (Lajpat Nagar Market) include extra `READY` spare batteries for driver rerouting.

---

## 3-Minute Judge Demo Script

1. **Reset & Open Dashboard (0:00 – 0:25)**  
   Run `export STATIONPULSE_DB_PATH="./data/demo-$(date +%s).db"; npm run seed && npm start` and open `http://127.0.0.1:3000`. Point out the **Simulation Mode** banner, KPIs (3 active incidents, 1 critical escalated, unavailable bays, simulated swaps/hr impacted), and **Audit Chain: VALID**.

2. **Safety Escalation & No Auto-Dispatch — `INC-1002` (0:25 – 1:00)**  
   Switch to **Ops** view and open `INC-1002` (Indirapuram Plaza). Highlight:
   - External Safety Gate set `safety_locked = 1` due to `SMOKE_OR_FIRE`, `HIGH_TEMP_SPIKE` (`49.2°C`), and `LOW_MAINS_VOLTAGE` (`184.5V`).
   - Guided partner checks are blocked; the handoff status is `DRAFT` (never auto-dispatched).
   - Assign a technician as **Ops** to move `ESCALATED -> TECH_ASSIGNED`.

3. **Closure Gate Blocking Bad Evidence — `INC-1003` (1:00 – 1:40)**  
   Open `INC-1003` (Vaishali Metro Annex). Show the stale `PASS` check (45 min ago, before repair) ignored beside the fresh `FAIL` check (`54.1V / 4.3A`). Attempt **Close Incident** and show the HTTP `409 CLOSURE_GATE_BLOCKED` rejection keeping the bay unavailable.

4. **Guided Resolution & Human Confirmation — `INC-1001` (1:40 – 2:30)**  
   Switch to **Partner** view and open `INC-1001` (Sector 18 Noida Hub):
   - Submit partner info and run approved checks (`CHK_LED_STATUS`, `CHK_RESEAT_CONNECTOR_OFF` -> `PASS`).
   - Run verification (`FORCE_PASS`) so the state reaches `VERIFIED`.
   - Show closure fails without human confirmation (`409`).
   - Approve with `partner` attestation checkbox checked, then **Close Incident** — Bay `B2` restores to `AVAILABLE` and `sim_time_to_restore_min` is recorded.

5. **Driver Rerouting, Deduplication & Audit Proof (2:30 – 3:00)**  
   - Open **Driver** view to show fresh backup station recommendations (excluding down bays and flagging stale telemetry).
   - Trigger `STALE` telemetry on a station (`POST /api/simulate/telemetry`) or submit a duplicate report to show deduplication without creating duplicate tickets.
   - Run `GET /api/audit/verify` (or click Verify Audit Chain) to confirm the SHA-256 hash chain across all events is intact.

---

## Assumptions & Limitations

- **Audit-safe reset:** In-place reset is intentionally refused. Use a new `STATIONPULSE_DB_PATH` for a fresh simulated generation; the existing history is preserved. Browser reset UX and a richer local generation selector remain future integration work.

- **Single-process SQLite storage**: Intended for hackathon prototyping and local evaluation via Node 22 built-in `node:sqlite`.
- **Simulated telemetry & verification checks**: `AUTO`, `FORCE_PASS`, `FORCE_FAIL`, and `FORCE_STALE` simulate station charger readings and do not interface with CAN bus, OCPP, or hardware BMS units.
- **No external notifications / auth**: Role switching (`ops`, `partner`, `technician`, `driver`) is simulated in the demo workbench without SSO, RBAC tokens, or SMS/WhatsApp dispatch gateways.
- **Deterministic fallback default**: Works completely offline with no LLM API keys; enabling an external LLM still enforces all deterministic safety, schema, and closure gates outside the model.