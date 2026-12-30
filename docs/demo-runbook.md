# Local simulation runbook

StationPulse is a **simulation-only** recovery prototype. Every station, bay, battery, identity, observation and outcome is a locally generated fixture. The controls below change the simulated database, not equipment. A fixture result is not an instruction to inspect, repair, reset or energize real hardware. Operator roles in this demo are not authenticated identities.

## 1. Prepare a disposable demonstration

Use Node.js 22.16.0 or later; no npm install, API key, or external service is needed. The simplest start from the repository root is:

```bash
npm run demo
```

This creates a fresh, retained sibling database generation, starts the loopback server with deterministic offline fallback regardless of inherited provider configuration, and prints the actual database path and URL. For an explicitly loaded local configuration file, use `npm run demo:configured`; both demo commands force the provider off and clear both provider keys in their process. See the [configuration guide](configuration.md) for preflight, blank credentials and file precedence. Stop with Ctrl+C; the generated database remains available for review. Use `PORT` to select another local port if necessary.

For explicit seed/start control, run the following in a POSIX-compatible shell. The temporary directory keeps the demonstration separate from any existing StationPulse data.

```bash
node --version
DEMO_DIR="$(mktemp -d "${TMPDIR:-/tmp}/stationpulse-demo.XXXXXX")"
export STATIONPULSE_DB_PATH="$DEMO_DIR/stationpulse.db"
export STATIONPULSE_LLM_PROVIDER=none
npm run seed
npm start
```

Open the printed URL (default `http://127.0.0.1:3000`). Keep this terminal running. In a second terminal, check that the local process and both audit validations are ready; substitute the actual port if you changed it:

```bash
curl -fsS http://127.0.0.1:3000/api/health
curl -fsS http://127.0.0.1:3000/api/ready
curl -fsS http://127.0.0.1:3000/api/audit/verify
```

The API envelope should report `ok: true`. Readiness and audit validation are separate from the readiness of an individual bay. An invalid audit must prevent recovery mutations. The `HOST` setting remains loopback-only; do not expose this app using a public tunnel, proxy, or external listener.

## 2. Demonstrate three recovery paths

Open **Demo mode** from any role workspace to see the guided walkthrough. It checks the effective engine and audit before enabling scenario links. In Operations, **Start fresh demo** explicitly confirms a separate seeded generation and changes the active simulation for all tabs using that local server. The guide opens again after the server confirms history was retained and the new audit is valid; the generation ID is displayed. You can also follow the walkthrough in your current offline simulation, particularly immediately after starting with `npm run demo`.

Follow the role links for each scenario in order. The guide does not execute a check, assign a technician, fabricate evidence, approve verification, or close an incident on your behalf. Every action and human confirmation remains an explicit simulated interaction. The external-provider case disables the guided workflow, and the API refuses an offline-only activation before rotation. For a configured external engine, open a separate terminal and start `PORT=3001 npm run demo` (use any free loopback port), then follow the guide there. The original process configuration is unaffected.

The seed data contains five synthetic stations and three initial incidents. The fixture names, descriptions and observed timestamps are created by [`src/db/seed.js`](../src/db/seed.js), not imported from real stations. The `sim://` references are fictional evidence identifiers, not real photos or recordings. Every simulated action must follow the deterministic [recovery contract](RECOVERY-CONTRACT.md) and current server gates.

### A. Guided recovery and verified closure

**Initial case:** `INC-1001`, `STN-NCR-01`, bay `B2`, `GUIDED_CHECKS`.

1. Open **Operations** and select station `STN-NCR-01`, bay `B2`, preset `HEALTHY` in the Station Health Overview. Click **Simulate Telemetry** to create a fresh synthetic observation. This changes evidence only and does not restore the bay.
2. Open **Partner**, select the same station and incident. Record permitted synthetic `PASS` outcomes for the displayed `CHK_LED_STATUS` and `CHK_RESEAT_CONNECTOR_OFF` fixture IDs. These are outcome records, not real-world check instructions. Wait for the server to move the incident into `VERIFYING`.
3. Click **Run simulated AUTO verification**. A fresh qualifying result can move the incident to `VERIFIED`; the bay is not yet restored.
4. In the incident detail, review the exact current verification record. Check the explicit attestation and click **Approve** as the simulated partner. Before approval, the Operations closure control remains blocked.
5. Switch to **Operations**, open the same incident and select **Close & restore simulated bays** only when all seven displayed predicates are true.

