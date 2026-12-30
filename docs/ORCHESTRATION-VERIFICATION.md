# Bounded orchestration verification

Baseline: `b0d7ecf0df34eae8e0052a52afd04a4c72b633d6` (owner-merged recovery contract and domain hardening). Local simulated prototype only. No real equipment, paid provider calls, deployment or competition submission.

## Boundaries implemented

- All seven tools validate the frozen request and success/failure envelopes. Invalid names, references, outer envelopes, nested shapes, inherited properties and unsafe data are denied. Log arbitrary strings structurally redacted; per-field UTF-8 log cap 16 KiB, error cap 1,024 characters. Detectable credential-like input rejected before simulated mutations; no claim of exhaustive secret or PII detection.
- Exactly one attempted invocation is recorded on an available database, including denied inputs and failed handlers. A failed output/log check rolls back simulated writes; nested rollback converts successful attempts to failure records, including an automatic SQLite full rollback when storage remains available. A broken or missing log sink prevents successful mutation and emits a bounded diagnostic rather than claiming a durable record. A write requires a valid audit chain and trusted semantic history at transaction entry.
- DRAFT-only handoffs reuse an effective draft, clamp critical scoped hazards to P1, never replace active assigned work, and never auto-dispatch. Simulated Ops must explicitly assign a technician. Manual checks and new drafts use the same bounded tool path; stale exact-scope telemetry and conflicting aggregate hazards cannot authorize AUTO verification.
- All five streams validate deterministic outputs. Optional provider configuration only allows triage to rank existing local cause indexes; it receives static categorical fields and cannot set confidence, safety flags, actions, tool arguments, authorization or free-text instructions. Strict permutation and identical final schema/safety checks; invalid provider or fallback output never authorizes action. Request limit 4 KiB, response 32 KiB, proposal 1 KiB, stream output 16 KiB, 256 output tokens and 2 concurrent provider requests; native fetch abort and bounded timeout. No real provider contacted.
- Triage captures incident/evidence/scope and rechecks after asynchronous work. Direct synchronous streams are transactional and fail closed; guided actions require fresh exact simulated evidence. Verification executor remains the simulated tool as required by the frozen schema, and human request metadata is separately recorded as a same-state audit event.

## Acceptance and evidence

| Criterion | Independent result | Evidence |
|---|---|---|
| A04/A06/A09 | PASS | `test/domain-hardening.test.js`, `test/tool-boundary.test.js`, `test/transaction-boundary.test.js`; exact scope, synthetic telemetry, stale/aggregate hazard, trusted closure and role denial |
| A10 | PASS | Seven tool input/success/failure schemas exercised; independent 28/28 equality comparisons with frozen and live schema definitions; malformed outer/nested inputs, Unicode byte cap, output rollback |
| A11 | PASS (available local storage) | Invocation count, failure output, bounded redaction, sink failure, nested savepoint and automatic full rollback cases; fail-closed diagnostic when storage unavailable |
| A12 | PASS (offline and mock provider) | `test/provider-boundary.test.js` 9 cases; `test/stream-boundary.test.js` 13 cases; scoped stale async and injection rejection, deterministic fallback, all five streams; numeric-only proposal and no authority |
| A13 | PASS | DRAFT replay, hazard-derived priority, assigned-protection and explicit simulated Ops assignment; no outbound dispatch |

Frozen source candidate changed-path SHA-256: `b8f8e5d88cfd319eded31ff4a042dc431d291ed702e83371c473a3292e27b3e4`. Separate verifier whole-tree fingerprint remained `388a68fd5d9b8516d3ccc6c7274a2dc61c02da33bbea5d58648b98bd66d79282` before/after its checks (different scope). Docs added after source freeze.

- `STATIONPULSE_LLM_PROVIDER=none OPENAI_API_KEY= GEMINI_API_KEY= npm test`: 92/92 passed, zero skipped or failed, five consecutive final-source runs (460 test executions). Separate verifier also ran 92/92. Baseline 49; additions: 15 bounded-tool tests, 9 provider tests, 13 stream tests, 6 transaction/service tests. Existing two fixtures made audit/scope-correct without loosening assertions.
- `STATIONPULSE_LLM_PROVIDER=none OPENAI_API_KEY= GEMINI_API_KEY= npm run simulate`: exit 0, 40 hash-linked events, 4 valid semantic incident histories; additional events capture simulated human request provenance. All scenarios pass.
- `find src public/js scripts test -name '*.js' -print0 | xargs -0 -n1 node --check`, `git diff --check`: exit 0. Syntax checking is not a full lint/typecheck suite. No dependency additions.
- `git diff --quiet b0d7ecf -- src/config.js src/domain src/shared/schemas.js docs/recovery-contract.json src/db/schema.sql`: exit 0. Frozen thresholds, gate logic, schema fields, v1 hash encoding unchanged.
- Independent verifier initially reproduced direct non-simulated check acceptance and conflicting station-wide hazard AUTO pass; both corrected and independently rechecked. Five targeted independent regression rounds PASS, including corrupt audit wrapped in transaction, exact-once nested rollback log and full SQLite rollback log.
- Independent critic initially reproduced four failures: raw credential-like handoff reason retained, critical hazard underprioritized P3, malformed outer envelope unlogged, and locked-direct escalation claiming safe. All four corrected and independently rechecked, along with explicit human verification request provenance. Critic final PASS. Distinct review workers did not modify code; machine verification is not human sign-off.

## Remaining scope

Live hosted provider compatibility, unavailable/fatally corrupted database storage, and actual equipment are unverified/out of scope. Cancellation relies on native fetch honoring abort; non-cooperative transports are not guaranteed stoppable. Data remains synthetic, roles are simulated, and there is no deployment or real authentication claim. HTTP resource limits, API idempotency, readiness, role UI/accessibility, safe reset UX, final scenario/docs and release gate remain future work. No change to branch protection or competition submission. Stop at this milestone.
