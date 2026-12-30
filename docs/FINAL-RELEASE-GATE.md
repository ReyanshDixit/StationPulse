# Final prototype verification

Scope: HackSmart 2.0 Track 3 local synthetic StationPulse prototype and the optional single-organization rehearsal. Baseline is the merged `7c5f7a6ad3a969ec722920a7340a6158003ba104` (PR #5). The protected branch rescan found no open PRs; PR #5's Node 22, Node 24 and security checks passed, and both main CI jobs succeeded. Reproduced baseline: 228/228 tests, 42 simulated audit events and four valid histories. No source or certificate claim applies to physical equipment, production traffic, or a deployed organization.

## Plan and bounded execution

Four independent workstreams: security/privacy/API, integrity/closure/audit, browser/session/accessibility, configuration/operations/CI. Two independent verification and critical review tracks run after candidate freeze. Cap four concurrent implementation workers, six workers total, two fix cycles per workstream, no paid compute or external provider. Fail closed if a frozen safety threshold or audit invariant would need changing, a required check cannot pass, or further work requires a real equipment or deployment approval. No publication or competition submission.

## Concrete defects and fixes

| Reproduction at baseline | Targeted correction | Permanent evidence |
|---|---|---|
| Later adverse scoped telemetry blocked a verified incident, but a following healthy snapshot revived the old approval. | Stream later scoped evidence and ordered synthetic audit events; an invalidated exact proof cannot be revived by a later healthy sample. Ambiguous absent verification audit anchor falls back to conservative timestamp order. A new qualifying proof and explicit approval are required. Skip full-history scan for already ineligible proof. | `test/verification-invalidation.test.js` (4 regressions). |
| Same-origin static route served a private synthetic file via a hardlink placed under public assets. | Reject multi-link files at descriptor and current-path stat; retain existing symlink/traversal checks. | `test/http-perimeter.test.js`. |
| Credential-shaped object key and nonempty credential field were stored in synthetic incident evidence/audit. | Normalize and inspect nested keys and values; exact sensitive field names and credential patterns reject before write, no credential markers in logs or error bodies. | `test/security-final.test.js`. |
| Organization Partner forced a separate incident despite duplicate detection; Ops override lacked a reason requirement in the API. | Require authenticated Ops and a meaningful reason for forced duplicates, retain justified override reason in new hash-chained audit payload; ordinary duplicate and demo workflow preserved. | `test/security-final.test.js`. |
| Existing authenticated tab silently switched to a different account after a background session refresh; login could confirm a different cookie identity. | Lock and clear view on unexpected identity change; verify requested username and login response against observed session before opening a role. | `test/organization-ui.test.js`, `scripts/verify-organization-ui.mjs`. |
| A readable-by-others config file containing a nonblank fixture provider key was accepted. | Selected key-bearing config must be owner-only (POSIX 0400/0600) even when the effective environment overrides its contents. Template still blank/readable; no key value printed. | `test/configured.test.js`. |
| Hosted Node 20 action runtime deprecation forced old pinned actions onto Node 24. | Exact Node24-capable pinned checkout v5.1.0 and setup-node v5.0.0, no auto package caching; same matrix/check names/exact head and read-only token. | `.github/workflows/ci.yml`; official [runner notice](https://github.blog/changelog/2026-09-23-node-20-is-no-longer-available-in-github-actions/), [checkout release](https://github.com/actions/checkout/releases/tag/v5.1.0), [setup-node release](https://github.com/actions/setup-node/releases/tag/v5.0.0). Hosted exact-head CI required. |

No numeric safety or closure threshold, state edge, shared tool contract, SQL schema, or existing v1 audit encoder/historic hash was changed. Domain evidence changes only strengthen invalidation, and new justified override events bind additional metadata into their own v1 hashes. All data synthetic.

## Original acceptance contract

The authoritative frozen definitions remain in [Recovery Contract](RECOVERY-CONTRACT.md) and its [machine-readable copy](recovery-contract.json). Review the exact test files below with the final run, not only prior milestone claims.

| Gate | Evidence / oracle |
|---|---|
| A01 | `test/state-machine.test.js`, `test/domain-hardening.test.js`: legal edges, terminal state, rollback. |
| A02 | `test/integrity-rescan.test.js`, `test/transaction-boundary.test.js`, `test/domain-hardening.test.js`: append-only and illegal-history rejection, original hash; external authenticity not asserted. |
| A03 | `test/gates-and-safety.test.js`, `test/domain-hardening.test.js`, `test/stream-boundary.test.js`: hazard/approved scope, locks, invalid measurements and draft. |
| A04 | `test/tool-boundary.test.js`, `test/domain-hardening.test.js`: malformed, scope, role, locked and terminal checks. |
| A05 | `test/gates-and-safety.test.js`, `test/domain-hardening.test.js`: strict verification values and timestamps. |
| A06 | `test/verification-invalidation.test.js`, `test/domain-hardening.test.js`: scoped ordering, later adverse samples, fresh exact proof. |
| A07 | `test/domain-hardening.test.js`, `test/demo-scenarios-e2e.test.js`: completion after lock, correct actor/scope and passing proof. |
| A08 | `test/domain-hardening.test.js`, `test/demo-scenarios-e2e.test.js`, `test/verification-invalidation.test.js`: seven predicates, exact confirmation and invalidated proof. |
| A09 | `test/transaction-boundary.test.js`, `test/domain-hardening.test.js`: restore only transactionally after gates; overlapping incident and rollback. |
| A10 | `test/tool-boundary.test.js`, `test/agent-and-tools.test.js`: seven bounded strict contracts. |
| A11 | `test/tool-boundary.test.js`, `test/transaction-boundary.test.js`, `test/security-final.test.js`: sanitized logs, failures, rollback and credential denial; complete storage loss cannot guarantee logging. |
| A12 | `test/provider-boundary.test.js`, `test/stream-boundary.test.js`: five offline streams, adversarial mock provider, no real provider call. |
| A13 | `test/demo-scenarios-e2e.test.js`, `test/organization-workflow.test.js`: draft-only, explicit role assignment, no real dispatch. |
| A14 | `test/api-e2e.test.js`, `test/capacity-boundary.test.js`, `test/security-final.test.js`: duplicate, concurrent/local replay and authorized override. |
| A15 | `test/http-perimeter.test.js`, `test/route-contract.test.js`, `test/security-final.test.js`: bounds, errors, local origin and sanitized requests. |
| A16 | `test/seed-lifecycle.test.js`, `test/generation-retention.test.js`, `test/organization-startup.test.js`, `test/http-perimeter.test.js`: readiness, retained generation and provenance. |
| A17 | `test/driver-eligibility.test.js`, `test/auth-organization.test.js`, `test/view-policy.test.js`: scoped fresh alternatives and limited driver projection. |
| A18 | `scripts/verify-role-ui.mjs`, `scripts/verify-organization-ui.mjs`: role/viewport and authenticated flows on local Chromium; no claim of native phone or full WCAG. |
| A19 | `scripts/simulate.js`, `test/demo-scenarios-e2e.test.js`, `test/seed-lifecycle.test.js`: isolated seeded scenarios, legal replay, duplicate and failure cases. |
| A20 | `scripts/verify-release.mjs`, independent verifier/critic, hosted CI and final main rescan. |

## Reproduce the local gate

From a clean committed checkout with Node 22.16.0 or later and an existing local Chromium executable:

```bash
CHROMIUM_BIN="/path/to/chromium" npm run verify:release
```

The runner executes only fixed commands, with bounded time/output, offline provider configuration and no selected application database path. It reports structured per-check status and returns nonzero if a required local gate fails or a browser check is unverified. It does not install a browser, access real equipment or contact a model provider. The intentionally blocked equipment-readiness assertion is a *passing negative software test*, never a passed certificate. No configured standalone linter/typechecker or package dependencies exist; syntax, behavioral tests and source/secret pattern review do not amount to full SAST/runtime/OS vulnerability certification.

## Release boundary

Local release gate and production promotion are separate. Real deployment, authenticated physical identity/SSO/MFA, tenant/resource isolation, distributed storage/admission, deployed traffic and recovery, independent physical safety assessment and genuine qualified operational approval are still unverified. The [equipment assurance checker](equipment-readiness.md) is designed to return blocked; no approval or hardware interface can be created from a manifest. Do not publicly expose the local listener or connect real equipment. Use the [deployment rehearsal guide](organization-deployment.md) and [demo runbook](demo-runbook.md). Roll back a code regression using a protected PR and a verified retained snapshot; preserve the database, marker, private account configuration and audit provenance, never rewrite history.
