# StationPulse repository audit

## Assumptions and baseline

Track 3 scope is the requested local EV fault-recovery simulation and existing `README.md` / `docs/CONTRACT.md`; no independently supplied competition rubric. Initial repository `main` clean at `52ae33597b77c998223196ada50ccde3b6625e2b`, 13,028 lines, zero declared npm dependencies, Node 24.21.0 / npm 11.19.0. Existing implementation already contains the state machine, SQLite, external gates, five streams, seven tools, REST and role UI, seeds, tests and simulation. Extend these modules, do not replace the product. No private data, hardware or external LLM accessed. `STATIONPULSE_LLM_PROVIDER=none OPENAI_API_KEY= GEMINI_API_KEY=` for baseline commands. All probes used disposable in-memory SQLite only.

| Baseline check | Result |
|---|---|
| `npm test` | Exit 0: 29/29 pass, 0 fail, 0 skipped, 7 suites (~485 ms). |
| `npm run simulate` | Exit 0: safe guided closure, safety DRAFT/assignment, failed/stale verification refusal then simulated recovery, dedup; 35 events, valid audit chain. |
| `find src public/js scripts test -name '*.js' -print0 \| xargs -0 -n1 node --check` | Exit 0; syntax only, not type checking/lint. |
| `git status --short` before docs | Clean. |
| Browser visual/accessibility, external providers, real devices, independent reviewer | Unverified; no need to run real hardware or paid provider. |

## Gap matrix (reproduced vs source review)

| ID / severity | Evidence and baseline result | Fix phase / acceptance |
|---|---|---|
| G01 Critical | `tools.js:191-245`: simulated locked bay B1 restored to AVAILABLE when caller asserts boolean; tool ok=true, incident remains locked. | Domain/tools A07/A09 |
| G02 Critical | `tools.js:431-595`: fresh simulated PASS accepted for another station on the locked incident; no station/bay scope binding. `closure-gate.js` filters only incident and time. | Domain A05/A06/A08 |
| G03 Critical | `tools.js:126-189`: approved check result accepted for safety-locked incident despite service gate. | Domain/tools A03/A04 |
| G04 High | `tools.js:654-707`: invalid incident FK leads to failed call with zero log records; logger catches and discards. No output schema enforcement. | Tools A10/A11 |
| G05 High | `schema.sql` triggers block UPDATE/DELETE but replacement insert succeeded in disposable DB, chain then invalid. `database.js:14-29` join-delimited v1 hash; no external checkpoint. | Domain A02; versioned hash migration owner review |
| G06 High | `schemas.js:74-94` inherited object properties accepted as extra fields, `safety-gate.js` catalog inherited property accepted. Strict own-property validation absent. | Domain/tools A04/A10 |
| G07 High | `closure-gate.js:19-55` coercion allowed null temperature to pass standalone record test. Reject absent/non-finite values. | Domain A05 |
| G08 High | Direct in-memory `UPDATE incidents SET state='CLOSED'` on locked seed accepted, chain still valid. FSM app-layer checks exist but DB does not enforce terminal or gated closure. README overstates DB trigger layer. | Domain A01/A09 |
| G09 High | `server/app.js:23-27` wildcard CORS; 35 sequential local health reads all 200, `GET /api/ready` 404; source lacks rate limiter and structured request logs. | API A15/A16 |
| G10 Medium | 1 MiB+1 request caused ECONNRESET, not 413 JSON; `routes.js:65-68` destroys socket. | API A15 |
| G11 Critical (source review) | `incident-service.js:1518-1618` marks CLOSED before bay restore and tolerates tool failure; not transactional. `updateBayAvailabilityHandler` mutates before validating all bay ids and no overlapping active incident check. | Domain A09 |
| G12 High (source review) | `closure-gate.js` confirmation date evaluated but not bound to `verification_check_id`; invalid latest repair timestamps not consistently rejected; `tools.js` AUTO uses nominal simulated values with missing/stale telemetry; newer inserted stale check may sort behind old valid check. | Domain A05-A08 |
| G13 High (source review) | Agent fallback safety result returned even if false; fallback schema not checked, only triage has explicit output schema; no bounded output schema for tools. Async triage state writes may race; no idempotency keys. | Tools/API A10-A14 |
| G14 High (source review) | `routes.js:98-125,271` resets in place by dropping audit triggers and deleting rows; `/api/health` always status ok even invalid audit; no per-request role identity beyond caller data. | Domain/API A02/A16 |
| G15 Medium (source review) | UI renderers present and escaping helpers used, but `public/index.html` remote Plus Jakarta Sans/IBM Plex Mono fonts, not requested business font/offline. Source CSS breakpoints exist; actual visual/mobile/focus/contrast and XSS checks unverified. | UI A17/A18 |
| G16 Medium (coverage) | Only four test files: happy path, basic duplicate/stale/closure, normal schema and audit tamper. Missing adversarial cases above, explicit output contracts, actual browser E2E, explicit lint/typecheck and independent reviewer. | QA/release A19/A20 |
| G17 High (critic/source review) | `src/db/seed.js:273` seeds a `REPORTED -> GUIDED_CHECKS` audit jump that violates the frozen state edge list; SHA-256 verifies bytes, not semantic transition history. Future seeds must include intermediate `TRIAGING`, keep chronology and distinguish audit integrity from transition legality. | Domain/QA A01/A02/A19 |
| G18 Critical (independent critic, reproduced) | `src/services/incident-service.js:611-669` duplicate hazardous report on existing B2 plus new B1 returned duplicate=true, state GUIDED_CHECKS, lock=0, affected scope remained B2. Must run hazard gate and merge scope before return. | Domain/API A03/A06/A14 |

