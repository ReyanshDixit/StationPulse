# Organization rehearsal verification

Baseline: protected main `9b05c7e5d277e9ba42812cfacb68ea579f313a0d` (merged demo PR #4). Baseline reverified: 204/204 tests, 42 simulator audit events. This work extends the single-organization local synthetic rehearsal, not the final release gate or a public deployment.

## Implemented and independently checked

| Area | Observed evidence |
|---|---|
| Explicit deployment rehearsal | Private configuration, offline engine, loopback listener, owner-only storage/account file, blank provider keys; read-only preflight; configured lifecycle startup and restart. No real host or field system configured. |
| Authentication | Private scrypt salts and hashes; no default password; bounded KDF and login windows; server-side opaque sessions; expiry, logout, cap of 128 active sessions, generic credential denial and no password in browser storage. |
| Authorization | Real authenticated principal determines allowed workspace, role and audit actor. Expected-principal header guards stale browser requests; all organization POSTs require exact local Origin. Role spoofing, unassigned technician, driver raw incident access, and organization resets denied. Per-principal idempotency and authenticated synthetic telemetry requests recorded. |
| Durable storage provenance | Critic reproduced an unauthenticated reopen after a sidecar marker was moved. Fixed atomic organization seed provenance (16 events, versus 15 for demo), exact org resume validation, and read-only simulation denial for a lost-sidecar or copied database. Critic reproduced and verified the fix. Empty or missing marked database refuses reseeding. |
| Equipment assurance | Blank review index with 18 missing metadata fields; read-only checker intentionally exits 1, `BLOCKED_INDEPENDENT_REVIEW_REQUIRED`. Complete fabricated metadata remains blocked, not verified. Hardware is never enabled, and no certificate is generated. |

The [deployment runbook](organization-deployment.md), [configuration guide](configuration.md) and [independent equipment assurance workflow](equipment-readiness.md) explain setup, expected failures, rollback and owner acceptance. The software cannot authenticate a physical person or certify any physical equipment.

## Verification

- `npm test` on Node 24.21.0 / Intel Mac: 228/228 pass, zero failures/skips; 24 additional regression tests beyond the 204 baseline. Independent verifier repeated 228/228. The actual configured launch test exercised five fictional identities, denied forged roles, stale principal and unassigned technician, performed two synthetic closures under the original gates, verified the chain, and checked logout and attribution.
- `node --check` for every source/test JS and MJS, `git diff --check`, credential-pattern scan and local documentation link review passed. Domain safety/closure logic, state machine, v1 audit encoder, schema and frozen recovery contract unchanged. No dependency added.
- `npm --silent run simulate -- --json`: 42 hash-chain events, four valid semantic histories, exit 0. `node scripts/benchmark-capacity.mjs`: bounded 40,000 logical same-key admissions (17 retained pending), one execution; real 256 loopback requests (30 accepted including 29 replays, 226 throttled), one committed mutation. Not a production-load measurement.
- `CHROMIUM_BIN=... node scripts/verify-role-ui.mjs`: 16/16 existing role/viewport cells plus 2/2 guided activations and genuine local synthetic workflow. `CHROMIUM_BIN=... node scripts/verify-organization-ui.mjs`: 2/2 authenticated widths (320/1440), invalid credentials and logout, stale principal lock, role restriction, assigned technician, expiry, audit, no external requests or browser errors. Both independently repeated. The browser fixture is an injected in-memory synthetic database for interface testing; the actual configured disk startup and provenance checks run separately in the API/CLI tests.
- `node scripts/check-equipment-readiness.mjs`: expected exit 1, 18 empty fields, `certificate_verified: false`, `hardware_enabled: false`, `production_ready: false` (not a failing software test). Invalid indices fail closed with exit 2; no exit code certifies actual equipment.
- Independent verifier PASS, frozen 109-file source/evidence fingerprint before and after `a49e69a93f7dbfa9a8e7cafc4f6e85f54757ac1a94c116f3b48caed8bb916b15`; this verification report and documentation refinements are added afterwards. No real credentials, private user data, external provider traffic, or equipment used. Hosted Node 22/24 exact-head checks required before merge.

The presentation previews below use verified Chromium captures of the UI merged in `fb0c8c7`, composited into generated device-photo plates. The login uses blank credential inputs and Operations uses a synthetic authenticated browser fixture. The verification results above remain historical; neither preview proves native-device or production deployment compatibility. See [unframed captures](DEVICE-PREVIEWS.md).

![Authenticated Operations on a hand-held laptop mockup](assets/photo-organization-ops.webp)

<p align="center"><img width="420" alt="Organization rehearsal login on a hand-held phone mockup" src="assets/photo-organization-login.webp"></p>

## Production promotion: blocked

Independent field assessment, current scoped genuine equipment conformity evidence, separate operational approval, actual organization IdP/SSO/MFA, resource/tenant isolation, network/TLS deployment, secret lifecycle, durable multi-host coordination, representative production load, failover and tested backups remain open. Local cookie sessions on HTTP are for a trusted workstation only; cookies are host-scoped, not port-scoped. A controller or owner with filesystem access is outside the local authentication trust boundary. Never expose this listener publicly or connect real equipment. The original synthetic demonstration remains available separately. No phase beyond this rehearsal has been started.
