<h1 align="center">StationPulse</h1>

<p align="center"><strong>EV battery allocation, custody and station fault recovery</strong></p>
<p align="center">HackSmart 2.0 · Three challenge workflows · Local, simulation-only prototype</p>

<p align="center">
  <a href="https://nodejs.org/"><img alt="Node.js 22.16+" src="https://img.shields.io/badge/Node.js-22.16%2B-339933?logo=nodedotjs&amp;logoColor=white"></a>
  <a href="https://www.sqlite.org/"><img alt="SQLite" src="https://img.shields.io/badge/SQLite-Embedded-003B57?logo=sqlite&amp;logoColor=white"></a>
  <a href="https://developer.mozilla.org/en-US/docs/Web/JavaScript"><img alt="JavaScript ES modules" src="https://img.shields.io/badge/JavaScript-ES%20modules-F7DF1E?logo=javascript&amp;logoColor=black"></a>
  <a href="https://developer.mozilla.org/en-US/docs/Web/HTML"><img alt="HTML5" src="https://img.shields.io/badge/HTML5-Web%20UI-E34F26?logo=html5&amp;logoColor=white"></a>
  <a href="https://developer.mozilla.org/en-US/docs/Web/CSS"><img alt="CSS" src="https://img.shields.io/badge/CSS-Responsive-1572B6?logo=css&amp;logoColor=white"></a>
  <a href="https://github.com/ReyanshDixit/StationPulse/actions/workflows/ci.yml"><img alt="GitHub Actions CI" src="https://github.com/ReyanshDixit/StationPulse/actions/workflows/ci.yml/badge.svg"></a>
</p>

> **Simulation only.** Stations, batteries, telemetry, inspections, and assigned identities are synthetic. StationPulse never connects to, commands, resets, or energizes real equipment. Technician handoffs are drafts until a simulated human operator assigns them. Role selection in the guided demo is not authentication. A separate authenticated single-organization rehearsal uses local accounts and synthetic records only. Neither mode is equipment-certified or approved for production. Do not deploy this prototype to the public internet.

<h2 align="center">Quick Start</h2>

Requires Node.js 22.16+ and Git. Run this single command in a terminal:

