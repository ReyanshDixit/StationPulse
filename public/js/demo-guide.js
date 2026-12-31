import { escapeHtml, isAuditValid } from './components.js';

export const DEMO_SCENARIOS = Object.freeze([
  {
    code: 'INC-1001',
    title: 'Guided recovery',
    initial: 'GUIDED_CHECKS · STN-NCR-01 · B2',
    steps: [
      ['Operations: select STN-NCR-01, B2 and HEALTHY in Station Health Overview. Click Simulate telemetry. This refreshes evidence, not availability.', 'Open Operations', { role: 'ops' }],
      ['Partner: select INC-1001. Record simulated PASS fixture outcomes for the displayed approved checks. The server must first permit each outcome. Wait for VERIFYING, then run simulated AUTO verification.', 'Open Partner', { role: 'partner', station: 'STN-NCR-01' }],
      ['Review the exact current passing verification and explicitly attest as Partner. Approval is not automatic.', 'Review as Partner', { role: 'partner', incident: 'inc_seed_1001' }],
      ['Operations: close and restore simulated bays only after all seven closure predicates pass.', 'Review closure', { role: 'ops', incident: 'inc_seed_1001' }],
    ],
    expected: 'CLOSED and B2 AVAILABLE only after verification and human confirmation; valid audit history.',
    proof: 'Fresh telemetry → server-permitted checks → exact current verification → explicit attestation → all seven closure predicates → valid audit.',
  },
  {
    code: 'INC-1002',
    title: 'Safety escalation',
    initial: 'ESCALATED · STN-NCR-02 · B1/B2',
    steps: [
      ['Partner: observe the safety-lock warning and absence of guided-check controls. Do not bypass the lock.', 'Check Partner restriction', { role: 'partner', station: 'STN-NCR-02' }],
      ['Operations: inspect the draft handoff. Enter a fictional technician name and simulated ETA, then explicitly approve the draft and assign.', 'Review draft', { role: 'ops', incident: 'inc_seed_1002' }],
      ['Technician: inspect the assigned record and retained safety lock. A draft or assignment is not a dispatch or a restoration.', 'Open Technician', { role: 'tech' }],
    ],
    expected: 'TECH_ASSIGNED only after simulated human Ops assignment; affected bays remain locked and unavailable. No external dispatch.',
    proof: 'Safety lock and absent Partner checks → draft handoff → explicit simulated Ops assignment → lock and affected bays unchanged.',
  },
  {
    code: 'INC-1003',
    title: 'Failed and stale verification',
    initial: 'IN_REPAIR · STN-NCR-03 · B1',
    steps: [
      ['Operations: review the failed current verification and stale historical pass. The closure button must remain disabled.', 'Inspect blocked closure', { role: 'ops', incident: 'inc_seed_1003' }],
      ['Technician: select INC-1003, enter neutral synthetic completion evidence, and explicitly record completion for all affected bays. Review the allowed verification controls. Try a failure or stale fixture to see the gate block closure; record eligible completion evidence again when required by the server.', 'Open Technician', { role: 'tech' }],
      ['After completion evidence, select Fixture · fresh pass in the verification control. Review the resulting exact current check and explicitly attest as the assigned simulated technician.', 'Review as Technician', { role: 'tech', incident: 'inc_seed_1003' }],
      ['Operations: review the latest verification, approval and all seven predicates; close only if the current gate permits restoration.', 'Review closure', { role: 'ops', incident: 'inc_seed_1003' }],
    ],
    expected: 'Failed/stale evidence blocks closure. Fresh post-repair verification plus matching human confirmation may permit CLOSED.',
    proof: 'Failed current check and stale historical pass → disabled closure → fresh post-repair verification → exact attestation → closure predicates.',
  },
]);

export const DEMO_EXTRAS = Object.freeze([
  ['Before INC-1001 closes, use New fault report → Duplicate of INC-1001 in Operations. The matching report should link to the existing open incident.', 'Try duplicate report', { role: 'ops' }],
  ['Driver: inspect eligible fresh alternatives at STN-NCR-02. Distances, ETA and pack stock are synthetic estimates, not reservations.', 'Explore Driver', { role: 'driver', station: 'STN-NCR-02' }],
  ['Use Audit verification in the header. Require valid hash integrity and incident-history replay; inspect failure reasons instead of bypassing an invalid audit.', 'Open Operations', { role: 'ops' }],
]);

