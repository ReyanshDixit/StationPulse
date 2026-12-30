# Capacity and safe overload behavior

StationPulse is a local simulation, not a publicly hosted service. This document distinguishes implemented single-process safeguards from the design required for a distributed system. The recovery safety predicates and audit semantics are unchanged.

## Forty thousand simultaneous actions

A homogeneous burst is not necessarily 40,000 identical operations. The same client retrying a single admitted mutation with the same idempotency key is distinct from 40,000 individual clients submitting legitimate operations with unique keys. Matching payload text alone cannot safely identify all these operations as duplicates, particularly when different users or authorization scopes are involved.

| Bottleneck | Current local safeguard | Distributed requirement |
|---|---|---|
| Socket and request flood | Loopback-only host/origin validation, finite connections, body size, header size, URL size and timeouts | Authenticated edge gateway, per-tenant/IP quotas, load shedding and request correlation |
| Synchronous SQLite writer | Atomic transaction boundaries, bounded local admitted mutations, no unbounded write queue | Partition incidents by tenant/station and use transactional durable storage with per-aggregate optimistic version or serialized writer |
| Duplicate or ambiguous writes | Bounded process-local idempotency store; key digest and request fingerprint; same request may join or replay; changed request conflicts | Durable tenant-scoped operation record with unique constraint and transactionally stored outcome; explicit lease/expiry and recovery |
| Read pressure | Bounded admission and response size, freshness and exact-scope checks | Safe paginated query paths, appropriately indexed read projections, cache with revision/freshness invalidation |
| Audit verification growth | Deterministic hash validation and semantic replay before permitted writes | Durable append-only ledger, validated checkpoints and externally anchored proofs; no naive removal of integrity checks |
| Provider calls | Offline default; optional bounded cause-ranker has no write authority | Per-tenant cost/quota budget, bounded concurrency, timeout and cancellation; remain non-authoritative |
| Reset/recovery contention | Deliberate new generation in an isolated directory with retained prior chain | Explicit authorized generation partitioning and retention; never mutate old generation by accident |

## Implemented admission model

The authoritative limits are defined in [`src/server/perimeter.js`](../src/server/perimeter.js) and [`src/server/routes.js`](../src/server/routes.js), not in a claimed production capacity target. The local listener bounds request bodies to 1 MiB, accepts at most 64 connections and 16 active API requests, and applies a shared loopback rate budget of 120 reads and 30 writes per minute. Read and write classes are individually capped at 12 in addition to the overall 16-active-request cap, so either class alone leaves capacity for the other. JSON responses are capped at 2 MiB. Excess traffic is rejected rather than queued indefinitely; honoring `Retry-After` and a randomized retry schedule is necessary for clients that intend to retry. An early rejection may close a connection before a client has finished eagerly sending an invalid body.

The mutation replay cache is bounded to 256 entries, 16 in-flight operations, 16 in-flight joiners, 8 MiB total reserved/cache bytes, 512 KiB per retained result, and a five-minute TTL. It is process-local: an expired key, process restart or storage failure is not equivalent to durable exactly-once execution. The browser retains the original key when the outcome is ambiguous or a pre-admission throttle occurs and does not automatically generate a replacement key for an unavailable result. Intentional new operations still require human review where the domain contract requires it. A conflicting key/payload or old-generation key does not acquire authority to execute against a new generation.

## Proposed production architecture (not implemented)

```mermaid
flowchart TD
    C["Authenticated clients"] --> E["Edge: authorization · tenant quota · Retry-After"]
    E --> I["Durable scoped idempotency and admission"]
    I --> Q["Bounded durable queue · per incident or station"]
    Q --> W["Workers · expected revision and safety checks"]
    W --> T[("Transactional state + audit/outbox")]
    T --> P["Read projections · freshness and revision"]
    P --> C
    T --> A["Audit checkpoint and monitored integrity"]
```

1. Authenticate every caller and bind each operation to its tenant, actor role, incident identifier and expected revision. Reject authorization failures before admission.
2. Reserve the operation's immutable scoped idempotency record and return a durable accepted status only after persistence. Queue overflow returns a bounded overload response; it does not silently drop accepted work. Repeated keys return the same recorded outcome within a defined retention policy.
3. Partition worker serialization by the relevant recovery aggregate. Before any state mutation recheck authorization, latest evidence, revision and safety/verification predicates inside the transaction. An event arriving after a hazard or new generation cannot reuse stale approval.
4. Commit the mutation and audit/outbox record atomically. Build read projections asynchronously, carry observation timestamps and sequence numbers, and never substitute a stale projection for the closure gate's fresh authoritative evidence.
5. Enforce queue depth and age limits, retry budgets with jitter, cancellation, dead-letter review, rate limits and metrics for accepted/rejected operations, queue wait, p95/p99 latency, database contention, memory, audit failures and storage health. Degrade safely on overload; no automatic dispatch or physical control.

## Evidence standard

A mathematical or in-process 40,000-attempt admission exercise establishes rejection, deduplication and bounded-resource behavior of that exercised mechanism only. It does not measure 40,000 simultaneously connected external clients, end-to-end network capacity or sustained production throughput. Report actual request count, admitted/replayed/rejected counts, peak in-flight resources, measured duration, environment, and audit/semantic integrity. Keep synthetic load fixtures isolated from the user's current data.

The recorded [capacity evidence](capacity-evidence.json) and [isolated benchmark](../scripts/benchmark-capacity.mjs) capture baseline and candidate behavior: a 40,000 same-key logical burst now retains 17 pending calls instead of 40,000, with one execution and explicit busy rejections for the excess. The actual HTTP run sends 256 requests through a worker pool capped at 24; exactly one mutation and audit event committed. Treat latency and heap measurements as observations on that local environment, not a deployment SLA.

A production capacity claim would require a representative distributed deployment, real authorization, data volume and traffic mix, sustained load and failure injection, operational SLOs, and independently verified recovery. None is implied by local prototype test success.
