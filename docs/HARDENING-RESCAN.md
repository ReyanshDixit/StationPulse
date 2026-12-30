# Recovery hardening and measured capacity rescan

Baseline local `f75a6fb2a5341efaab0a728625656e2e39836c32` (owner-merged remote Phase 3 plus verified local API/UI work). This patch is for the existing local, synthetic StationPulse prototype. No actual equipment, external provider request, paid compute, deployment, or competition submission.

## Reproduced defects and corrections

| Area | Baseline defect or scaling risk | Implemented and verified |
|---|---|---|
| Admission | Held same-key callers could accumulate 40,000 unresolved waiters; slow writes could occupy all active HTTP slots. | At most 16 concurrent replay joiners, 16 mutation executions, bounded entry and byte budget; 12 read and 12 write admissions under 16 overall, so a single class cannot consume all request slots. Explicit overload with `Retry-After`. Read reservation does not guarantee liveness when all transport sockets or read quota are exhausted. |
| HTTP memory | Incremental body accumulation and response serialization could amplify large request/result memory usage. | Single bounded request buffer (1 MiB); 2 MiB encoded response limit; keyed 512 KiB replay result cap, stable unavailable-result tombstone; unkeyed oversized successful mutation returns an explicit state-review-required result. No blind retry. |
| Equivalent reports | Parallel legitimate reports could leave one incident in TRIAGING, stale proposal errors and still-available affected bay. | Serialize duplicate lookup/code allocation and initial isolation in one synchronous transaction; bounded single-flight triage and stale retry; no transaction spans provider await. Initial critical report creates lock and P1 draft before optional advisory request; late hazard invalidates stale proposal. |
| Overlapping safety lock | Different-category report on already locked bay could persist TRIAGING and fail; an older guided incident could record a check on a newly locked overlapping bay. | Shared deterministic scoped gate includes persisted bay lock, new report escalates safely, existing guided UI/tool/service deny the check before recording; no actual equipment command or release bypass. Cross-category overlapping active incidents remain intentionally blocked from independent closure pending operator resolution. |
| Audit and read size | Whole audit and repair/verification histories were materialized; sequence gaps could remain undetected because v1 hash does not include seq. | Stream full hash and semantic replay and gate history scans; enforce contiguous appended sequence without changing existing v1 hash algorithm or rewriting history. Bounded incident detail display windows (100/32 records; 64 KiB per section or 128 KiB handoffs) with explicit truncation and latest relevant evidence, active handoff/scoped telemetry priority. Full persisted evidence and gate evaluation retained. |
| Client | Unknown write outcome plus retry/rate errors could lose original key; broad detail fanout, stale route/audit updates and concurrent enabled actions risk duplicate or misleading operations. | Preserve ambiguous-write key, stop when replay cannot be trusted, cap read fanout/coalesce repeated GETs, Ops 25 rows per page, Technician eight detail reads/three concurrent, disable mutations during writes, fail closed on invalid audit/unknown eligibility, stale renders discarded, bounded toast stack. History truncation clearly shown. |
| Repository | No hosted CI and branches unprotected; README did not expose the new limits. | Centered title/headings, factual tech logos, workflow/architecture/features and scale-design/evidence links; Node >=22.16.0 reflects actual SQLite APIs. Official SHA-pinned Actions CI for 22.x/24.x (offline tests, syntax, simulation, bounded capacity workload, diff and credential-pattern review). All branches deletion/non-fast-forward protected, default branch PR required; actual required status availability is verified in the PR checks, not assumed by code. |

## Capacity evidence

[Machine-readable results](capacity-evidence.json) preserve separate baseline and candidate runs. Reproduce with `node scripts/benchmark-capacity.mjs` (requires only local Node, synthetic held-operation model and a local temporary HTTP server). No 40,000 real clients or public load were generated.

| Workload | Before | After |
|---|---:|---:|
| 40,000 logical attempts, one held key: pending before release | 40,000 | 17 (one execution + 16 joins; 39,983 busy) |
| 40,000 logical attempts, distinct held keys | 16 accepted | 16 accepted, 39,984 busy; 8 MiB reserved maximum |
| 40,000 virtual same-minute writes | 30 admitted | 30 admitted, 39,970 throttled |
| Actual 256 local HTTP calls, at most 24 workers | 30 accepted/replayed, 226 rate-limited | 30×201 (29 replays), 226×429, one mutation and one audit event; hash/replay valid |

Latency is not a controlled performance comparison. Status-separated candidate p95 comes from the exact local run and differs with concurrent verification; rejections are not successful service throughput. The benchmark does not prove network scalability to 40,000 simultaneous users.

## Verification

- Local 160/160 tests, no skips or failures; three consecutive frozen candidate full runs (480 test executions). 25 added regressions (6 capacity, 8 integrity, 11 client). Separate verifier independently ran 160/160 and reproduced held request caps, actual HTTP, equivalent report concurrency, delayed hazard during advisory work, long history windows, audit sequence and lock-scope fixes. Differential comparison of previous/current closure and verification decisions: 72 equality assertions across 12 synthetic permutations × 3 seeded incidents × 2 verdicts; v1 hash vector equal. Separate critic independently reproduced and verified the two overlapping-lock fixes; final PASS, no source edits by reviewers.
- `npm run simulate` in offline environment: PASS, 39 audit events and four valid incident histories. One fewer event than earlier milestone due to immediate critical escalation instead of unnecessary TRIAGING transition.
- `node --check` all JS/MJS, `git diff --check`, and `git diff --quiet f75a6fb -- src/config.js src/shared/schemas.js docs/recovery-contract.json src/db/schema.sql` passed. No gate thresholds, frozen state/schema definitions, DB SQL schema or dependency additions; minimum Node compatibility corrected. Credential-pattern check found no matching tracked paths (heuristic, not exhaustive).
- Actual isolated local headless Chrome: 16/16 role/viewport cells (320/393/768/1440), 1,924 sampled visible text elements, min normal-text 5.58:1, zero sampled violations; no horizontal overflow, JS exception or external requests. Actual simulated Ops→Partner→AUTO→explicit human confirmation→Ops closure and locked Partner denial PASS. [Visual matrix](hardening-visual-verification.json). Not a full native-device or accessibility audit.
- Hosted Node compatibility and GitGuardian/Actions status must be checked on the exact submitted PR head. Branch rules are enforced by GitHub rather than by a README claim.

## Limits and next steps

One loopback Node/SQLite process is not a distributed deployment. In-memory replay keys expire and do not survive process/browser restart; complete storage loss cannot guarantee a durable log. Shared local quotas deliberately reject overload. Dashboard still assembles full incident summaries for exact current counts; server-side pagination, indexes/storage planning, authenticated tenant-scoped durable idempotency, a bounded durable queue, workers partitioned by station or incident, transactional database/outbox, distributed rate limiting, load/rollback/canary evidence and alerting are needed before claiming external-user capacity. [Architecture and capacity plan](scale-design.md). Keep real devices and public deployment outside this prototype. No subsequent phase or competition submission.
