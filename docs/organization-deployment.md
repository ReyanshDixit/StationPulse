# Organizational staging rehearsal and deployment readiness

**Local rehearsal only.** This workflow introduces a separate single-organization, authenticated, synthetic environment. It does not deploy a network-facing service, process actual customer or station data, connect to equipment, certify safety, or claim production readiness. Keep the demo and organizational rehearsal in separate private storage; both remain simulations.

## 1. Provision isolated private storage

Requirements: Node.js 22.16.0 or later, a local terminal and exclusive control of a private directory. Use the repository root for npm commands. This example targets a POSIX-compatible shell on macOS/Linux.

```bash
ORG_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/stationpulse-org.XXXXXX")"
chmod 700 "$ORG_ROOT"
mkdir -m 700 "$ORG_ROOT/store"
ORG_CONFIG="$ORG_ROOT/stationpulse.env"
ORG_ACCOUNTS="$ORG_ROOT/accounts.json"
ORG_DB="$ORG_ROOT/store/organization-simulation.db"
(umask 077; cat > "$ORG_CONFIG" <<CONFIG
HOST=127.0.0.1
PORT=3001
STATIONPULSE_MODE=organization
STATIONPULSE_AUTH_FILE=$ORG_ACCOUNTS
STATIONPULSE_DB_PATH=$ORG_DB
STATIONPULSE_LLM_PROVIDER=none
OPENAI_API_KEY=
GEMINI_API_KEY=
CONFIG
)
```

Choose a free local port. The organization database requires a dedicated owner-private parent directory, a nondefault database path and an absent database on first startup. The configuration and account file are private, outside both the data parent and `public/`. The two provider keys are intentionally blank. Do not enter real staff or station identities, credentials for other systems, or personal data. Note the printed path privately if needed; the name is generated for this rehearsal.

The ordinary demo workflow uses `npm run demo` in separate storage. Never point demo, seed or reset commands at organizational rehearsal storage. A separate ownership marker binds the organization database to its intended path and rejects unsafe reuse. Preserve the marker together with the database. A marked directory whose database is missing is refused rather than silently reseeded; a new marker is valid for creation only in the same explicit startup. Do not edit or remove markers to force startup. A new organization database also records an exact global organization-provenance event in its existing audit chain, in the same transaction as seeding. Ordinary simulation start and seed reject that provenance read-only even if the marker was lost or the database was copied alone. The organization launcher requires both the valid marker and the provenance event. The explicit demo/reset CLI remains a separate fresh-generation operation: if a markerless copy is supplied as its prior path, the old file is not opened or used, and only new synthetic fixtures are created in a different database. This is not a recovery or access mechanism for the old data.

## 2. Provision one local account per simulated role

The provisioning command reads a newly chosen password from standard input without committing or printing it. Usernames here are fictional role aliases. Use a unique, private password of at least 15 characters and within the 128-byte provisioning limit for each account. Do not put a password on a command line, in the configuration file, in Git, or in environment variables.

For an interactive Bash or Zsh session:

```bash
provision_role() {
  local password
  printf 'New local password for %s: ' "$1"
  IFS= read -r -s password || return 1
  printf '\n'
  printf '%s' "$password" | npm run organization:account -- --file "$ORG_ACCOUNTS" --username "$1" --role "$2"
  local result=$?
  unset password
  return "$result"
}
provision_role operator ops &&
provision_role partner-demo partner &&
provision_role tech-demo technician &&
provision_role driver-demo driver
unset -f provision_role
```

Stop if any provision command fails; do not overwrite the account file. The server accepts only provisioned role names, stores credential verification material rather than plaintext passwords, and does not use shared default credentials. Provision at least one Operations identity. Keep the account file private. Neither this file nor the real local configuration belongs in the repository.

## 3. Validate, then start

```bash
npm run config:check -- --config-file "$ORG_CONFIG" &&
npm run organization:start -- --config-file "$ORG_CONFIG"
```

Preflight is prospective and read-only; it validates configuration rather than starting the service or creating a new database. Inherited environment variables take precedence, so review the non-secret result and ensure the intended organization mode/loopback configuration is selected. The explicit organization start remains offline and must not configure a public listener or external provider. Open the printed URL and sign in with one provisioned fictional role.