```bash
git clone https://github.com/ReyanshDixit/StationPulse.git && cd StationPulse && npm run demo
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000) in your browser and select **Demo mode**. No API keys or dependency installation required.

<h2 align="center">Deployment Status</h2>

This repository is a locally runnable hackathon demo prototype. It is not verified for public production exposure. Production deployment is gated behind the human approval contract in `docs/deployment-approval-contract.md` and requires a real public host, a named approver, a chosen platform, organization-mode accounts, demo and FORCE modes off, provider set to none, and a provenance key on a separate secret mount. Public deployment is currently blocked awaiting those approval inputs; loopback-only defaults remain unchanged.

<h2 align="center">The Problem</h2>

When an EV swap station loses service, drivers can arrive to find no charged pack, partners may not know which checks are permitted, and technicians receive incomplete evidence. Restoring a bay too early can create further risk. Allocation and custody add another challenge: an unsuitable battery can interrupt a trip, while an unexplained handover can become a dispute without reliable records.

<h2 align="center">The Solution</h2>

**StationPulse is an offline-first, evidence-led recovery prototype.** It connects three separate HackSmart 2.0 challenges through one simulated inventory, local API and append-only audit trail.

| Challenge | Solution |
|---|---|
| **Track 3 · Station Back in Service (primary)** | Turn a fault report into a scoped diagnosis, permitted checks or human escalation, then restore bay availability only after fresh verification and explicit confirmation. |
| **Track 1 · Right Battery, Right Driver** | Match an eligible simulated pack to the trip and load, explain the selection, or return a clear no-match outcome. |
| **Track 2 · Who Has the Battery?** | Record custody handovers, detect discrepancies, collect evidence and allow the named respondent to reply before Operations resolves the case. |

<h2 align="center">How It Works</h2>

1. **Report and scope:** Operations or Partner reports a fault; the service validates it, deduplicates overlapping reports and identifies affected bays.
2. **Check or escalate:** Five bounded recovery streams evaluate simulated evidence. Deterministic safety gates decide which checks are permitted, lock hazardous cases and prepare a draft technician handoff when needed.
3. **Repair and verify:** An assigned technician records evidence. Fresh verification must relate to the current repair. An authorized human reviewer confirms the exact eligible check; Operations closes only when all predicates pass.
4. **Restore and record:** The authorized state change and bay restoration commit together. Independent semantic replay validates the SHA-256 audit trail. Drivers see eligible alternatives; allocation or custody changes update available stock without overriding recovery gates.

Optional local Ollama selects and reads a scoped evidence tool, then prioritizes existing causes and approved checks. Hosted models may rank prevalidated causes. **No model can authorize a safety-sensitive state change.** See [local model advisory](docs/local-model-advisory.md). All three workflows are local simulations; see the [challenge walkthroughs](docs/THREE-TRACKS.md).

<h2 align="center">Interface Preview</h2>

These hand-held iPhone-style and two-hand MacBook-style photographic mockups show fresh Chromium captures of the local synthetic web interface after UI merge `fb0c8c7`. The screens are genuine browser captures composited into original generated device-photo plates, not standalone native apps, physical-device tests, production footage or real equipment data. The [preview index](docs/DEVICE-PREVIEWS.md) links each underlying raw capture.

### Recovery and Operations

<p align="center"><img width="92%" alt="Station Partner recovery workspace displayed on a hand-held laptop mockup" src="docs/assets/photo-partner.webp"></p>

<p align="center"><img width="92%" alt="Authenticated Operations workspace displayed on a hand-held laptop mockup" src="docs/assets/photo-organization-ops.webp"></p>

### Allocation and Custody

<p align="center"><img width="92%" alt="Trip-fit battery allocation displayed on a hand-held laptop mockup" src="docs/assets/photo-battery-allocation.webp"></p>

<p align="center"><img width="420" alt="Battery custody workflow displayed on a hand-held phone mockup" src="docs/assets/photo-battery-custody.webp"></p>

### Guided Demo and Local Sign-in

<p align="center"><img width="92%" alt="Fresh guided demo displayed on a hand-held laptop mockup" src="docs/assets/photo-guided-demo-desktop.webp"></p>

<p align="center">
  <img width="420" alt="Guided demo displayed on a hand-held phone mockup" src="docs/assets/photo-guided-demo-mobile.webp">
  <img width="420" alt="Organization rehearsal sign-in displayed on a hand-held phone mockup" src="docs/assets/photo-organization-login.webp">
</p>

<h2 align="center">Key Features</h2>

| Feature | Implementation |
|---|---|
| Incident intake and deduplication | Validated synthetic fault reports; overlapping incidents within the duplicate window share a recovery scope. A newly reported hazard invalidates unsafe guidance rather than creating conflicting recovery work. |
| Evidence-led diagnosis | Five offline-first orchestration streams separate triage, diagnostics, driver impact, escalation, and verification. Optional local Ollama selects a bounded evidence tool and prioritizes existing causes and approved checks; hosted models may rank prevalidated causes. Neither can actuate a station. |
| Safety and repair control | Deterministic gates evaluate reported hazards, exact-scope simulated telemetry, freshness, current state, and approved check results. Critical cases remain locked and produce a human-reviewable draft handoff. |
| Proof before closure | Verification must be fresh and associated with the current repair. Human confirmation references the exact latest eligible check; a verified result alone cannot close an incident. The domain mutation and restored bays commit together. |
| Auditable recovery | Append-only audit events link through SHA-256. Independent semantic replay checks legal transitions and stored state. Corrupt or inconsistent history blocks mutations rather than being silently repaired. |
| Driver alternatives | Recommends only fresh, eligible simulated stations and available bays, excludes the original station, and labels unavailable or stale evidence. Estimates are not reservations or real-world directions. |
| Local resilience | Strict JSON validation, request IDs, bounded admission and write replay, explicit overload responses, a separate readiness endpoint, and isolation of new simulation generations. |
| Trip-fit allocation | Deterministic illustrative range and stock eligibility, explained outcome, atomic issuance and no-match handling. |
| Custody and disputes | Hash-chained handovers, mismatch/missing/damage cases, evidence, named respondent and explicit Ops closure without automatic blame or ready-stock restoration. |
| Guided demo | Explicit Operations confirmation starts a separate retained generation only when the effective engine is offline. An interactive guide links to role-specific actions and expected gate outcomes without automatically approving or closing incidents. |
| Explicit local configuration | Blank-key configuration template, redacted preflight, supported provider validation and offline demo startup; no credentials are required for the demonstration. |
| Authenticated organization rehearsal | Explicit private configuration, locally provisioned role accounts, server-side session and authorization checks, separate protected simulation storage and no demo reset in the authenticated environment. |
| Equipment assurance boundary | Blank private evidence index and read-only readiness checker that cannot issue a certificate, authorize equipment, or remove the independent assessor and operational approval requirements. |
| Offline role workspaces | Responsive HTML, CSS, and JavaScript with packaged DM Sans and Source Code Pro fonts. No external browser scripts, API keys, or npm dependencies required. |

<h2 align="center">Role Workspaces</h2>

| Workspace | Responsibilities |
|---|---|
| Operations | View unavailable capacity, allocate eligible packs, review custody disputes, assign draft handoffs, monitor verification and close eligible cases. |
| Station Partner | Allocate eligible packs, record custody handovers and submit permitted non-invasive check outcomes. No guided actions are offered on a safety-locked case. |
| Technician | Work on assigned simulated cases, record repair evidence, and initiate verification in the permitted state. |
| Driver | Inspect nearby eligible alternatives and telemetry freshness, review their own custody cases and respond when named; cannot modify incidents or reserve packs. |

<h2 align="center">Architecture</h2>

```mermaid
flowchart TD
    UI["Offline role workspaces"] --> API["Loopback HTTP · validation · admission"]
    API --> ACCESS["Demo role controls or organization authentication · authorization"]
    ACCESS --> MUT["Bounded mutation replay · request IDs"]
    MUT --> SVC["Incident and station services"]
    MUT --> BAT["Battery allocation and custody services"]
    BAT --> DB
    SVC --> FSM["Deterministic state machine"]
    SVC --> SAFE["Safety, verification and closure gates"]
    SVC --> ORCH["Five recovery streams"]
    ORCH --> LOCAL["Offline deterministic fallback"]
    ORCH --> RANK["Optional cause ranker"]
    ORCH --> TOOLS["Seven schema-bound tools"]
    TOOLS --> SAFE
    SAFE --> DB[("SQLite · atomic state and evidence · chained audit")]
    SVC --> DB
