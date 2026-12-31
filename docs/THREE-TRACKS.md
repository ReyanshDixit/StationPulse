# Three challenge workflows

StationPulse was originally built and independently verified as a **Track 3** local synthetic fault-recovery prototype. The three challenge descriptions supplied for HackSmart 2.0 are separate problem statements. This extension retains the original recovery engine and connects the other two workflows to the same simulated stock, local API and audit chain. It is not a claim that the competition requires a single three-track entry, nor that the prototype is approved for field use.

## Baseline comparison (main `67209ba`)

| Challenge | Required outcome | Prior implementation |
|---|---|---|
| Track 1: Right Battery, Right Driver | Choose a pack for trip distance/load and health; do not delay swaps; explain decision; handle no suitable pack | **No.** Existing driver alternatives estimate ready stock and travel time, not trip-fit allocation, issuance or pack-level decision evidence. |
| Track 2: Who Has the Battery? | Record handovers, catch missing/damaged/mismatch, gather evidence, invite and record a response and close fairly | **No.** Existing append-only audit tracks incidents; not battery custody or a dispute lifecycle. |
| Track 3: Station Back in Service | Likely cause, safe guided checks, technician handoff, limit driver impact, verified closure | **Yes, within the local simulation.** `docs/FINAL-RELEASE-GATE.md` documents A01–A20. Independent equipment/production assurance remains blocked. |

## Track 1 — Trip-fit allocation

Operations and Partner can submit a fictional driver alias, expected trip distance (positive, at most 200 km), load class and station. The decision is deterministic using the actual local seeded battery records, state of charge, state of health, cycle count, pack temperature and the existing eligible station/bay telemetry. Stale, unavailable, incompatible, quarantined, already-issued or insufficient-range stock cannot be issued. Model constants are deliberately illustrative, not vehicle measurements, physical safety thresholds or promises of range.

The provisional range model starts from an illustrative nominal 80 km and multiplies by SOC and SOH fractions, a load factor (light 1, standard 0.85, heavy 0.70), 20% reserve and cycle derating `max(0.65, 1 - cycles/20000)`, then rounds down to a whole km. A separate illustrative allocation condition excludes SOH below 70%. Among sufficient eligible candidates, prefer the smallest sufficient modeled range, with deterministic quality/tie handling, so higher-range packs are not automatically consumed by short trips. The result explains the selected pack and estimate, or returns `NO_MATCH` with eligible alternatives (not reservations). The local transaction prevents two allocations of one pack and denies a second active pack for the same driver. `ISSUED` leaves ready inventory and records a custody event. The existing per-principal idempotency and request bounds remain in force. Actual range, degradation models, EV compatibility, hardware certification, measured full station swap time and real fleet throughput are unverified.

## Track 2 — Custody and discrepancy response

The ledger records the actual simulated current holder (`station:<station_id>`, `driver:<alias>`, `repair:<alias>`), receipt/handover evidence, and open discrepancies. A handover with a mismatched source, missing or damaged report creates a case and quarantines stock rather than inventing a successful custody move. Allocation is the only route that issues a pack to a driver. Other recorded movements are explicit simulated staff actions; return does not automatically declare a pack READY or change a bay's safety state.

A case follows `OPEN → RESPONDED → CLOSED`. Staff record supporting evidence. The named respondent can submit a response under their own actor identity. New evidence invalidates the prior effective response, preserving it in audit history and requiring a new response. An Operations reviewer other than the named respondent may close after evidence and response with an explicit resolution and reason; nobody is deemed responsible automatically and a closed case does not free quarantined stock. Where custody is already known across a driver/repair handoff, the recorded custodian is the respondent, not an automatic finding of liability. Deployment mode restricts identity and roles to authenticated local accounts; Driver projection excludes unrelated cases and other drivers' holder identities. Demo aliases are synthetic, not authenticated real people.

The new state is projected from bounded versioned global battery events on the same v1 append-only audit chain. No table, schema, state graph or historic hash migration is needed. Replay validates event shape, lifecycle, previous/next holder and final stock/bay linkage. A corrupt or over-cap ledger refuses further review/mutations; no silent truncation of history or unsafe fallback. Staff can inspect the bounded recent handover projection; full audit retention remains separate. Existing incident semantic replay is distinct from this new custody replay. The local `/api/audit/verify` can include a separate custody history result after battery events. The original local storage/authentication limits still apply.

## Track 3 — Recovery retained

The original station fault intake, five streams, seven tools, deterministic safe checks and escalation, driver alternatives, assigned technician evidence, exact verification/approval, no premature restoration and audit replay remain unchanged. Allocation/custody changes share the stock state; issuing a pack or quarantining a disputed pack removes it from ready stock. A battery transfer never changes any bay safety status or overrides closure. Use the [original demo runbook](demo-runbook.md) for Track 3.

