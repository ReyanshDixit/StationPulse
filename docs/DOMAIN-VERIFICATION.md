# Domain core verification

Local baseline `81e530d` (review contract). Scope: state transition and audit integrity, external safety, technical verification, closure and domain-boundary tests. All fixtures are simulated; no equipment, provider, external data, publish, submit or deployment. Original numeric gate defaults and v1 SHA-256 computation unchanged. Existing data never rewritten; new seed generation corrects an illegal historic edge. Existing old history with illegal edges now blocks mutation and must remain preserved; v2 migration remains deferred and requires owner approval.

## Implemented

- Database guards for illegal transitions, CLOSED edits/deletes and replacement, unauthorized closure/lock release and bay restoration; transactional closure rechecks current evidence and overlapping active incidents, rolls back if restoration or audit postcondition fails.
- Append-only triggers reject UPDATE/DELETE/REPLACE, invalid predecessor/hash and non-tail sequence; independent semantic replay distinguishes legal history from byte integrity. Preserve existing v1 hash algorithm. Separate semantic + hash status returned by audit API.
- Strict numeric/timestamp/scope/freshness and completion ordering; latest recorded verification wins; later critical telemetry invalidates proof; exact confirmation ID prevents stale approval; active lock requires assigned simulated technician completion after latest lock and fresh scoped passing check.
- Reject forged caller restore flag, wrong station/bay evidence, safety-locked or out-of-scope guided checks, inherited properties, hazardous overlapping duplicates; enforce transaction boundaries and stale triage-snapshot detection. No actual hardware action or automatic technician dispatch.
- Explicit demo FORCE modes require simulated human actor context. Existing UI and simulation callers now send the verification ID they reviewed. HTTP and CLI in-place reset refuse instead of deleting a prior audit generation; start with a fresh DB path. Full role UI/reset UX belongs to later integration.

## Actual evidence

- `STATIONPULSE_LLM_PROVIDER=none OPENAI_API_KEY= GEMINI_API_KEY= npm test`: exit 0, **49/49** pass, 0 skips, original 29 updated only where required by stricter contract plus 20 focused regression cases in `test/domain-hardening.test.js`.
- `STATIONPULSE_LLM_PROVIDER=none OPENAI_API_KEY= GEMINI_API_KEY= npm run simulate`: exit 0, all seeded demo workflows plus duplicate, 37 hash-linked events and four incident semantic histories valid.
- `find src public/js scripts test -name '*.js' -print0 | xargs -0 -n1 node --check`, `git diff --check`: exit 0; syntax checks are not a typecheck or full linter. No dependencies added.
- Focused cases assert every state pair, direct invalid state/lock/bay update, tamper and replacement, legal-history mismatch, strict input/near-threshold numbers and timestamps, hazard before check, newer unsafe telemetry after confirmation, hazardous dedup both GUIDED_CHECKS and VERIFIED, scope mismatch even in VERIFYING, stale/latest check, post-lock assigned technician proof, atomic rollback, overlapping active incident, blocked in-place reset and tool log invalid references.

## Pending boundaries

The domain evidence is local and synthetic, not production readiness. User role identity remains simulated. No audit hash migration or external anchor. Full seven-tool output-schema enforcement, response/log bounds, strict operation identity and independent provider fallback evaluation are next orchestration work (A10-A13); new API readiness/rate limit/HTTP body behavior and intentional safe-generation UI remain integration work (A14-A18). The independent Codex re-review of contract documentation ran into account usage limits; the local offline model returned limited contract-review verdicts, not real test evidence or human review. Preserve the original independent reviewer findings. No next phase or publish.

## Independent review and convergence

- Cloud reviewer and critic ran independently on the original audit and identified eight contract corrections. Their second run hit the existing ChatGPT usage limit, so the corrected audit was independently rechecked with separate installed local Qwen3 4B sessions; final contract verdicts PASS (documentation scope only). Audit local main merged at `81e530d` after 29/29 baseline tests and contract assertions; no remote push.
- Domain candidate `bed2ea2`, verifier initially failed due to missing exact test assertions in its limited context; critic questioned whether newer hazard telemetry was scoped. Two additional adversarial regressions on candidate `28e06e1`: unrelated station/bay hazardous telemetry does not invalidate scoped proof, same-station aggregate hazard does; correct-hash negative audit sequence is denied. 49/49 tests passed. Separate local verifier and critic rechecks each returned PASS for the specific objections, with actual exact test assertions and SQL scope helper provided. These are bounded machine reviews, not a full cloud review or independent human sign-off. No runtime assertions attributed to the model itself.
- Ten consecutive full-suite runs on `bed2ea2`: 470 test executions, no failures. Final candidate `28e06e1` adds tests only; recheck and rescan before local merge. Preserve original audit history, no v2 migration and no production or hardware claims.