```

| Layer | Source |
|---|---|
| Local HTTP & generation management | [`src/server/`](src/server/) |
| Incident and station services | [`src/services/`](src/services/) |
| Orchestration, five streams, bounded tools | [`src/agent/`](src/agent/) |
| State, safety, verification, closure | [`src/shared/state-machine.js`](src/shared/state-machine.js), [`src/domain/`](src/domain/) |
| SQLite transactions and audit | [`src/db/database.js`](src/db/database.js), [`src/db/schema.sql`](src/db/schema.sql) |
| Accessible UI | [`public/`](public/) |

<h2 align="center">Recovery State Machine</h2>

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

Every transition is checked by [`assertTransition()`](src/shared/state-machine.js). Illegal transitions and attempts to reopen `CLOSED` are rejected. State transitions do not imply successful restoration: closure additionally requires all seven predicates in [`closure-gate.js`](src/domain/closure-gate.js), including the current passing verification, freshness, repair ordering, released safety lock, verified state, and exact-check human approval. Database constraints protect the permitted state changes and append-only audit.

**All configured thresholds are simulated test parameters, not guidance for real electrical equipment.** Review the frozen [recovery contract](docs/RECOVERY-CONTRACT.md) for exact predicates and limits. The hash chain plus replay detects corruption in the local database; it is not a substitute for external tamper-resistant storage, authenticated operators, or trusted external anchoring.

<h2 align="center">Seven Bounded Tools</h2>

| Tool | Purpose | Control |
|---|---|---|
| `read_station_telemetry` | Read simulated station and bay evidence | Freshness and simulation scope checks |
| `get_approved_checks` | List permitted catalog entries | State, category, and safety context |
| `record_check_result` | Record a synthetic outcome | Human role and approved scope |
| `update_bay_availability` | Record availability changes | Restoration only inside authorized closure |
| `find_driver_alternatives` | Surface eligible alternatives | Exact-scope freshness, availability, and stock eligibility |
| `prepare_technician_handoff` | Produce escalation dossier | Draft only; scoped hazard controls priority |
| `run_health_verification_check` | Create a simulated verification record | Exact scope, fresh evidence and supported demo modes |

All tools use [`invokeTool()`](src/agent/tools.js) to validate request and response schemas, restrict authority, and produce bounded redacted invocation logs. A write that cannot safely commit its required log fails closed; total storage failure cannot guarantee a durable log. Offline deterministic operation is the default. Optional local Ollama and hosted providers require explicit configuration. Ollama performs a bounded read-only evidence selection and validated prioritization loop; hosted providers only rank existing causes. Model advice never grants write authority.

<h2 align="center">Get Started</h2>

**Requirements:** Node.js **22.16.0+** (a current Node 22 or 24 release recommended). The project relies on the built-in `node:sqlite`, `node:http`, and `node:test` APIs. Node 22.16.0 provides the [SQLite transaction and database location APIs](https://nodejs.org/docs/latest-v22.x/api/sqlite.html) used by safe generation management. No npm dependencies or installation command is required.

```bash
git clone https://github.com/ReyanshDixit/StationPulse.git
cd StationPulse
npm run demo
```

Open the printed loopback URL (default `http://127.0.0.1:3000`). The demo command creates a fresh retained simulation generation and starts the offline server; it does not overwrite a configured database. Select **Demo mode** from any workspace. The guided walkthrough links directly to the relevant roles and incidents. Operations can explicitly select **Start fresh demo** to create a new generation, or follow the guide in the existing offline simulation. For explicit seed/start control and recovery scenarios, use the [local simulation runbook](docs/demo-runbook.md). `PORT` and `STATIONPULSE_DB_PATH` are configurable; `HOST` must remain loopback-only (`localhost`, `127.0.0.1`, or `::1`). Never expose it through a public proxy or tunnel.