## API and demonstration

All new mutations use the existing local JSON envelope and require an `Idempotency-Key`; organization requests also require the authenticated cookie, matching expected actor header and same origin. Identity comes from authenticated user in organization mode. Demo role selection is not real authentication. Requests are bounded, accept only fictional identifiers and are rejected on invalid credentials/evidence or ledger integrity. No real service is contacted.

| Endpoint | Function |
|---|---|
| `POST /api/batteries/allocate` | Station, driver alias, trip km, load, actor; allocated, no-match or already-assigned decision. |
| `GET /api/batteries/custody` | Current stock/custody, relevant cases and bounded movement history. |
| `POST /api/batteries/handover` | Recorded source, destination, observed condition, respondent and note; valid movement or discrepancy. |
| `POST /api/batteries/cases` | Explicit missing/damaged/mismatch report. |
| `POST /api/batteries/cases/:id/evidence` | Supporting evidence note. |
| `POST /api/batteries/cases/:id/respond` | Response by exact respondent. |
| `POST /api/batteries/cases/:id/close` | Explicit Operations resolution after evidence and response. |

Use Node 22.16+ and a fresh demo generation. Open **Demo mode** in the top bar, select the guided track, and follow the explicit actions (no automated physical action). Try a 25 km light-load fictional `demo-driver` request in `STN-NCR-04`, then a 120 km heavy-load request for a different alias at `STN-NCR-02`. A no-match outcome should never issue a pack. Follow the actual allocated battery ID into Custody. Report a mismatched source, add evidence, switch to Driver to respond as `demo-driver`, then Operations to review and close. A later recorded return remains quarantined. In an authenticated rehearsal, provision actual separate fictional role aliases as described in [organization deployment](organization-deployment.md); a valid driver account must match the alias.

Automated isolated paths:

```bash
npm run simulate:batteries -- --json
npm run simulate
npm test
CHROMIUM_BIN="/path/to/chromium" npm run verify:release
```

The first exercises Track 1 and Track 2 via actual loopback HTTP on an in-memory seeded database; the second repeats the original Track 3 simulator. No user database or live battery is accessed. Production remains NO-GO: real battery models, physical equipment and independent assessment, organization deployment, trusted external custody evidence, real identity and privacy controls and representative capacity/latency are not validated.

## Compact interface preview

The current interface is shown in hand-held photographic mockups using genuine local Chromium captures of the UI merged in `fb0c8c7`. These are synthetic demo records, not native apps or physical-device tests. See the [preview index](DEVICE-PREVIEWS.md) for the unframed screenshots.

![Allocation on a hand-held laptop mockup](assets/photo-battery-allocation.webp)

<p align="center"><img width="420" alt="Custody on a hand-held phone mockup" src="assets/photo-battery-custody.webp"></p>

![Partner recovery on a hand-held laptop mockup](assets/photo-partner.webp)

The figures above update presentation only; the following verification section remains the historical result for its frozen implementation.

## Local verification

Frozen implementation commit `5d9aec1180783b3dc836e694395eb900c9610025`: [full release runner output](three-track-verification.json). All 12 local checks passed, including 271/271 tests (33 new relative to baseline), 91 syntax checks, 86 resolved local documentation links, zero heuristic credential-pattern matches, 16 role viewport checks (320/393/768/1440 CSS pixels), two guided demo activations, two complete battery-track browser scenarios and two authenticated organization browser widths. The sampled normal-text contrast minimum was 5.41:1, with no horizontal page overflow in the 16 role viewport checks.

| Challenge | Verified local result | Remaining gap |
|---|---|---|
| Track 1 | PASS: 25 km light-load request selected BAT-113, modeled 53 km; 120 km heavy-load request returned NO_MATCH; idempotent replay and atomic issuance; impossible forged range rejected even through direct mutation and hash-valid history replay. | Illustrative model; no measured real pack range or physical swap latency. |
| Track 2 | PASS: mismatch, evidence, named response, early closure denied, Operations closure, return remains quarantined; 22 audit events and valid custody replay. | No real custody chain, external evidence verification or field dispute process. |
| Track 3 | PASS: original 42 audit events and four semantic incident histories; safety and closure paths unchanged. | Equipment certification, physical station operation and independent operational approval. |

The bounded capacity workload recorded 40,000 logical repeated attempts with one execution and at most 17 retained pending entries, plus 256 local HTTP requests (30 accepted, 226 explicitly throttled, one committed mutation). This is not a 40,000-client load test. Production deployment remains blocked.
