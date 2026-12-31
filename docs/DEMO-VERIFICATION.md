# Reproducible simulation verification

Baseline: GitHub main `008fd02504254faa62f6f61ba3c521c5d21f6c69` from merged hardening PR #3. Its exact tree matched the verified PR commit and post-merge hosted CI passed. This milestone remains a local fictional simulation. No equipment access, external provider calls, paid compute, public deployment or competition submission.

## Implemented

- Seed the existing three named synthetic scenarios in one atomic transaction with complete expected schema/seed-anchor validation. Five stations, twenty bays, twenty-four battery fixtures, three incidents and fifteen independently replayable audit events. With an identical reference time, new seed rows and seed event IDs/hashes are deterministic. Default non-seed event IDs and v1 hash encoding are unchanged; previously stored audit events are never rewritten. Valid populated CLI seed skips read-only and does not refresh evidence or timestamps.
- CLI seed and local server startup perform read-only ownership/schema/seed validation before a configured existing file is opened for writing. Unrelated, partial, empty-unowned, symbolic-link and hardlink paths are refused; direct seed rejects unrelated tables/views; initialized empty app schema or absent path may be seeded. Atomic rollback covers late audit insertion failure and closes a failed initialization handle. Unknown/repeated CLI options fail before touching the configured file.
- `npm run reset` explicitly creates a private sibling generation and verifies its new chain; prior file is not opened or deleted by CLI reset, even when invalid. New path and generation ID are printed, prior verification status is reported as not assessed. Existing HTTP reset still preserves old history and refuses unsafe requests.
- `npm run demo` creates a fresh retained generation and starts the existing loopback server with inherited provider configuration disabled. It prints the launch database path and URL, refuses non-loopback bind before file creation, and supports graceful Ctrl+C. `npm run seed`, `npm start`, `npm run reset`, `npm run simulate`, and pure JSON invocation documented in [demo runbook](demo-runbook.md).
- Simulator uses an isolated temporary database and actual local HTTP, forces deterministic offline mode, validates its arguments and cleans up only its owned temporary directory. Both successful closure paths assert all seven closure predicates, and failures explicitly assert the relevant rejected predicates. Initial critical report produces a safety-locked P1 draft, rejects unauthorized assignment and guided checks, and persists human Ops assignment without restoring the bay. Separate REST E2E tests also prove qualified lock release and atomic restoration after exact reviewed verification; no real equipment action.

## Evidence for A19

| Test oracle | Verified result |
|---|---|
| Deterministic seed and replay | 13 app tables identical across two fixed-reference seeds, 15 independent v1 hash recomputations and legal state-transition replay; seeded states GUIDED_CHECKS, ESCALATED, IN_REPAIR. |
| Seed/reset lifecycle | Actual CLI seed, read-only populated skip, reset into a fresh validated sibling; previous closed database SHA-256 and audit head unchanged. Existing generation made by baseline 008fd02 still valid and skipped with original random IDs/hashes. Late seed failure rolls back all fixture/audit rows, fresh retry succeeds. |
| Ownership guard | Actual unrelated/partial/empty SQLite and symlink/hardlink paths rejected before writable schema initialization; independently verified original file hash and sentinel value preserved. Direct helper rejects foreign tables/views. |
| Guided resolution | Real loopback simulated AUTO verification, premature close and unauthorized confirmation denied, exact explicit human attestation, all seven predicates true and atomic simulated closure. |
| Safety escalation | P1 DRAFT, guided checks and agent assignment denied, explicit Ops assignment; scenario remains locked. Separate actual HTTP E2E proves assigned technician-only completed evidence, incomplete scope denied, fresh full-scope proof and exact human approval necessary for restoration. |
| Failed/stale verification | Current failure and stale pass both block closure; qualified new repair, fresh AUTO proof and current exact human confirmation required before closure. All seven predicates verified. |
| Duplicate and audit | Duplicate report links to same incident and retains evidence; no extra incident. Actual simulator final 42 hash events / 4 valid legal incident histories. Independent state replay matches persisted final states. |

