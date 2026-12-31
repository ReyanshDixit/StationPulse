# Audited gate: Track 3 must-solutions, closed gaps, unverified claims

Measured at `ee95b99` (main after the evidence claim-map merge), Node
v24.22.1 linux/x64, provider `none`, offline: syntax check pass, 319/319
tests, recovery and battery simulations `ok: true`, capacity benchmark
exit 0, secret-pattern scan clean, audit chain and semantic history valid
in simulation. Hosted CI (Node 22/24 + GitGuardian) passed on every merged
pull request below. The submitted `v0.1.0` tag was not modified. Nothing
was published, deployed, or submitted.

## Track 3 must-solutions mapped to code and proving tests

| Must-solution | Code | Proving tests |
|---|---|---|
| Fault report intake, deduplication, scoped diagnosis | `src/services/incident-service.js`, `src/agent/streams/triage-stream.js`, `src/agent/orchestrator.js` | deduplication, hazard-duplicate scope union/lock, simultaneous-report convergence |
| Likely cause, confidence, missing info; bounded streams and tools | `src/agent/streams/*`, `src/agent/tools.js`, `src/shared/schemas.js` | five streams offline, seven tool envelopes, strict schema rejection with bounded logs |
| Safe guided checks and hazard safety lock | `src/shared/catalog.js`, `src/domain/safety-gate.js` | catalog-only checks, exact scoped fresh telemetry, hazard thresholds/boundaries |
| Technician handoff draft only, human assignment; driver alternatives | `src/agent/streams/escalation-stream.js`, `src/services/driver-eligibility.js` | DRAFT never auto-dispatches, Ops-only assignment, fresh eligible alternatives excluding origin |
| Fresh verification, exact human approval, seven-predicate closure | `src/domain/closure-gate.js`, `src/agent/streams/verification-stream.js` | closure matrix, stale/failed invalidation, exact-check attestation, rollback on restore failure |
| Append-only audit with semantic replay | `src/db/database.js` | forged-row detection, update/delete triggers, illegal-history readiness denial |

## Gaps closed

1. Forced verification modes gated behind explicit offline demo mode
   (PR #15), including DB triggers, rejection audit events, request IDs.
2. Approval-gated deployment adapter preserving loopback defaults (PR #16).
3. Adapter failure events, request-ID threading, metrics aggregation
   (PR #17).
4. Historical evidence refreshed or marked historical; audited claim map
   (PR #19).
5. Unproven claims consolidated and explicitly marked unverified (PR #19).
6. Residuals: telemetry-preset policy, verification provenance in the
   closure gate, forced-rejection idempotency (PR #18).

## Explicitly unverified

- Live hosted-model inference (mock-provider HTTP harness in
  `test/code-side-hardening.test.js` proves valid/malformed/oversized/
  timeout fallback; live hosted remains unverified until a provider key
  is supplied. Live Ollama verified, `docs/local-advisory-evidence.json`).
- Full WCAG conformance and native phone hardware (axe-core scan zero
  violations across role views, `docs/accessibility-evidence.json`;
  manual screen-reader audit still required. Browser contrast/viewport
  measured: 16/16 cells, 1,940 probes, min 4.6:1).
- Physical equipment certification (adapter contract + HIL simulator
  proven in `test/equipment-hil.test.js`; real source denied), phone
  hardware, full WCAG audit.
- Production capacity/SLA (local load observation in
  `docs/load-evidence.json` only), distributed deployment, disaster
  recovery.
- **Public deployment: BLOCKED, awaiting approval inputs** — a real
  public host, a named approver, and a chosen platform have not been
  supplied. No deploy, account creation, or cost has been incurred.
  Loopback-only defaults and the human approval contract
  (`docs/deployment-approval-contract.md`) remain in place.
- Vendor IdP interop and identity lifecycle (OIDC code+PKCE and
  tenant registry + per-tenant DB separation verified in tests; OIDC
  verified against a local mock IdP in
  `test/oidc-tenancy.test.js`; MFA performed by the IdP, enforced via
  amr), real custody anchoring (mock anchor hook in
  `test/code-side-hardening.test.js`), equipment certification
  (out of software scope: accredited lab + physical units required).
- Database-file writer in unkeyed mode; keyed mode (required deployed)
  HMACs verification/audit rows and anchors the audit head externally,
  so forged history fails closed without the key file.