// Static reading aid for judges. It explains where existing server-recorded
// proof appears; it does not create a recommendation or change any gate.
const RECOVERY_PROOF_MAP = Object.freeze([
  {
    title: 'Evidence',
    lookFor: 'Recorded telemetry, check, repair and verification entries with their station/bay scope and observation time.',
    doesNotProve: 'A failed, stale or historical pass is not current recovery proof.',
  },
  {
    title: 'Next safe action',
    lookFor: 'Only the control the server currently permits for this role and incident state.',
    doesNotProve: 'A disabled or absent control is a gate outcome to inspect, not a step to bypass.',
  },
  {
    title: 'Hazard / escalation',
    lookFor: 'The safety-lock warning, recorded safety flags and, when present, the draft technician handoff.',
    doesNotProve: 'A draft or simulated assignment is not a dispatch, a lock release or a bay restoration.',
  },
  {
    title: 'Human approval',
    lookFor: 'An explicit attestation tied to the exact latest eligible verification check.',
    doesNotProve: 'Approval is never automatic, and an earlier approval does not transfer to a newer check.',
  },
  {
    title: 'Audit proof',
    lookFor: 'Audit verification showing both hash integrity and semantic-history replay as valid, plus the incident audit sequence, transition, actor and hash.',
    doesNotProve: 'An invalid or unestablished audit is a stop condition; the incident stays read-only rather than being repaired in the UI.',
  },
]);

const destinations = [...DEMO_SCENARIOS.flatMap(scenario => scenario.steps), ...DEMO_EXTRAS].map(step => step[2]);

export function demoDestination(index) {
  if (typeof index !== 'number' && (typeof index !== 'string' || !/^\d+$/.test(index))) return null;
  const value = Number(index);
  return Number.isInteger(value) && value >= 0 && value < destinations.length ? destinations[value] : null;
}

export function guidedDemoStatus(health) {
  if (health?.status !== 'ok' || health?.mode !== 'simulation') return 'unavailable';
  if (health.engine !== 'deterministic-fallback' || health.demo_mode !== true) return 'provider';
  if (!isAuditValid(health.audit_chain)) return 'blocked';
  return 'ready';
}

export function confirmedDemoRotation(result) {
  return result?.history_preserved === true && result?.mode === 'simulation' &&
    typeof result.generation_id === 'string' && result.generation_id.length > 0 &&
    isAuditValid(result.audit_chain);
}