[Actual pure JSON simulation output](demo-simulation-evidence.json). The default demo seeds three initial incidents; an additional synthetic safety incident is created by the simulation to test intake and assignment. Final persisted states: INC-1001 CLOSED, INC-1002 ESCALATED, INC-1003 CLOSED, INC-1004 TECH_ASSIGNED. Simulated elapsed times are observations, not real restoration SLA.

## Original local milestone verification (e169d2e)

- Full offline `npm test`: **183/183** passed, zero skips or failures; three repeated final candidate runs (549 executions). 23 additions: 11 seed lifecycle, 2 demo launcher, 3 simulation CLI and 7 actual HTTP scenario tests.
- Independent verifier and critic both PASS. Separate verifier independently recomputed exact v1 hashes, seed replay, fixed-time determinism, last-event rollback, prior-generation compatibility and preserved bytes; actual seed/reset/demo loopback and provider-disabled behavior, pure JSON and all 183 tests. Whole frozen source/README/runbook fingerprint before/after identical `b843444e4db536b5f2e0ef8a58477d210c6bb5a7b097926161f98da3be0f01da`. Independent critic reproduced existing unrelated SQLite schema mutation before preflight, then confirmed it and direct helper/alias cases corrected; 183/183 independent full test run and simulation pass.
- `node --disable-warning=ExperimentalWarning scripts/simulate.js --json`: exit 0; one parseable JSON report; 42 audit events and 4 histories, actual final states and gate predicates above. Fake inherited provider settings verified offline in dedicated child tests. CLI cleanup applies only to its own temporary generation.
- `node scripts/benchmark-capacity.mjs`: exit 0; previous capacity policy retained (same-key pending 17, actual 256 requests: 30×201/226×429 and exactly one mutation). No new external-user capacity claim.
- Prior UI regression re-run with revised seed fixtures: actual isolated Chromium 16/16 role×viewport cells, 1,924 sampled visible text probes, min contrast 5.58:1, real browser simulated closure and locked-role denial pass. Later ownership preflight is startup-only and verified by CLI tests. Not a native-device or comprehensive WCAG audit.
- `node --check` all JS/MJS and `git diff --check` exit 0; `git diff --quiet 008fd02 -- src/config.js src/domain src/shared/schemas.js docs/recovery-contract.json src/db/schema.sql` exit 0. v1 `computeAuditHash` source independently compared byte-for-byte to baseline. No dependencies added or frozen gate thresholds changed.

## Remaining boundaries

This is reproducible local software, not a deployed station control system. The preflight is not a security boundary against an arbitrary hostile local filesystem owner racing file replacement; concurrent independent process retention checks and complete storage-loss durability are not guaranteed. CLI reset preserves old data but does not claim the old chain was opened or assessed. For a structurally older incompatible database, keep it and use a new generation; no migration or history rewrite is attempted. Real authentication, actual devices, live provider, distributed storage and load testing against real external traffic remain unverified. The original local milestone had not yet been pushed at the time of its verification; the extended candidate is reviewed separately below. Do not proceed to the final release gate without separate authorization.

## Guided demo and configuration extension

The rescan started from the verified local milestone `e169d2e`. The prior complete suite was reproduced (183/183 tests, 42 audit events); its result remains a baseline rather than a claim about the extended code.