| Command | Action |
|---|---|
| `npm run demo` | Create a fresh retained synthetic generation and start the offline local server. |
| `npm run config:check -- --config-file .env.example` | Validate the blank-key example without opening a database or contacting a provider. |
| `npm run config:check` | Validate a local configuration file and report non-secret effective settings. |
| `npm run start:configured` | Start from the explicitly loaded local configuration. |
| `npm run organization:account -- --file <private-file> --username <alias> --role <role>` | Provision a local rehearsal role; password supplied via private stdin. |
| `npm run organization:start -- --config-file <private-file>` | Start a separate authenticated single-organization rehearsal. |
| `node scripts/check-equipment-readiness.mjs` | Inspect the blank assurance index; expected exit 1, independent review blocked. |
| `npm run demo:configured` | Use local configuration but force an offline, isolated demonstration. |
| `npm start` | Start the local server using the configured generation. |
| `npm run dev` | Start with Node's watch mode. |
| `npm run seed` | Seed an absent path or empty initialized StationPulse generation; skip a valid populated generation, reject unrelated or invalid files before writing. |
| `npm run reset` | Create a separately seeded sibling generation, retain prior files and print the new database path. |
| `npm run simulate` | Run isolated deterministic recovery scenarios. |
| `npm run simulate:batteries -- --json` | Run isolated battery allocation, no-match and custody dispute workflows over the local API. |
| `node --disable-warning=ExperimentalWarning scripts/simulate.js --json` | Export a machine-readable simulated outcome; no application database touched. |
| `npm test` | Run offline unit, integration and local API checks. |
| `CHROMIUM_BIN="/path/to/chromium" npm run verify:release` | Verify a clean committed local prototype: tests, syntax, audit, capacity, configuration, credentials, documentation and both browser suites. |
| `CHROMIUM_BIN="/path/to/chromium" node scripts/verify-role-ui.mjs` | Optional real browser verification using an existing Chromium executable. |