**Expected:** incident `CLOSED`, bay `B2` `AVAILABLE`, current verification and confirmation correlated, and valid hash-chain and semantic audit. An agent cannot provide human confirmation, and an old approval is not interchangeable with the latest verification.

### B. Hazard escalation with a human-approved draft

**Initial case:** `INC-1002`, `STN-NCR-02`, bays `B1` and `B2`, `ESCALATED` and safety-locked.

1. Open **Partner** for station `STN-NCR-02`; observe the safety-lock warning and absence of guided-check controls.
2. Open **Operations** and the incident detail; inspect the draft handoff and simulated affected scope. The draft is not a dispatched technician.
3. In **Assign simulated technician**, enter a fictional technician name and ETA and choose **Approve draft and assign**. Inspect the resulting `TECH_ASSIGNED` state in Operations or Technician.

**Expected:** assignment is explicitly recorded by a simulated human Ops actor. The safety lock is not automatically released, the affected bays are not automatically restored, and no real notification or dispatch occurs. Do not try to bypass the lock. The automated simulator separately creates a new synthetic hazard and asserts the same draft-only transition.

### C. Failed or stale evidence prevents closure, followed by qualified recovery

**Initial case:** `INC-1003`, `STN-NCR-03`, bay `B1`, `IN_REPAIR`. The seeded history includes a stale passing check and a newer failed check.

1. Open incident detail in **Operations**. Inspect the closure gate and verification history. Closure is blocked; a historical pass is not proof of current recovery. The API rejects an attempted premature close.
2. Switch to **Technician** and select the assigned case. Record a neutral synthetic completion summary and use **Record completion for all affected bays** (the demo checkbox) to enter verification.
3. In **Simulated verification**, select the **fresh pass** fixture for this explicitly scripted demo. Unlike `AUTO`, the fixture mode deliberately generates synthetic evidence; it does not read real equipment. A qualifying pass moves the case to `VERIFIED`. The simulator separately exercises failed and stale attempts as negative cases.
4. Open incident detail as the assigned simulated technician. Review the current check, attest explicitly and approve the exact verification. Switch to **Operations** and request closure only when the gate allows it.

**Expected:** first closure is denied; failed or stale proof does not restore the bay; fresh post-repair evidence plus exact human approval permits a later `CLOSED` state and `AVAILABLE` simulated bay. If the gate remains blocked, review the listed reason instead of forcing closure.

## 3. Show duplicate handling and Driver alternatives

Before closing `INC-1001` in a fresh generation, choose **Operations → New Fault Report → Duplicate of INC-1001**, then submit the preset synthetic report. Repeated overlapping reports should link to the existing open incident within the duplicate window rather than create a second active case. The simulator independently exercises duplicate submission for `INC-1002` and checks the incident count.

In **Driver**, select an origin station and inspect fresh eligible alternatives. The origin, down or evidence-ineligible bays, insufficient ready stock and outdated evidence do not become recommendations. Distances and times are synthetic estimates, not live routes or reservations. Ops may apply a `STALE` fixture in Station Health Overview to observe a freshness warning. Do not infer real station health from a synthetic status.

Click **Verify Hash Chain** in Operations to review the full audit status, which checks hash integrity and semantic state replay. The API also exposes `/api/audit/verify`. A read-model or availability badge is not permission to close an incident.

## 4. Automated verification and isolated output

From the repository root, run:

```bash
STATIONPULSE_LLM_PROVIDER=none npm test
STATIONPULSE_LLM_PROVIDER=none npm run simulate
RESULT_FILE="$(mktemp "${TMPDIR:-/tmp}/stationpulse-result.XXXXXX")"
STATIONPULSE_LLM_PROVIDER=none node --disable-warning=ExperimentalWarning scripts/simulate.js --json > "$RESULT_FILE"
node -e 'const r=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); if(r.ok!==true || r.audit_chain?.valid!==true || r.audit_chain?.semantic_history?.valid!==true) process.exit(1); console.log("Simulation and both audit checks passed");' "$RESULT_FILE"
printf "Result: %s\n" "$RESULT_FILE"
```

The simulator uses an isolated temporary database and a loopback server; it never uses the database selected for the browser demo. `--json` produces a machine-readable report. The result records the simulated guided closure, draft escalation and assignment, failed/stale closure denial and recovery, duplicate link, and audit status. Timings are elapsed local simulation measurements, not real station restoration times. Review the resulting file; it contains only synthetic outcomes and generated IDs.

For optional browser verification, point to an already installed Chromium or Chrome executable:

```bash
CHROMIUM_BIN="/path/to/chromium" node scripts/verify-role-ui.mjs
```

