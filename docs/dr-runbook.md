# Disaster recovery runbook

Local/single-instance scope. Production capacity and DR on real
infrastructure remain unverified until measured there.

## Backup

Copy, while stopped or after graceful shutdown (WAL checkpoint on close):
the database file, `<database>.anchor.json`, the sibling
`<database>.sessions` file, the account file, the OIDC mapping file, and
the provenance key file from its separate secret mount. Store the key
separately from the database backup.

## Restore

1. Provision a fresh host/disk; restore files with 0600 permissions.
2. Set the same environment (mode, public host, approval record within its
   90-day window, provenance key path).
3. Start; verify `GET /api/ready`, audit chain + history, and login.
4. If the anchor file is missing for a signed database, readiness fails
   closed by design; restore the anchor or start a fresh generation.
5. Rotate account passwords if the old host was publicly reachable.

## Storage failure

If the disk fills or the database becomes read-only, mutations fail closed
and readiness reports not-ready; do not delete WAL/audit files. Free space
or restore to a new disk, then re-verify the audit chain before serving.

## Graceful shutdown

SIGINT/SIGTERM checkpoints the WAL, closes sessions, and exits; persisted
sessions survive restart in deployed mode.