**Offline guard:** A configured external engine disables the guided demo and server-side activation returns `409 DEMO_REQUIRES_OFFLINE` without rotating. For a separate offline demo, use `PORT=3001 npm run demo` (choose a free local port).

**New simulation:** Operations can create an isolated sibling database directory after explicit confirmation. The previous database and its audit history remain intact. Owned generations share a family retention limit of 16; restarting or switching generations does not reset the count. The limit is not a globally atomic cross-process quota. Restarting with the original configuration reopens the original database; to resume the generated one, set `STATIONPULSE_DB_PATH` to its `stationpulse.db` file. CLI `npm run reset` reports the new absolute `db_path`, keeps prior files untouched, and does not claim the old audit was verified. For manual isolation:

```bash
STATIONPULSE_DB_PATH="./data/demo-$(date +%s).db" npm start
```

<h2 align="center">Local Configuration</h2>

The shipped [configuration template](.env.example) contains intentionally blank provider keys. To customize settings locally, copy it without overwriting your existing configuration and run preflight:

```bash
test -e .env || test -L .env || (umask 077; cp -n .env.example .env)
test -f .env && test ! -L .env && chmod 600 .env
npm run config:check
npm run start:configured
```

These commands use an allowlisted, explicitly loaded local file. Inherited process environment values take precedence. Leave both keys blank for the deterministic demonstration; the ordinary scripts do not load this file automatically. The configuration check does not contact a provider or prove database or production readiness. The [configuration guide](docs/configuration.md) details every setting, credential handling, isolation, and prerequisites for organizational adoption.

<h2 align="center">Organizational Staging Rehearsal</h2>

Use the [organizational deployment runbook](docs/organization-deployment.md) to provision a private synthetic database, create fictional role accounts with locally chosen passwords, verify configuration, and start the authenticated rehearsal. The default configuration remains the no-key demo; the rehearsal is explicitly selected and keeps provider keys blank and the provider off. It requires a separate private account file and dedicated database directory. The browser role is determined by server-authenticated identity, not a caller-selected role or actor name. Business writes also bind a nonsecret expected-principal header to the authenticated session and require the same loopback origin. Staff read shared synthetic records within this single organization; technicians may mutate only assigned incidents, and Driver sees a limited station and alternative view.

This is not a multi-tenant service or a network deployment. Organizational acceptance still requires actual SSO/MFA, resource and tenant isolation, network/TLS, privacy and security review, representative workload testing, verified backups/rollback and operational ownership. Do not expose the local loopback service directly, through a public proxy or tunnel.

<h2 align="center">Equipment Safety &amp; Approval</h2>

The [independent assurance workflow](docs/equipment-readiness.md) defines the evidence and competent human review needed for a future equipment integration. It includes a blank [equipment readiness index](docs/equipment-readiness.example.json). The read-only [checker](scripts/check-equipment-readiness.mjs) intentionally returns nonzero, including for a fully populated index: reference metadata cannot prove authenticity of a safety certificate, assessor independence, coverage, validity or operational approval. No hardware or runtime gate depends on this index.

```bash
node scripts/check-equipment-readiness.mjs
# Expected: BLOCKED_INDEPENDENT_REVIEW_REQUIRED (exit 1)
```

Actual safety certification and separate operational authorization remain blocked. No equipment integration, approval or public deployment has been performed.

<h2 align="center">Demo Scenarios</h2>

| Incident | Simulated initial state | Demonstration |
|---|---|---|
| `INC-1001`, station 01, bay B2 | `GUIDED_CHECKS` | Record permitted synthetic outcomes; present fresh eligible telemetry, run verification, review the exact passing check, explicitly confirm, then let Ops close and restore the simulated bay. |
| `INC-1002`, station 02, bays B1/B2 | `ESCALATED`, safety-locked | No partner guided checks; a priority draft handoff awaits simulated Ops assignment. |
| `INC-1003`, station 03, bay B1 | `IN_REPAIR` | A stale pass and a failed current verification do not authorize closure. The UI and API retain the blocked state. |

