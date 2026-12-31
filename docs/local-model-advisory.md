# Local model advisory

StationPulse remains a synthetic, loopback-only prototype. The original offline demo
requires no model, network or credentials. Optional Ollama runs a local advisory
loop for fresh, safe synthetic triage. It does not perform real equipment actions,
authorize checks, change transition rules, assign technicians, verify repairs,
approve human review or restore bays.

## Try it locally

Install Ollama from its official source and have `qwen3:0.6b` available in its local
model store. StationPulse does not install or download models. With Ollama already
running on the normal loopback port 11434, use a separate fresh simulation database
and an unused UI port:

```bash
STATIONPULSE_LLM_PROVIDER=ollama STATIONPULSE_LLM_TIMEOUT_MS=15000 STATIONPULSE_DB_PATH="$(mktemp -d)/stationpulse.db" PORT=3002 npm start
```

Open the printed URL, select Operations, and report a new synthetic connector fault
at station STN-NCR-04 bay B1 (using fresh safe telemetry, without a synthetic hazard).
Open the incident detail in Operations. A successful model advisory displays the
local model, two or three inference calls, each selected read-only evidence tool
with its exact audited invocation ID, the cited evidence step, prioritized
existing hypothesis and prioritized approved check. If the model
unavailable, malformed, stale evidence, or timing prevents validation, the UI
displays an explicit deterministic fallback reason. The normal operating gates
still decide whether the incident proceeds, escalates or needs review.

## Evidence boundary

- Two structured model requests when the first evidence read is sufficient, or
  three when the model adaptively requests one additional, different scoped
  read-only tool because the first evidence is insufficient. At most two
  model-selected read-only tools per successful advisory:
  `read_station_telemetry`, `get_approved_checks`, or
  `find_driver_alternatives`. Repeats and a third evidence request cannot be
  expressed in the strict finalize schema. A validated numeric index selects
  each tool, and the server supplies the station, affected bay, category or
  origin. No model-provided raw tool name, parameters or write action are
  accepted. The pre-adaptive two-call finalize proposal remains accepted.
- The decision and finalize prompts receive compact projected evidence: numeric simulated
  measurements and boolean freshness/error presence, allowlisted approved check
  IDs, or aggregate fresh eligible alternatives. Free-text reports, people, IDs,
  raw errors, credentials and raw tool data never enter the model prompt.
- A schema-valid cause and check index can only prioritize an existing local
  hypothesis and reorder the same locally approved check membership. The model
  cannot add checks or change confidence, safety, escalation, verification or
  closure rules. The trace records every evidence step (`E1`, and `E2` when
  requested) with its server-attached audited invocation ID, plus which step
  the final proposal cited; a citation to a step that was not read is rejected.
- Fixed loopback HTTP endpoint, redirect denial, 4 KiB request, 32 KiB response,
  1 KiB proposal, at most two adapter calls in flight, at most three local
  model calls and two evidence tools, 96 generated tokens per request, and one
  shared deadline bounded by 15 seconds across the whole loop. There are no retry calls inside an advisory. Existing bounded domain
  retriage on a changed evidence basis remains authoritative. All proposal validation happens again in StationPulse.
- Current incident, evidence, scoped telemetry freshness and audited bay state
  are rechecked before selected reads and before persistence. A changed triage
  basis aborts that triage; it is not a new authorization.
- The recorded model trace is historical advisory evidence, not a safety
  approval. The state transition audit event includes the validated trace; it references the logged tool invocation and never records chain of
  thought or raw model output.
- `npm run demo` always forces deterministic offline mode; organization mode
  remains offline-only. The local model service is optional; no cloud model,
  provider credential, deployment or production certification is required.

The configuration's health engine describes the configured route, not a claim
that a particular model call succeeded. The actual incident run reports
`llm-ollama-advisory` only on validated completion and otherwise
`deterministic-fallback`.

## Verify actual local model and UI

With the model already available, run the opt-in isolated browser acceptance check
using an installed Chromium-compatible executable (no browser or model downloads):

```bash
STATIONPULSE_LLM_PROVIDER=ollama STATIONPULSE_LLM_TIMEOUT_MS=15000 CHROMIUM_BIN=/path/to/chromium node --disable-warning=ExperimentalWarning scripts/verify-local-advisory.mjs
```

The script creates an in-memory synthetic database, opens the real Operations UI,
submits a fault report through its form, checks the persisted evidence trace,
asserts that closure remains disabled, and checks the audit chain. It fails if a
deterministic fallback occurred instead of the local model path. The ordinary
CI remains offline and exercises model contract boundaries with response fixtures.

### Observed local browser run

On 31 December 2026, the opt-in browser check ran against an already-installed
`qwen3:0.6b` model using the local Ollama endpoint and Brave Chromium. It passed
in 3,515 ms for this single synthetic report: two model calls, model-selected
`read_station_telemetry`, prioritized `CHK_VISUAL_CABLE_DEBRIS`, matching successful
tool invocation, visible Operations advisory, GUIDED_CHECKS state, denied closure,
valid SHA-256 audit chain and valid semantic replay. A separate in-memory HTTP
smoke returned HTTP 201 and the same evidence tool/check. This is one local
measurement, not a latency SLA, production validation, or guarantee of selection
quality on every incident.