The authenticated staging mode uses local server-verified sessions and role authorization. It is a single-organization rehearsal with locally provisioned identities, not an implemented SSO or tenant isolation deployment. A successful login is not a physical identity check, an independent equipment assessment or permission to operate equipment. Use separate browser profiles for simultaneous role tests and separate organization rehearsal instances, even if their ports differ (browser cookies are host-scoped, not port-scoped). Sign out before changing roles in one profile. Use a trusted local workstation only.

### Authentication interface and limits

The organization API exposes `GET /api/auth/session`, `POST /api/auth/login` with exactly `username` and `password`, and `POST /api/auth/logout` with an empty object. Use the local browser sign-in; do not send raw passwords through a command argument or a copied URL. All organization-mode POST requests require the exact same local origin. Business POST requests additionally require `X-StationPulse-Actor` matching the authenticated username as an expected-principal binding against stale cross-tab writes. The header is not a secret and is not authentication; the session cookie is the credential. Login and logout do not require that header. The server refuses unmatched principals/roles and binds the actor to the validated account. Protected API requests without a current session return 401, and forbidden role/resource operations return 403.

The browser session is managed by a server-side token and an HttpOnly, SameSite-strict cookie scoped to `/api`, with an eight-hour absolute expiry and a maximum of 128 active sessions. Server restart invalidates in-memory sessions. The cookie does not have a Secure attribute because this rehearsal is local HTTP, not a network deployment. Do not share the browser profile with other untrusted local services or treat this as production TLS, cookie isolation, or federated identity assurance.

Optional loopback diagnostic examples (substitute the printed address):

```bash
BASE="http://127.0.0.1:3001"
curl -sS "$BASE/api/auth/session"
curl -sS -o /dev/null -w '%{http_code}\n' "$BASE/api/incidents"
```

Before sign-in, the session response has no authenticated user and the protected incident request returns 401. The browser is the intended authenticated client. An authorized programmatic rehearsal client must retain the session cookie privately, set `Origin: http://127.0.0.1:3001` on every POST, and send `X-StationPulse-Actor: operator` (example fictional username) on business POSTs. Do not export browser cookies or credentials for testing. When manually exercising an authenticated request, a deliberately mismatched actor header must fail before the business operation; the existing role, resource, safety, idempotency and audit restrictions still apply.

## 4. Guided role acceptance

Demo rotation and the demo guide belong to the unauthenticated synthetic demo mode; the authenticated organization rehearsal does not expose those controls. Follow only the underlying simulated recovery controls described below. Use the seeded incidents in the private staging database. In `INC-1002` (ESCALATED), explicitly assign its draft to the provisioned technician username, then use that exact account for scoped repair evidence, verification and confirmation. The seeded `INC-1003` is already IN_REPAIR under the fictional legacy assignee `Arjun Mehta`, who is not a valid provisioned account username. Use that case for negative evidence and closure-block inspection only in the organization rehearsal; do not impersonate its assignee or try to reassign it by bypassing the state machine. Use `INC-1002` for the positive authenticated technician path instead. Do not change gates to manufacture a passing result.

| Actor | Should be able to | Should be denied |
|---|---|---|
| Unauthenticated visitor | Reach the sign-in flow | Protected incident, station and mutation APIs; claiming a role in a request body |
| Operations | Review synthetic incidents, create a report, simulate approved evidence, assign a draft to a provisioned technician; request closure only after the domain predicates pass | Unknown technician assignment, expired/failed evidence approval, bypass of safety gates, demo rotation |
| Partner | Review shared synthetic staff data; report a fault, record permitted simulated outcomes, request verification and explicit eligible confirmation | Assigning technicians, closing an incident, bypassing a lock or changing identity by editing request content |
| Technician | Review shared synthetic staff data and act only on incidents assigned to that exact provisioned username | Claiming another technician's assignment, acting on unrelated incidents, Operations-only actions |
| Driver | Read the limited safe station/alternative projection and freshness | Incident details, staff mutation operations, role escalation, private account or credential material |

Exercise the successful guided recovery and explicit confirmation (`INC-1001`), safety escalation and human-approved draft assignment with scoped repair and fresh verification (`INC-1002`), and the stale/failed verification denial (`INC-1003`, inspect-only as above). The [local simulation runbook](demo-runbook.md) gives the original seed scenario steps; do not use its fresh-demo reset option in organizational mode. All outcomes demonstrate only the synthetic contract. Verify the server refuses fabricated role changes even if manually submitted outside the browser. Audit integrity and semantic replay must remain valid after every authorized write. Organization telemetry writes append an `AUTHENTICATED_SIMULATION_REQUEST` audit event tied to the validated username, role, station and telemetry record; fixture evidence remains synthetic.