Follow the [local demo runbook](docs/demo-runbook.md) for the role-by-role walkthrough, duplicate scenario and audit verification. The [simulation script](scripts/simulate.js) runs these paths and validates the audit chain without modifying an existing database. The [interface verification](docs/INTERFACE-VERIFICATION.md) records the actual role-based browser checks. Use the Driver workspace to inspect eligible backup stations and stale warnings, and the audit view to review the verification trail.

<h2 align="center">Capacity &amp; Overload Handling</h2>

StationPulse is designed to reject excess work safely instead of pretending that one local SQLite process can serve 40,000 concurrent users. Its admission limits are intentional. Duplicate operation keys share bounded in-flight work or replay a retained result; different payloads using an existing key conflict. A saturated caller receives an explicit throttling or capacity response, not an unbounded queue. Separate readiness and bounded HTTP concurrency prevent excessive writes from consuming all available request slots.

A burst of 40,000 users pressing the same button is a **capacity scenario**, not a measured production SLA. The local measurements distinguish a held-operation model from a real HTTP worker pool:

| Measured workload | Result |
|---|---|
| 40,000 logical attempts sharing one key | One execution, up to 16 joined waiters, 39,983 explicit busy rejections; retained pending calls fell from 40,000 to 17. |
| 40,000 logical attempts with different keys | 16 admitted held operations; 39,984 busy rejections. |
| 40,000 same-minute virtual write admissions | 30 admitted; 39,970 throttled. |
| 256 actual local HTTP requests, 24 worker cap | 30 HTTP 201 (29 replays), 226 HTTP 429, exactly one committed mutation and one audit event; audit valid. |

Reproduce the isolated local workload with `node scripts/benchmark-capacity.mjs`. See the [measured capacity evidence](docs/capacity-evidence.json) for method, baseline versus candidate and timing. These are bounded local tests, not 40,000 network-connected users or proof of a distributed deployment. Different clients can have distinct authorized operations even if they submit identical content; globally discarding those actions would be incorrect. The [scale design](docs/scale-design.md) describes the work needed before a distributed deployment is safe.

The rescan also bounded incident detail history by record count and bytes without deleting evidence, prevented concurrent duplicate reports from leaving affected bays available, and blocked overlapping safety locks across incidents. Critical initial reports can escalate synchronously (`orchestration: null`) before advisory generation. Cross-category overlapping active incidents remain blocked from independent restoration and require operator review; no automated merge or closure bypass exists. Operations renders 25 queue rows per page; Technician fetches at most eight details with three concurrent reads. The server still materializes the full incident summary list for exact dashboard counts; distributed storage, server-side pagination, authenticated tenants and durable idempotency remain future work. See the [hardening rescan](docs/HARDENING-RESCAN.md).


<h2 align="center">Audited Claim Map</h2>

| Claim | Status | Evidence |
|---|---|---|
| Offline test suite | Proven at current HEAD | 319/319 tests (`npm test`, provider `none`); older counts in dated docs are historical runs |
| Forced verification fixtures cannot mint PASS outside demo | Proven at current HEAD | `test/verification-demo-gate.test.js`, `test/verification-residuals.test.js` |
| Deployment adapter | Proven locally, not deployed | Approval contract + `test/deployment-adapter.test.js`; no public deployment performed |
| Adapter failure events, request IDs, metrics | Proven at current HEAD | `test/observability.test.js`, `GET /api/metrics` |
| Capacity admission model | Re-measured at `0c53440` | `docs/capacity-evidence.json` candidate block (linux/x64, Node v24.22.1); logical model, not an SLA |
| Browser contrast/viewport | Proven at `a07647a` | Chromium headless shell: 16/16 cells, 1,940 probes, min 4.6:1, zero issues/overflow/exceptions/external (`docs/interface-visual-verification.json`). Not full WCAG/native-device |
| Live Ollama inference | Proven at `a07647a` | Ollama 0.40.26, `qwen3:0.6b`, engine `llm-ollama-advisory`, 2 calls, cited E1, closure denied, audit valid (`docs/local-advisory-evidence.json`). Hosted inference unverified |
| Physical equipment, production capacity, SSO/tenant isolation, custody anchoring | Unverified / out of scope | Simulation-only prototype; see Boundaries below |