This opens isolated fixtures and an ephemeral local browser, exercises the role-specific workflow and guard behavior, and prints its viewport evidence directory. No browser installation or external provider is required. The [interface evidence](INTERFACE-VERIFICATION.md) documents prior measured role/viewport and accessibility observations, not native-device or complete WCAG certification.

## 5. Reset and recover the demo without deleting prior history

The Operations **New simulation** control requires explicit confirmation, creates a separate seeded sibling directory, verifies the new generation and keeps the previous database and audit chain. No in-place deletion or reseeding occurs. The server switches to the new generation for the current process; the original environment variable still references the original path, so record the displayed generation ID. Shut down gracefully using Ctrl+C before restarting and point `STATIONPULSE_DB_PATH` to the new generation's `stationpulse.db` if you want to resume it. Alternatively, repeat the fresh-directory command in section 1 to start an entirely isolated demonstration.

Do not delete database files, WAL or SHM files, rewrite audit rows, or attempt to repair a corrupted history manually. Keep prior generations for review. The CLI reset creates a new sibling generation without even opening the old database. It does not declare the old chain valid. To use it, stop your prior demo gracefully, then run:

```bash
npm --silent run reset
```

The JSON report includes the absolute new `db_path`, `previous_db_exists`, `previous_audit_status` (`not_opened` or `not_present`), `history_preserved: true`, and the new verified `audit_head_hash`. Copy the reported `db_path` into this command, replacing the placeholder:

```bash
STATIONPULSE_DB_PATH="/path/from/reset/stationpulse.db" STATIONPULSE_LLM_PROVIDER=none npm start
```

The old file is never used as the new generation. Restarting or resetting an owned generation keeps new generations as siblings in its canonical family instead of nesting fresh generations inside the currently selected database directory. Retained owned legacy nested generations count toward the same bounded limit of 16; the 17th is rejected without deleting or pruning history. The directory count and allocation are not globally atomic across independent server processes, so give each independent experiment its own storage family. Rerunning `npm run seed` on a valid populated generation skips rather than appends duplicate fixtures. Both CLI seed and server startup inspect an existing database read-only first. An unrelated, empty-unowned, partial or aliased file is refused before schema writes. A valid populated generation is skipped without rewriting it; if its audit or required seed anchors are invalid, preserve it and create a new generation instead. A failure initializing a newly allocated generation may leave its new directory for inspection; the prior generation is never deleted or opened by CLI reset.

## Troubleshooting

| Symptom | Safe next action |
|---|---|
| Demo guide unavailable or external provider configured | Inspect the displayed offline and audit status. Start a separate local offline process with a free port; do not bypass the API guard. |
| Configuration check fails | Use the [configuration guide](configuration.md), correct the indicated setting without printing credentials, and rerun preflight. |
| SQLite APIs missing or startup fails on old Node | Check `node --version` and use Node 22.16.0+ (current Node 22 or 24). |
| Address already in use | Stop your own prior demo process, or choose another loopback `PORT` and adjust browser/API URLs. Do not bind publicly. |
| `ready` is false or audit is invalid | Preserve the old database for diagnosis; start a new isolated generation. Do not bypass validation. |
| No permitted Partner checks | Refresh the correct incident and exact bay's synthetic observation. A safety lock or stale/invalid evidence intentionally prevents action. |
| Closure is disabled or HTTP 409 | Inspect the latest verification ID, expiry, repair ordering, lock, scope and current human confirmation. Do not bypass the gate. |
| HTTP 429/503 or uncertain mutation outcome | Wait as indicated by `Retry-After` and inspect current state. Do not repeatedly submit new operation keys for an uncertain write. |
| Reset fails because generation path is busy/unowned | Keep the existing database, stop your own demo process gracefully and start a separate fresh directory. |
| Browser smoke unavailable | The browser check is optional; retain unit/API/simulation evidence and report browser verification as unperformed. |

## Explicit limitations

This is a local synthetic prototype: no physical station integration, real user authentication, dispatch gateway, external storage anchoring, distributed queue or production capacity guarantee. Seed examples are not field measurements. An incident marked `CLOSED` means the simulated gates passed, not that actual hardware is safe. See the [scale design](scale-design.md), the [measured capacity experiment](capacity-evidence.json), and the [REST contract](CONTRACT.md) for boundaries and API details.

For screenshots and measured browser and regression evidence, see [Reproducible simulation verification](DEMO-VERIFICATION.md#guided-demo-and-configuration-extension).
