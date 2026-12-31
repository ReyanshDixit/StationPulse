# Configuration and safe evaluation

StationPulse currently operates on synthetic EV swap station records in a local process. Configuration changes select the loopback server, local storage, and optional advisory provider. They do not enable physical equipment, actual dispatch, real personnel identity verification, or production deployment. The optional organization rehearsal uses locally authenticated fictional role identities, separate private storage and an explicitly offline engine.

## Get started without credentials

Requirements: Node.js 22.16.0 or later and a local terminal.

```bash
npm run config:check -- --config-file .env.example
npm run demo
```

The first command validates the shipped configuration without opening a database, contacting a provider, or starting a listener. The second command creates an isolated, deterministic simulation generation with the provider forced off. Open the loopback URL printed in the terminal, then select **Demo mode**. In Operations, explicitly select **Start fresh demo** to reset to the seeded scenarios; to avoid creating an extra generation immediately after the demo command, follow the walkthrough in the current simulation instead. See the [demo runbook](demo-runbook.md) for the actual clicks, expected states and negative tests.

## Persistent local configuration

From the repository root, create the optional configuration file only if it does not already exist:

```bash
test -e .env || test -L .env || (umask 077; cp -n .env.example .env)
test -f .env && test ! -L .env && chmod 600 .env
npm run config:check
npm run start:configured
```

These shell commands are for POSIX-compatible terminals. Do not follow or replace a symbolic link at the configuration path. If the permission command fails or the file is not a regular non-symlink file, stop and choose a separate private configuration file with the explicit option below. On other systems, copy `.env.example` to `.env` without overwriting an existing file and restrict its permissions to your local user. The template contains intentionally blank credentials. Leave them blank for demo testing; write a provider key locally only when you intentionally choose to test that provider and are authorized to use it.

The explicit configured commands load the root `.env` file before importing application configuration. Regular `npm start`, `npm run demo`, `npm run seed`, `npm run reset`, and `npm run simulate` do not load `.env` automatically; they use process environment variables and built-in defaults. A separate file can be selected without replacing `.env`:

```bash
npm run config:check -- --config-file /path/to/local.env
npm run start:configured -- --config-file /path/to/local.env
```

Inherited process environment variables take precedence over entries in the selected file, including an inherited empty credential. Do not assume the file value won. A selected file containing either nonblank provider key must be owned by the current local user with POSIX mode `0600` or `0400`, even if an inherited environment variable overrides that value or the demo would clear it. This check fails closed on a platform where owner-only POSIX permissions cannot be verified; use blank keys for the offline workflow. Non-POSIX credential-file permission enforcement has not been verified. The blank `.env.example` template remains readable without special file permissions. This file check is not a check of how a key inherited directly through the process environment was stored. The file supports one allowlisted `NAME=value` entry per line, blank lines, comments and quoted values. Duplicate or unsupported names, invalid UTF-8, malformed values, symlink or hardlink configuration files, and files larger than 64 KiB are rejected. The explicit configuration loader and simulation database configuration reject paths in the public asset directory, including aliases that resolve there through existing filesystem ancestors. It is parsed as data rather than executed as shell code. Use the application’s `--config-file` option; do not use Node’s `--env-file` option for this workflow, because it loads arbitrary environment entries outside the application’s allowlist. Never source a configuration file from an untrusted party.