<h2 align="center">API &amp; Verification</h2>

| Endpoint | Purpose |
|---|---|
| `GET /api/auth/session` | Local rehearsal authentication session status or demo mode status |
| `POST /api/auth/login` and `POST /api/auth/logout` | Organization-only session start/end; same-origin writes |
| `GET /api/health` | Local liveness (authenticated in organization mode) |
| `GET /api/ready` | Usable simulation and valid audit readiness (unauthenticated minimal status in deployed mode) |
| `GET /api/metrics` | Tool latency, adapter fallbacks, gate rejections, verification freshness, handoff conversion (seed excluded) |
| `GET /api/incidents` | Incident list, with supported filters |
| `GET /api/incidents/:id` | Scoped incident and evidence bundle |
| `POST /api/incidents` | Create or deduplicate a synthetic fault report |
| `GET /api/stations/:id/alternatives` | Eligible simulated driver alternatives |
| `GET /api/audit/verify` | Hash and semantic history verification |
| `POST /api/demo/reset` | Explicit retained simulation generation; `offline_demo: true` enforces offline-only guided activation |

See the [REST contract](docs/CONTRACT.md) for other state transitions, payloads, and response envelopes. Safety authorization is evaluated on the server for every mutation. Local tests run with deterministic fallback; hosted CI is defined in [`.github/workflows/ci.yml`](.github/workflows/ci.yml), checking Node 22 and 24, syntax, offline tests, isolated simulation, the bounded local capacity workload, diff and basic credential patterns. Its badge reflects actual hosted workflow status; a local pass is not a hosted pass.

| Evidence | Description |
|---|---|
| [Repository audit](docs/REPOSITORY-AUDIT.md) | Baseline gaps and frozen acceptance areas |
| [Domain verification](docs/DOMAIN-VERIFICATION.md) | State, safety, closure and audit tests |
| [Orchestration verification](docs/ORCHESTRATION-VERIFICATION.md) | Tool validation, failure logging and bounded provider behavior |
| [Interface verification](docs/INTERFACE-VERIFICATION.md) | Local REST, UI, role, reset and browser results |
| [Organization deployment](docs/organization-deployment.md) | Private accounts, isolated local staging, role acceptance, backup/rollback and release prerequisites |
| [Organization verification](docs/ORGANIZATION-VERIFICATION.md) | Measured authentication, storage provenance, browser and equipment-readiness results |
| [Final release gate](docs/FINAL-RELEASE-GATE.md) | Complete original contract acceptance map, final hardening and local versus production ship decision |
| [Three challenge workflows](docs/THREE-TRACKS.md) | Track 1–3 comparison, trip-fit model, custody lifecycle, integration and demonstrations |
| [Equipment assurance](docs/equipment-readiness.md) | Independent evidence and operational approval workflow, explicit readiness blockers |
| [Configuration guide](docs/configuration.md) | Local settings, blank keys, validation, isolation and organizational adoption boundary |
| [Demo runbook](docs/demo-runbook.md) | Isolated setup, recovery walkthrough, reset, verification and troubleshooting |
| [Measured viewport results](docs/interface-visual-verification.json) | Synthetic role × viewport browser measurements |
| [Device previews](docs/DEVICE-PREVIEWS.md) | Latest UI mockups and unframed browser captures |

<h2 align="center">Boundaries</h2>

- Single-process, local SQLite; no distributed write coordination, replicated queue, durable cross-process idempotency, or production load guarantee.
- Demo role selection is only a simulation control. Organization rehearsal has locally authenticated roles and a single shared synthetic organization, not an IdP-backed identity service, production tenant isolation, external dispatch, reservation guarantee, real battery protocol, or equipment connection.
- In-place reset is refused. Each new simulation uses a separate retained database; no silent history deletion.
- Actual phone hardware, live hosted model compatibility, complete storage failure, and deployed disaster recovery remain unverified. This is a local prototype, not a public production service.

Technology badges above describe the README stack only; the application loads its assets locally when offline.