G01–G10 and G18 were reproduced in isolated simulation; G11–G17 are source-review risks or coverage observations, not claims of tested exploitation. No original test was deleted or weakened. Existing contract file is unchanged. All acceptance IDs and proposed target behavior in `RECOVERY-CONTRACT.md` and `recovery-contract.json` must be implemented/tested in their owner phase, not claimed now.

## Follow-on work plan

| Phase | Independent inputs and deliverables | Exit criteria |
|---|---|---|
| Domain core | Baseline shared schemas/FSM, gate modules and DB; transaction/audit migration design, closed terminal, scope binding, lock proof, confirmation ordering. Separate audit and gate paths; review merge after both. | A01-A09; no safety weakening; owner approves any hash-history migration. |
| Orchestration and tools | Output schema/parser and logging, capability-scoped seven tools, fallback/provider behavior, five stream tests. | A10-A13; all attempts logged and no bypass/red-team regression. |
| API and UI | API admission/readiness/idempotency and role workflows; UI responsive offline role views. | A14-A18; both tracks checked separately and integrated, no actual remote equipment access. |
| Simulation and docs | Preserve seed IDs/scenarios, reproducible isolated run/reset, strict regression tests, README and demo. | A19, complete scenario evidence. |
| Release | Full test/syntax/lint/typecheck where configured, security/source audit, browser e2e, audit chain and final rescan. | A20; independent verifier + critic, no publishing/submitting. |

Budget per cycle: max six agents, four concurrent workers, one verifier and one critic; wall clock 15 minutes for audit, token budget 40k, max two audit iterations, two attempts per failed probe with backoff, no paid compute. No agent interface available during this audit; streams were executed sequentially, separate verification and critical-read passes by the same operator, not independent sign-off. Contract consistency pass: all baseline SHA-256 snapshots match, transitions and seven input schemas exactly match current code, seven synthetic success shapes and seven failure shapes validate against the target output envelopes; 20 unique acceptance IDs. Critic caught the seeded invalid transition (G17), documented as a required fix. Independent review attempt 1: verifier and critic rejected contract completeness, not implementation. Verifier independently reproduced G01–G08, verified 14/14 tool envelopes, hashes, syntax; API test listen and temporary DB blocked by its read-only sandbox. Critic found exact hash field exclusion, semantic replay, completed repair/lock, dangerous duplicate, confirmation ID, denial-audit and threshold ambiguities. Corrections incorporated including G18 and error/log bounds; implementation remains untouched pending re-review. No phase beyond the audit is started. Never claim production readiness from simulated results.

## Review checkpoint

Cloud Codex independent verifier/critic re-review both stopped at account usage limit; neither produced a second verdict. Separate local Qwen review of the revised machine-readable contract returned PASS for specified clauses; critic of selected prose returned FAIL for ambiguity and missing explicit truth-table/replay examples. Added concrete boundary, replay, lock/repair/verification and stale-confirmation examples above; no claim of independent sign-off yet. Baseline recheck 29/29 and 35-event simulation, 7/7 source/input schemas, 14/14 error length boundary assertions passed. No runtime changes.