| Variable | Shipped default | Purpose and validation |
|---|---|---|
| `STATIONPULSE_MODE` | `simulation` | Choose the no-key guided demo or explicitly select `organization` for the authenticated rehearsal. |
| `STATIONPULSE_DEMO_MODE` | `false` | Explicit offline demo flag. Only `true` enables the synthetic `FORCE_PASS`/`FORCE_FAIL`/`FORCE_STALE` verification fixtures, and only in simulation mode with provider `none`. Organization mode rejects `true` at startup. `npm run demo` sets it and guided-demo activation requires it; a plain simulation server leaves it off and cannot be switched into demo mode by a caller, so forced modes return HTTP 403 `VERIFICATION_MODE_REQUIRES_DEMO` and write a `VERIFICATION_MODE_REJECTED` audit event. |
| `STATIONPULSE_DEPLOYED_MODE` | `false` | Opt-in deployment adapter. Requires organization mode, demo off, recorded approval (`STATIONPULSE_DEPLOYMENT_APPROVED_BY`/`_AT`), and `STATIONPULSE_PUBLIC_HOST`. See [deployment approval contract](deployment-approval-contract.md). Default off keeps the loopback-only perimeter. |
| `STATIONPULSE_PROVENANCE_KEY_FILE` | unset | Keyed HMAC provenance: 0600 file with 32 random bytes hex, outside public and separate from the database directory. Required in deployed mode. Provision with `node scripts/provision-provenance-key.mjs <file>`. Unsigned legacy rows fail closed in keyed mode. |
| `STATIONPULSE_ANCHOR_URL` / `_SECRET` | unset | Optional external custody anchor hook (`src/db/anchor-hook.js`); HTTPS endpoint, HMAC receipt. Real custody anchoring unverified. |
| `STATIONPULSE_OIDC_ISSUER` / `_CLIENT_ID` / `_CLIENT_SECRET` / `_MAPPING_FILE` / `_REQUIRED_AMR` | unset | Deployed organization mode only. Authorization-code + PKCE against an HTTPS issuer; mapping file is a private 0600 JSON array of `{sub, username, role}` with no auto-provisioning; required amr defaults to `mfa`. |
| `STATIONPULSE_AUTH_FILE` | Blank | Organization-only path to a privately provisioned account file. Leave blank for demo mode. |
| `HOST` | `127.0.0.1` | Local-only address. `localhost`, `127.0.0.1`, and `::1` are permitted; public binds are rejected. |
| `PORT` | `3000` | Integer 0–65535. Zero selects an ephemeral port; use the printed URL. |
| `STATIONPULSE_DB_PATH` | Blank | Uses `data/stationpulse.db` when unset. For explicit testing, choose a fresh writable path, not a real organizational database. The demo command requires disk storage. Organization mode requires an explicit private dedicated database path. |
| `STATIONPULSE_LLM_PROVIDER` | `none` | Only `none`, `openai`, `gemini`, and `ollama`; normalized to lowercase. A hosted provider with no matching key falls back to the local deterministic implementation; Ollama requires no key. Organization rehearsal requires `none` and both keys blank. |
| `OPENAI_API_KEY` | Blank | Optional server-only OpenAI credential. Never put it in a browser field or source file. |
| `GEMINI_API_KEY` | Blank | Optional server-only Gemini credential. Never put it in a browser field or source file. |
| `STATIONPULSE_LLM_TIMEOUT_MS` | `6000` | Positive safe integer in milliseconds; adapter enforces its 15,000 ms upper bound. |
| `MAX_TELEMETRY_AGE_MS` | `600000` | Positive safe integer, demo telemetry freshness (10 minutes). |
| `MAX_VERIFICATION_CHECK_AGE_MS` | `900000` | Positive safe integer, demo verification freshness (15 minutes). |
| `DUPLICATE_REPORT_WINDOW_MS` | `7200000` | Positive safe integer, demo duplicate-report window (2 hours). |

Keep the shipped freshness and timeout defaults when comparing results with repository verification evidence. Overriding a demonstration time window is not a valid way to pass a blocked closure gate. All other state, safety, closure and evidence thresholds remain defined by the [frozen recovery contract](RECOVERY-CONTRACT.md) and the domain implementation; none define a real electrical safety limit.

### What preflight proves

`npm run config:check` prints JSON containing the effective engine, host, port, storage classification, configured provider, non-secret credential status, time bounds, and explicit `provider_network_test: "not-run"`, `database_test: "not-run"`, and `production_ready: false`. A configuration pass means the values fit local setup rules; it does not validate a credential, provider contract, network request, database contents, or production readiness.

After starting the demo server, verify local liveness and audit integrity independently (the organization API requires authentication):

```bash
curl -fsS http://127.0.0.1:3000/api/health
curl -fsS http://127.0.0.1:3000/api/ready
curl -fsS http://127.0.0.1:3000/api/audit/verify
```

Change the port to the printed value if required. The health response reports the same configured engine used by the adapter: `deterministic-fallback`, `llm-openai`, `llm-gemini`, or `llm-ollama`. The effective engine indicates which path is configured, not whether the model service is available or a particular advisory was validated. Readiness requires a populated simulation database and valid hash chain plus semantic audit history.