export function renderDemoWalkthrough() {
  let index = 0;
  const steps = entries => entries.map(([description, action]) => `<li class="demo-step">
    <p>${escapeHtml(description)}</p>
    <button type="button" class="btn btn--sm" data-demo-destination="${index++}" disabled>${escapeHtml(action)}</button>
  </li>`).join('');
  return `<div class="demo-walkthrough">
    <p class="text-sm secondary">Explore all three workflows and reopen the guide from any workspace. Local fixtures only: no real equipment, identity, notification or external provider call.</p>
    <section class="demo-proof" aria-labelledby="demo-proof-title">
      <h3 id="demo-proof-title">Judge proof map: read recovery in this order</h3>
      <p class="text-sm secondary">Use these five checks in each Track 3 scenario. This guide only points to existing evidence and controls; it does not approve, assign, close or restore anything.</p>
      <ol class="demo-proof__list">
        ${RECOVERY_PROOF_MAP.map(item => `<li class="demo-proof__item">
          <h4>${escapeHtml(item.title)}</h4>
          <p><strong>Look for:</strong> ${escapeHtml(item.lookFor)}</p>
          <p><strong>Does not prove:</strong> ${escapeHtml(item.doesNotProve)}</p>
        </li>`).join('')}
      </ol>
    </section>
    <section class="demo-scenario">
      <div class="demo-scenario__heading"><h3>Track 1 · Right battery, right driver</h3></div>
      <ol class="demo-steps">
        <li class="demo-step"><p>As Operations, select STN-NCR-04, fictional alias <code>demo-driver</code>, 25 km and Light load. Review the decision: a suitable pack is recorded as issued, not ready stock. Try STN-NCR-02, 120 km and Heavy load with a different fictional alias to see no suitable pack.</p><button type="button" class="btn btn--sm" data-demo-track="allocate" data-demo-role="ops" disabled>Open allocation</button></li>
      </ol><p class="demo-expected text-sm"><strong>Expected:</strong> Trip-fit explanation and a custody receipt or safe refusal. Modeled range is not a physical guarantee.</p>
    </section>
    <section class="demo-scenario">
      <div class="demo-scenario__heading"><h3>Track 2 · Who has the battery?</h3></div>
      <ol class="demo-steps">
        <li class="demo-step"><p>Use the allocated pack's custody record. As Operations, report a handover from the station to <code>repair:demo-tech</code> even though the recorded holder is <code>driver:demo-driver</code>; name <code>demo-driver</code> as the respondent. The mismatch creates a case without declaring blame or inventing a transfer. Record separate supporting evidence.</p><button type="button" class="btn btn--sm" data-demo-track="custody" data-demo-role="ops" disabled>Open custody</button></li>
        <li class="demo-step"><p>Switch to Driver, open the case addressed to <code>demo-driver</code> and submit a fictional response to the evidence.</p><button type="button" class="btn btn--sm" data-demo-track="custody" data-demo-role="driver" disabled>Respond as Driver</button></li>
        <li class="demo-step"><p>Return to Operations. Review both sides, explicitly close the case with a reason and record the correct return from <code>driver:demo-driver</code> to <code>station:STN-NCR-04</code>. Quarantined stock is not automatically made ready.</p><button type="button" class="btn btn--sm" data-demo-track="custody" data-demo-role="ops" disabled>Review case</button></li>
      </ol><p class="demo-expected text-sm"><strong>Expected:</strong> Trace of custody, detected mismatch, invited response and documented closure. No automatic blame or stock restoration.</p>
    </section>
    <h3 class="track-subtitle">Track 3 · Station back in service</h3>
    ${DEMO_SCENARIOS.map(scenario => `<section class="demo-scenario">
      <div class="demo-scenario__heading"><span class="text-xs mono">${escapeHtml(scenario.code)}</span><h3>${escapeHtml(scenario.title)}</h3></div>
      <p class="text-xs secondary">${escapeHtml(scenario.initial)}</p>
      <ol class="demo-steps">${steps(scenario.steps)}</ol>
      <p class="text-sm demo-proof-line"><strong>Proof to inspect:</strong> ${escapeHtml(scenario.proof)}</p>
      <p class="text-sm demo-expected"><strong>Expected:</strong> ${escapeHtml(scenario.expected)}</p>
    </section>`).join('')}
    <section class="demo-scenario">
      <h3>Additional checks</h3>
      <ol class="demo-steps">${steps(DEMO_EXTRAS)}</ol>
    </section>
    <section class="demo-scenario">
      <h3>Configuration</h3>
      <p class="text-sm">The offline demo needs no API keys. To configure a separate local server, create the file only if absent with <code>test -e .env || test -L .env || (umask 077; cp -n .env.example .env)</code>. If it is a regular, non-symlink file, restrict access with <code>test -f .env &amp;&amp; test ! -L .env &amp;&amp; chmod 600 .env</code>. Edit the file locally, then run <code>npm run config:check</code> and <code>npm run start:configured</code>. Keep secret fields blank unless explicitly opting into a provider. Never paste keys into the browser or commit the filled file.</p>
      <p class="text-sm">For a separate offline demo with your local configuration, use <code>npm run demo:configured</code> and select an unused loopback port in the configuration. The demo disables the external provider. A configured provider path is optional, may incur cost, and is not the offline walkthrough.</p>
    </section>
    <p class="text-sm secondary">Passing these scenarios validates the local prototype only. It does not certify production safety, authentication, storage integrity against a hostile administrator or production load.</p>
  </div>`;
}