- **Demo mode:** The visible control opens a guided walkthrough from every role. Only an offline, audit-valid simulation with an explicit Operations confirmation may create a fresh generation. The current simulation is switched for this local process; its previous files and verified history are retained. Navigation links never submit check outcomes, approve handoffs or close incidents on the user's behalf.
- **Configuration:** `.env.example` leaves both provider keys blank. The explicit configured commands accept a bounded allowlisted local file and environment overrides. Preflight returns a non-secret engine/status summary without database writes or network calls. The guided activation request uses the same effective-provider decision as `/api/health`; a configured external engine cannot enter the offline workflow. Standard reset remains compatible.
- **Fresh audit:** Resuming a generated database previously nested future resets beneath it, bypassing the intended family cap. The shared canonical family resolver and regression tests preserve the earlier history and count legacy nested generations toward 16. Help or invalid demo arguments no longer create files. Configuration and database location checks, non-clobber setup instructions, and static asset confinement prevent accidental secret/database delivery through the local web server. Supported asset types are still public, so never put secrets in `public/`.
- **Browser evidence:** actual Chromium on the local Mac: 16/16 existing role × viewport cells and guided activation at 320 and 1440 px; all 14 navigation controls, explicit confirmation, original database checksum preserved, Escape restores focus, safety-locked partner has no check form, blocked closure remains blocked, configured provider disables guide actions, zero browser exceptions/external requests. Existing happy-path and locked-role end-to-end checks also passed.

The following presentation previews use verified Chromium captures of the UI merged in `fb0c8c7`, composited into generated device-photo plates. The verification results above remain historical. See [unframed browser captures](DEVICE-PREVIEWS.md); this does not establish native-device compatibility.

![Fresh verified demo on a hand-held laptop mockup](assets/photo-guided-demo-desktop.webp)

<p align="center"><img width="420" alt="Guided demo on a hand-held phone mockup" src="assets/photo-guided-demo-mobile.webp"></p>

See [configuration and secret handling](configuration.md) and the [guided demo runbook](demo-runbook.md) for the exact local commands, role walkthrough, failure checks, and prerequisites before organizational deployment. No real provider key, external service call or physical station integration was used. Passing the synthetic demo does not prove production readiness. No final release gate or deployment has been started.

### Extended candidate verification

| Verification | Result |
|---|---|
| `npm test` (Node 24.21.0, Intel Mac, offline) | 204/204 pass, no failures or skips; 21 additional regressions beyond `e169d2e`. Independent verifier and critic both repeated the complete suite: 204/204 each. |
| `node --check` for every source/test JS and MJS, `git diff --check` | Exit 0. |
| `npm run config:check -- --config-file .env.example` | Exit 0; deterministic fallback, no credential required, no provider network or database test, `production_ready: false`. |
| `npm --silent run simulate -- --json` | Exit 0, 42 audit events and 4 valid semantic histories; all expected closure and rejection paths retained. |
| `node scripts/benchmark-capacity.mjs` | Exit 0; 40,000 modeled same-key attempts bounded at 17 retained pending, one execution; actual 256 loopback HTTP requests: 30×201 (29 replay), 226×429, one committed audit mutation. Not a production load claim. |
| `CHROMIUM_BIN=... node scripts/verify-role-ui.mjs` | Exit 0; 16/16 role cells, 2/2 guided activation widths, zero external browser requests/overflow/errors, 5.58:1 minimum sampled normal-text contrast. Independent browser run also passed. |
| Frozen domain, state machine, audit encoding, SQL, shared schemas and recovery contract | Exact diff empty relative to the original local milestone. Configuration input validation changed; numeric defaults remain unchanged. |
| Documentation and credential scan | All 55 local Markdown targets resolved; no credential-pattern matches. `.env`, `.env.local`, `.env.production` ignored; blank example intentionally tracked. |

Independent verifier and critic: **PASS**. Frozen 94-file source and evidence fingerprint before and after independent verification: `e30217b761f9fef4a2caee42408cec7132d01aecdc79a39dd353102826097224` (this final evidence paragraph is an append-only documentation update after the review). The critic independently reproduced and checked config-path isolation for `.env`, `.txt`, and `.json` files, symlink aliases and static denials. The final PR must also pass its exact-head hosted CI. No live provider, native phone, distributed deployment or physical station test performed.