Before signing off on this rehearsal, test wrong credentials and logout, role-restricted navigation, cross-role requests, duplicate/idempotent actions, timeout and overload errors, negative closure attempts and authenticated restart using the same preserved state. Record the actual result rather than treating the guide itself as evidence.

## 5. Preserve state, operate locally, and recover

- Run only one live server process per database. Sessions, admission and request-idempotency state are process-local; running multiple servers against the same database is not a supported deployment or scaling strategy.
- Stop the rehearsal gracefully with Ctrl+C; confirm the process has exited before copying the database and its companion state. Preserve the exact account file, ownership marker, database and any existing SQLite journal/WAL state as a single consistent, access-controlled backup. Do not copy a changing SQLite file as if that guaranteed a consistent backup.
- Document the application's release commit, configuration version (excluding secrets), expected access scope, and evidence retention. Protect backups as carefully as the live state and independently test restore into an isolated rehearsal before relying on them.
- Restart using the same explicit configuration and retained ownership marker. If validation or audit fails, stop accepting mutations and preserve the original files for investigation. Do not manually rewrite audit history, modify a marker, or silently migrate to another generation.
- For rollback, stop the local process, preserve the failed generation separately, select a previously verified compatible release and restore a consistent verified snapshot into an isolated, private staging environment. Reverify config/account ownership, access rules, audit chain and replay before approving further testing. A rollback must not pretend that unresolved or newer evidence never existed.
- Denial, failed readiness, unexpected authorization, compromised secrets, or broken audit integrity warrants local isolation and an owner-led incident response. Keep logs and evidence redacted; require independent review before restarting.

## 6. Production deployment remains blocked

This is an actionable readiness checklist, not a claim that production controls exist. No systemd installation, cloud hosting, network ingress, real organization deployment or equipment integration has been performed or verified. A real organization must define the actual installation and operating jurisdiction before engaging its competent assessor and authorized personnel. The [equipment assurance workflow](equipment-readiness.md) requires authentic independent assessment and separate operational approval; the checker can never certify equipment.

| Required before any real rollout | Work and evidence needed |
|---|---|
| Scope and assurance | Approved interface boundaries, independent equipment/conformity assessment, current scoped evidence, residual-risk acceptance, authorized operational sign-off. |
| Identity and access | Organization IdP integration with validated SSO flows and MFA, identity proofing and provisioning/revocation, least-privilege RBAC, resource and tenant isolation, account recovery, action and access audit. Verify with negative and cross-tenant tests. |
| Network and secret protection | Deliberately designed TLS endpoint, controlled network ingress and segmentation, no public direct equipment access, appropriate secure-session/CSRF policy, credential manager and key rotation, privacy/security review. The local HTTP service must not simply be exposed through a tunnel or proxy. |
| Data and availability | Production data model, access controls at storage and API layers, backups and verified restores, agreed RPO/RTO, durable request deduplication, migration and rollback strategy, retention and redaction. |
| Capacity | Actual representative concurrent requests, per-tenant load and failure isolation, queue and admission design, latency/error SLOs, resource limits, monitored saturation, tested failover/rollback. Existing capacity evidence is synthetic and local. |
| Operational ownership | On-call owner and escalation contacts, monitoring and alerting, incident and disaster drills, change review, canary acceptance and rollback decision authority. |
| Release/promotion | Independent security, accessibility, operational and safety sign-off for the exact candidate; unresolved risk blocks promotion. Enroll no real equipment until separate integration and safety approval are complete. |

For security program and identity assurance planning, review the primary references [NIST Cybersecurity Framework 2.0](https://www.nist.gov/publications/nist-cybersecurity-framework-csf-20) and [NIST SP 800-63B-4 Authentication and Authenticator Management](https://csrc.nist.gov/pubs/sp/800/63/b/4/final). They help scope an organizational assurance plan; this local implementation does not claim conformance.

See [organization verification](ORGANIZATION-VERIFICATION.md) for the measured local results and the remaining independent equipment-assurance blocker.
