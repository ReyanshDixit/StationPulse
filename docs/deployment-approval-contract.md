# Deployment approval contract

StationPulse ships local-only. Deployed mode is an opt-in adapter for a
single-instance organization rehearsal behind a same-host TLS-terminating reverse proxy forwarding to loopback. It is not a production certification,
not multi-tenant, and not connected to real equipment.

## Who approves

The repository owner (the person accountable for the organization rehearsal)
approves each deployment target explicitly, per environment. Approval by an
agent, a CI run, or a platform default is not approval. No approval means
the service stays loopback-only.

## Where approval is recorded

Approval is recorded in the deployment environment, never in the repository:

- `STATIONPULSE_DEPLOYED_MODE=true`
- `STATIONPULSE_DEPLOYMENT_APPROVED_BY=<approver name or handle>`
- `STATIONPULSE_DEPLOYMENT_APPROVED_AT=<ISO-8601 UTC timestamp>`
- `STATIONPULSE_DEPLOYMENT_APPROVED_FOR=<public host the approval covers>`

Approval expires 90 days after the timestamp and is bound to that host.

The server refuses to start in deployed mode unless all three are present
and the timestamp parses. The approver value is never logged or returned by
any endpoint; only its presence is checked.

## What counts as valid approval evidence

- A named human approver and a timestamp, set deliberately in the target
  environment's secret/config store.
- Organization mode with a provisioned account file, a persistent disk
  database path, demo mode off, and provider `none`.
- A provenance key file outside the database directory, with its anchor file backed up alongside the database.
- A public host allowlist entry (`STATIONPULSE_PUBLIC_HOST`) matching the
  TLS proxy's host, with the proxy stripping client-supplied forwarded headers.

Anything else — a copied `.env`, a platform template, a successful health
check — is not approval evidence.

## Rollback procedure

1. Remove `STATIONPULSE_DEPLOYED_MODE` (or set it to `false`) and restart.
   The service returns to loopback-only perimeter rules immediately.
2. Revoke sessions by deleting the sibling `<database>.sessions` file;
   persisted sessions attach only in deployed mode, so rollback to local
   organization mode does not honour them over plain HTTP.
3. Keep the database file and its WAL; audit history is append-only and is
   never rolled back or rewritten.
4. If the host was publicly reachable, rotate provisioned account passwords
   before any re-deployment.

## Hard limits that approval cannot waive

- Demo mode and forced verification fixtures stay off in deployed mode.
- Demo reset stays disabled in deployed mode.
- One instance only; SQLite on a persistent disk, WAL enabled, checkpoint
  on graceful shutdown. No multi-instance or ephemeral-disk deployment.
- Spin-down/cold start: a sleeping platform instance delays the first
  request and drops in-flight connections; persisted sessions survive
  restart, in-memory rate limits and idempotency do not.