## Offline demo on a separately configured server

If any model engine is configured, including local Ollama, the guided offline workflow is disabled. The backend rejects explicit offline demo activation with HTTP 409 `DEMO_REQUIRES_OFFLINE`; the configured provider is not silently disabled, the database is not rotated and no provider request is made by that activation.

For a separate offline process while the configured server remains open, choose an unused loopback port:

```bash
PORT=3001 npm run demo
# Or explicitly load local configuration but force the demo provider off:
PORT=3001 npm run demo:configured
```

Both demo commands force the provider to `none` and clear both provider keys in their own process before serving. They create a new retained database generation and do not overwrite the configured database. Ordinary **New simulation** is a separate existing reset action and does not change an ordinary server's provider configuration. The **Start fresh demo** request adds an exact Boolean `offline_demo: true` field to the existing Operations confirmation; all other reset, admission, idempotency, audit and generation checks still apply.

Hosted providers can incur network use and charges during normal advisory operations. Hosted adapters accept only bounded structured rankings over locally validated synthetic cause candidates. Optional local Ollama selects one bounded evidence tool and prioritizes existing causes and approved checks. See [local model advisory](local-model-advisory.md). Its output cannot authorize equipment actions or override the deterministic gates. Live provider behavior is not certified by the demo or preflight. Do not upload private data or configure live keys for test runs.

## Authenticated organizational rehearsal

Use the [organization deployment runbook](organization-deployment.md) for a separate private configuration, fictional account provisioning and storage setup:

```bash
npm run config:check -- --config-file /private/path/stationpulse.env
npm run organization:start -- --config-file /private/path/stationpulse.env
```

The explicit organization preflight reports the account file validated and storage state without creating the database or opening a session. It must select `STATIONPULSE_MODE=organization`, an explicit private account file and database path, and the offline provider with both keys blank. The demo/start/reset/seed routes are not interchangeable with organization storage; keep the modes separate and preserve the ownership marker. A marked directory with a missing database fails closed, not by reseeding. The atomic organization seed adds a global audit provenance event, so even a copied database without its marker is rejected by simulation start and seed. Demo/reset generate fresh separate fixtures without opening a prior file; they do not resume or reveal organization history. Do not bypass these boundaries by editing a marker or pointing a demo at the organization file.

Organization authentication is local single-organization role enforcement only. No real enterprise identity service, network deployment or equipment safety approval is implied. See [equipment readiness](equipment-readiness.md) for the independent evidence and approval handoff.

## Secret handling and organization adoption checklist

- Commit only `.env.example` with blank credential values. Keep `.env` and organization-specific files local, ignored by Git, and outside the public asset directory. If a custom filename is used outside the ignored pattern, keep it outside the checkout. The static server rejects hidden path components (403) and only serves documented, supported asset file types; unsupported extensions such as `.env`, `.db`, `.pem`, `.key`, and `.conf` are not served (404 for non-hidden paths). This is defense in depth, not permission to store sensitive data inside `public/`: supported types such as JSON and text can still be public assets.
- Never embed credentials in browser JavaScript, test fixtures, exported audit data, issue bodies, screenshots, URLs, logs or reports. A leaked credential should be revoked and rotated through its provider; deleting a plaintext file or a commit is insufficient.
- Keep separate process environments and database paths per local experiment. Confirm the retained generation ID and audit status before retrying a write with an uncertain outcome.
- Run the full offline test suite and [seeded scenario simulation](demo-runbook.md#4-automated-verification-and-isolated-output). Exercise manual approval and the rejection paths, not just a successful closure.
- Before an organizational deployment: define real equipment integration and independent safety certification; integrate organizational identity verification and lifecycle/SSO/MFA, resource and tenant authorization, secure service networking, secret storage and rotation, durable reviewable evidence retention and backup/restore; conduct representative load, failover, penetration and incident response tests; obtain human and operational approvals. Reassess privacy and applicable requirements using the actual deployment design.

A demo demonstrates functional behavior within the local synthetic boundary. It cannot establish production reliability, legal compliance, equipment fitness, or safety for actual stations.
