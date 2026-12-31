import { api } from '../api.js';
import { CATEGORY_LABELS,STATE_LABELS,escapeHtml,formatDateTime,formatRelativeTime,freshnessBadge,getAffectedBays,getLikelyCauses,getSafetyFlags,renderErrorBanner,renderLoading,severityBadge,toast,truncHash } from '../components.js';
import { deriveViewPolicy,routeGuard,setFormBusy } from './view-policy.js';

const PREDICATES=[
  ['verification_present','Verification recorded'],['verification_passed','Technical verification passed'],['verification_fresh','Verification fresh'],
  ['verification_newer_than_repair','Verification follows repair evidence'],['no_safety_lock','Safety lock release conditions met'],
  ['state_ready_to_close','Incident is verified'],['human_confirmation_approved','Human confirmation matches current check'],
];
const roleNames={ops:'Operations',partner:'Partner',tech:'Technician',driver:'Driver'};
const measurement=(value,unit)=>Number.isFinite(value)?`${value.toFixed(1)} ${unit}`:'—';
const gateBadge=ok=>`<span class="badge ${ok?'badge--emerald':'badge--danger'}">${ok?'Pass':'Blocked'}</span>`;

export async function renderIncidentDetailView(container,incidentId,ctx) {
  container.classList.remove('app-main--narrow');
  container.innerHTML=renderLoading('Loading incident…');
  const guard=routeGuard(ctx);
  const role=Object.hasOwn(roleNames,ctx.lastRole)?ctx.lastRole:'ops';
  let error=null,busy=false;

  async function loadAndRender() {
    const ticket=guard.next();
    if(!guard.current(ticket))return;
    container.innerHTML=renderLoading('Loading incident…');
    try{
      const bundle=await api.getIncident(incidentId);
      if(!guard.current(ticket))return;
      ctx.refreshAuditBadge?.();
      draw(bundle,ticket);
    }catch(err){
      if(!guard.current(ticket))return;
      container.innerHTML=`<div class="section-stack"><button type="button" class="btn" id="det-back-err">Back to ${roleNames[role]}</button>${renderErrorBanner(err,'Incident could not be loaded')}<button type="button" class="btn" id="det-retry-btn">Retry</button></div>`;
      container.querySelector('#det-back-err')?.addEventListener('click',()=>ctx.navigateRole(role));
      container.querySelector('#det-retry-btn')?.addEventListener('click',loadAndRender);
    }
  }

  function draw(bundle,ticket) {
    const inc=bundle.incident;
    const policy=deriveViewPolicy(bundle,role,Date.now(),ctx.authenticatedUser);
    const closure=bundle.closure_gate||{};
    const verification=bundle.verification_gate||{};
    const latest=bundle.verification_checks?.[0]||null;
    const confirmation=closure.latest_confirmation||null;
    const flags=getSafetyFlags(inc);
    const allowed=bundle.allowed_transitions||[];
    const causes=getLikelyCauses(inc);
    const runs=bundle.agent_runs||[];
    const tools=bundle.tool_invocations||[];
    const audit=bundle.audit_events||[];
    const handoff=policy.handoff;
    const isOps=role==='ops';
    const latestTriage=runs.find(run=>run.stream==='triage');
    const modelTrace=latestTriage?.structured_output?.model_trace;
    const fallbackReason=latestTriage?.structured_output?.provider_fallback_reason;
    const evidenceSteps=Array.isArray(modelTrace?.evidence_steps)&&modelTrace.evidence_steps.length
      ? modelTrace.evidence_steps
      : modelTrace ? [{ref:modelTrace.evidence_ref||'E1',tool:modelTrace.evidence_tool,invocation_id:modelTrace.evidence_invocation_id}] : [];
    const advisoryPanel=isOps&&modelTrace?.advisory_only===true&&latestTriage.engine==='llm-ollama-advisory'
      ? `<section class="panel" aria-label="Local model advisory"><div class="panel-header"><h2 class="panel-title">Model advisory · read-only evidence</h2></div><div class="panel-body stack-sm"><p class="text-sm">Local model ${escapeHtml(modelTrace.model)} completed ${escapeHtml(modelTrace.model_calls)} bounded inference calls. Historical recommendation; deterministic safety gates and human review remain authoritative.</p><dl>${evidenceSteps.map(step=>`<dt class="text-xs muted">Evidence ${escapeHtml(step.ref)}${step.ref===modelTrace.evidence_ref?' · Cited evidence':''}</dt><dd class="mono">${escapeHtml(step.tool)} · ${escapeHtml(step.invocation_id)}</dd>`).join('')}<dt class="text-xs muted">Prioritized hypothesis</dt><dd>${escapeHtml(modelTrace.prioritized_cause)}</dd><dt class="text-xs muted">Prioritized approved check</dt><dd class="mono">${escapeHtml(modelTrace.prioritized_check_id)}</dd></dl></div></section>`
      : isOps&&fallbackReason?`<section class="panel" aria-label="Deterministic advisory fallback"><div class="panel-header"><h2 class="panel-title">Deterministic advisory fallback</h2></div><div class="panel-body"><p class="text-sm">The configured provider did not complete a validated advisory. Local safety and recovery workflow continued.</p><p class="text-xs mono">${escapeHtml(fallbackReason)}</p></div></section>`:'';
    const closed=inc.state==='CLOSED';
    const associated=(bundle.evidence||[]).map(row=>({timestamp:row.created_at,kind:row.type,actor:`${row.actor_name} (${row.actor_role})`,body:row.summary}));
    const recorded=(bundle.check_executions||[]).map(row=>({timestamp:row.observed_at,kind:`CHECK ${row.outcome}`,actor:row.actor_role,body:`${row.check_id}: ${row.outcome}`}));
    const timeline=[...associated,...recorded].sort((a,b)=>Date.parse(b.timestamp)-Date.parse(a.timestamp));
    const boundedHistory=Object.entries(bundle.history_window||{}).filter(([,window])=>window?.truncated===true);
    const historyNotice=boundedHistory.length?`<div class="banner banner--amber" role="status"><div class="banner__content">Showing bounded recent history for ${boundedHistory.map(([name,window])=>`${escapeHtml(name.replaceAll('_',' '))} (${escapeHtml(window.shown??'bounded')} shown)`).join(', ')}. Older records remain stored; this view is not complete.</div></div>`:'';

    const verificationBlock=latest?`<div class="metric-box stack-sm"><strong>Latest recorded check · ${escapeHtml(latest.id)}</strong><div class="row-gap">${gateBadge(verification.allowed===true)}<span>${escapeHtml(latest.result)}</span>${freshnessBadge(verification.is_fresh===true,null)}</div>
      <div class="text-sm">Bays: ${escapeHtml((latest.bay_ids||[]).join(', '))} · ${measurement(latest.voltage_v,'V')} / ${measurement(latest.current_a,'A')} / ${measurement(latest.temp_c,'°C')}</div><div class="text-xs muted">Observed ${escapeHtml(formatDateTime(latest.observed_at))} · Expires ${escapeHtml(formatDateTime(latest.expires_at))}</div></div>`:'<p class="text-sm muted">No verification record yet.</p>';

    const gateBlock=`<section class="panel ${closed||closure.allowed===true?'':'panel--danger'}"><div class="panel-header"><h2 class="panel-title">Closure gate</h2><span class="badge ${closed||closure.allowed===true?'badge--emerald':'badge--danger'}">${closed?'Closed':closure.allowed===true?'Eligible':'Blocked'}</span></div><div class="panel-body stack-md">
      ${closed?'<p class="text-sm">Incident is terminal. No further restoration or mutation is permitted.</p>':`<div class="gate-list">${PREDICATES.map(([key,label])=>`<div class="gate-row ${closure.checks?.[key]===true?'gate-row--pass':'gate-row--fail'}"><span class="gate-row__label">${escapeHtml(label)}</span>${gateBadge(closure.checks?.[key]===true)}</div>`).join('')}</div>`}
      ${!(closed||closure.allowed===true)?`<div class="banner banner--amber"><div class="banner__content">${(closure.reasons||[]).length?`<ul class="banner__list">${closure.reasons.map(r=>`<li>${escapeHtml(r)}</li>`).join('')}</ul>`:'Closure eligibility has not been established.'}</div></div>`:''}
      ${verificationBlock}
      ${isOps&&!closed?`<button type="button" class="btn btn--primary" id="det-attempt-close-btn"${policy.canClose?'':' disabled'}>Close &amp; restore simulated bays</button><p class="text-xs muted">${policy.canClose?'The server rechecks all gates atomically before restoration.':'Closure remains disabled until all gates permit the current check.'}</p>`:!closed?'<p class="text-xs muted">Operations performs final simulated closure after the recorded human review.</p>':''}
      </div></section>`;

    const humanReview=policy.canReview?`<section class="panel"><div class="panel-header"><h2 class="panel-title">Human review</h2></div><div class="panel-body stack-sm"><p class="text-sm secondary">Review this exact recorded check: <strong class="mono">${escapeHtml(policy.exactId)}</strong>.</p>
      ${confirmation?`<p class="text-xs muted">Latest sign-off: ${escapeHtml(confirmation.decision)} · ${escapeHtml(confirmation.role)} · Check ${escapeHtml(confirmation.verification_check_id)}</p>`:''}
      <form id="det-confirm-form" class="stack-sm"><label class="form-label">Reviewer name<input class="input" name="confirmed_by" required minlength="2" maxlength="80" value="${escapeHtml(ctx.authenticatedUser?.username||(role==='tech'?handoff.assigned_tech_name:role==='ops'?'Simulated Ops':'Simulated partner'))}"${role==='tech'||ctx.authenticatedUser?' readonly':''} /></label><label class="form-label">Review note (optional)<input class="input" name="note" maxlength="800" /></label>
      <label class="checkbox-row"><input type="checkbox" name="attestation" /> <span>I reviewed the displayed simulated verification and agree to the restoration evidence.</span></label>
      <div class="btn-group"><button type="submit" name="decision" value="APPROVE" class="btn btn--primary btn--sm" disabled>Approve</button><button type="button" name="decision" value="REJECT" class="btn btn--danger-outline btn--sm">Reject and return to repair</button></div>
      ${!policy.canApprove?'<p class="text-xs muted">Approval blocked: the current verification is invalid, stale or not gate-authorized.</p>':''}
      </form></div></section>`:'';

    const actions=`${policy.canAssign?`<form id="det-assign-form" class="stack-sm"><h3 class="subhead">Assign simulated technician</h3><label class="form-label">${ctx.authenticatedUser?'Technician account username':'Technician name'}<input class="input" name="technician_name" required minlength="2" maxlength="80" placeholder="${ctx.authenticatedUser?'Assigned username':'Simulated technician'}" /></label><label class="form-label">Simulated ETA (minutes)<input class="input" name="eta_minutes" type="number" min="5" max="240" value="20" required /></label><button type="submit" class="btn btn--primary btn--sm">Approve draft and assign</button></form>`:''}
      ${policy.canStartRepair?'<button type="button" class="btn btn--primary" id="det-start-repair-btn">Record simulated repair start</button>':''}
      ${policy.canRepair?`<form id="det-repair-form" class="stack-sm"><h3 class="subhead">Repair evidence</h3><label class="form-label">Evidence summary<textarea class="textarea" name="summary" required minlength="5" maxlength="1500"></textarea></label><label class="checkbox-row"><input type="checkbox" name="ready_for_verification" /> <span>Record completion for all affected bays</span></label><button type="submit" class="btn btn--sm">Save evidence</button></form>`:''}
      ${policy.canVerify?`<form id="det-verify-form" class="stack-sm"><h3 class="subhead">Verification</h3><label class="form-label">Mode<select class="select" name="mode"><option value="AUTO">AUTO · simulated telemetry</option>${policy.canForceVerify?'<option value="FORCE_PASS">Fixture · fresh pass</option><option value="FORCE_FAIL">Fixture · failure</option><option value="FORCE_STALE">Fixture · stale result</option>':''}</select></label><label class="form-label">Request note<input class="input" name="note" maxlength="600" /></label><button type="submit" class="btn btn--primary btn--sm">Run simulated verification</button></form>`:''}
      ${policy.canCheck?`<form id="det-check-form" class="stack-sm"><h3 class="subhead">Approved check outcome</h3><label class="form-label">Check<select class="select" name="check_id">${policy.checkList.map(c=>`<option value="${escapeHtml(c.id)}">${escapeHtml(c.title)}</option>`).join('')}</select></label><label class="form-label">Outcome<select class="select" name="outcome" required><option value="">Choose outcome</option><option value="PASS">Pass</option><option value="FAIL">Fail</option><option value="UNABLE">Unable</option></select></label><label class="form-label">Observation<input class="input" name="note" maxlength="1000" /></label><button type="submit" class="btn btn--sm">Record outcome</button></form>`:''}
      ${policy.canInfo?`<form id="det-info-form" class="stack-sm"><h3 class="subhead">Observation</h3><label class="form-label">Observation<textarea class="textarea" name="notes" required minlength="3" maxlength="1000"></textarea></label><button type="submit" class="btn btn--sm">Submit information</button></form>`:''}
      ${policy.canEscalate?`<form id="det-escalate-form" class="stack-sm"><h3 class="subhead">Request escalation</h3><label class="form-label">Reason<input class="input" name="reason" required minlength="5" maxlength="1000" /></label><label class="checkbox-row"><input type="checkbox" name="safety_flag" /><span>Record a simulated safety hazard</span></label><button type="submit" class="btn btn--sm">Create draft escalation</button></form>`:''}`;

    container.innerHTML=`<div class="section-stack">
      <div class="page-header"><div><div class="row-gap"><button type="button" class="btn btn--sm" id="det-back-btn">Back to ${roleNames[role]}</button><span class="mono">${escapeHtml(inc.code)}</span>${severityBadge(inc.severity)}</div><h1 class="page-title">${escapeHtml(inc.title)}</h1><p class="page-subtitle">${escapeHtml(bundle.station?.name||inc.station_id)} · ${escapeHtml(CATEGORY_LABELS[inc.category]||inc.category)} · Bays ${escapeHtml(getAffectedBays(inc).join(', '))}</p></div><button type="button" class="btn" id="det-refresh-btn">Refresh</button></div>
      ${error?renderErrorBanner(error):''}
      ${policy.active&&!policy.mutationsAllowed?'<div class="banner banner--danger" role="status"><div class="banner__content">Audit integrity not established. This incident is read-only until the server audit passes.</div></div>':''}
      ${inc.safety_locked?'<div class="banner banner--danger" role="status"><div class="banner__content"><strong>Safety lock active.</strong> Guided actions and bay restoration remain blocked until the deterministic release conditions pass. No equipment action is authorized.</div></div>':''}
      ${role==='partner'&&inc.state==='GUIDED_CHECKS'&&!policy.canCheck?'<div class="banner banner--amber" role="status"><div class="banner__content">Current server safety or freshness evidence blocks guided checks. Request simulated human review.</div></div>':''}
      ${historyNotice}
      ${flags.length?`<div class="banner banner--amber"><div class="banner__content"><strong>Recorded safety flags</strong><ul class="banner__list">${flags.map(f=>`<li>${escapeHtml(f.code)}</li>`).join('')}</ul></div></div>`:''}
      <div class="fsm-strip" aria-label="Incident state machine"><span class="fsm-node is-current" aria-current="step">${escapeHtml(STATE_LABELS[inc.state]||inc.state)}</span>${allowed.map(next=>`<span class="fsm-arrow" aria-hidden="true">→</span><span class="fsm-node is-allowed">${escapeHtml(STATE_LABELS[next]||next)}</span>`).join('')}${!allowed.length?'<span class="text-xs muted">Terminal state</span>':''}</div>
      <div class="grid-detail"><div class="section-stack">
        <section class="panel"><div class="panel-header"><h2 class="panel-title">Incident summary</h2><span class="text-xs muted">Hypotheses, not measurements</span></div><div class="panel-body stack-md"><p class="text-sm">${escapeHtml(inc.description)}</p>
          <div><h3 class="subhead">Possible causes</h3>${causes.length?causes.map(c=>`<div class="cause-item"><div class="cause-item__head"><span>${escapeHtml(c.cause)}</span><span class="text-xs muted">${Number.isFinite(c.confidence)?Math.round(c.confidence*100)+'%':'Unknown'}</span></div></div>`).join(''):'<p class="text-sm muted">No causes recorded.</p>'}</div>
          <div><h3 class="subhead">Handoff</h3>${handoff?`<div class="row-gap"><span class="badge badge-status badge--neutral" title="${escapeHtml(handoff.status)}">${escapeHtml(String(handoff.status).replaceAll('_',' ').toLowerCase().replace(/^./,ch=>ch.toUpperCase()))}</span><span>${escapeHtml(handoff.assigned_tech_name||'Awaiting human Ops assignment')}</span></div>`:'<p class="text-sm muted">No active handoff.</p>'}<p class="text-xs muted">All handoffs are simulated; no automatic dispatch.</p></div>
        </div></section>
        ${advisoryPanel}
        <section class="panel"><div class="panel-header"><h2 class="panel-title">Recorded evidence</h2><span class="panel-meta">${timeline.length}</span></div><div class="panel-body"><div class="timeline">${timeline.length?timeline.map(row=>`<div class="timeline-item"><div class="timeline-head"><span class="badge badge--neutral">${escapeHtml(row.kind)}</span><span class="text-xs muted">${escapeHtml(row.actor)} · ${escapeHtml(formatDateTime(row.timestamp))}</span></div><div class="timeline-body">${escapeHtml(row.body)}</div></div>`).join(''):'<p class="text-sm muted">No evidence recorded.</p>'}</div></div></section>
        ${isOps?`<section class="panel"><div class="panel-header"><h2 class="panel-title">Bounded stream and tool history</h2></div><div class="panel-body stack-sm"><h3 class="subhead">Stream runs (${runs.length})</h3>${runs.map(r=>`<div class="row-between"><span>${escapeHtml(r.stream)} · ${escapeHtml(r.engine)}</span><span class="text-xs muted">${escapeHtml(r.safety_verdict?.gate||'REVIEW')}, ${escapeHtml(r.duration_ms??0)}ms</span></div>`).join('')||'<p class="text-xs muted">No stream execution.</p>'}<h3 class="subhead">Tool attempts (${tools.length})</h3>${tools.map(t=>`<div class="row-between"><span class="mono">${escapeHtml(t.tool_name)}</span><span class="text-xs muted">${t.validation_ok===true||t.validation_ok===1?'Recorded success':'Rejected'} · ${escapeHtml(t.duration_ms??0)}ms</span></div>`).join('')||'<p class="text-xs muted">No tool attempts.</p>'}</div></section>`:''}
        <section class="panel"><div class="panel-header"><h2 class="panel-title">Audit events</h2><span class="panel-meta">${audit.length}</span></div><div class="table-wrap audit-scroll" role="region" aria-label="Incident audit events" tabindex="0"><table class="data-table audit-table"><thead><tr><th scope="col">Sequence</th><th scope="col">Event</th><th scope="col">Transition</th><th scope="col">Actor</th><th scope="col">Hash</th></tr></thead><tbody>${audit.map(ev=>`<tr><td>${escapeHtml(ev.seq)}</td><td class="audit-event mono">${escapeHtml(ev.event_type)}</td><td class="audit-transition mono">${escapeHtml(ev.from_state||'—')} → ${escapeHtml(ev.to_state||'—')}</td><td><div class="audit-actor">${escapeHtml(ev.actor_name || ev.actor_role)}</div>${ev.actor_name?`<div class="text-xs muted">${escapeHtml(ev.actor_role)}</div>`:""}</td><td class="audit-hash">${ev.event_hash?`<details class="audit-disclosure"><summary class="audit-hash mono" aria-label="Event hash for audit event ${escapeHtml(ev.seq)}: ${escapeHtml(truncHash(ev.event_hash,12))}">${escapeHtml(truncHash(ev.event_hash,12))}</summary><code class="audit-full">${escapeHtml(ev.event_hash)}</code></details>`:'—'}</td></tr>`).join('')}</tbody></table></div></section>
      </div><div class="section-stack">${gateBlock}${humanReview}
       ${!closed?`<section class="panel"><div class="panel-header"><h2 class="panel-title">${roleNames[role]} actions</h2></div><div class="panel-body stack-md">${actions.trim()?actions:'<p class="text-sm muted">No actions are permitted for this role and state. Use the appropriate simulated workspace.</p>'}</div></section>`:''}
      </div></div>
    </div>`;

    const currentPolicy=()=>deriveViewPolicy(bundle,role,Date.now(),ctx.authenticatedUser);
    const actorName=ctx.authenticatedUser?.username||(role==='tech'?handoff?.assigned_tech_name:role==='partner'?'Simulated partner':'Simulated Ops');
    const actor={actor_role:policy.role,actor_name:actorName};
    const act=async(form,fn,message)=>{
      if(busy||!guard.current(ticket))return;busy=true;error=null;setFormBusy(form,true);
      container.querySelectorAll('button[type="submit"], #det-attempt-close-btn, #det-start-repair-btn, [value="REJECT"]').forEach(control=>control.disabled=true);
      try{const result=await fn();toast(typeof message==='function'?message(result):message,{type:'info'});}
      catch(err){error=err;toast('Action not accepted. Current evidence will be refreshed.',{type:'error'});}
      finally{busy=false;await loadAndRender();}
    };
    container.querySelector('#det-back-btn')?.addEventListener('click',()=>ctx.navigateRole(role));
    container.querySelector('#det-refresh-btn')?.addEventListener('click',()=>{if(!busy){error=null;loadAndRender();}});
    container.querySelector('#det-attempt-close-btn')?.addEventListener('click',()=>{if(currentPolicy().canClose)act(null,()=>api.closeIncident(incidentId,{...actor}),r=>r.incident.state==='CLOSED'?'Incident closed after audited simulated restoration.':'Closure was not completed.');});
    const confirmationForm=container.querySelector('#det-confirm-form');
    confirmationForm?.querySelector('[name="attestation"]')?.addEventListener('change',e=>{confirmationForm.querySelector('[value="APPROVE"]').disabled=!(e.target.checked&&currentPolicy().canApprove);});
    const submitReview=decision=>{
      const fd=new FormData(confirmationForm),p=currentPolicy();
      if(!confirmationForm.reportValidity()||!['APPROVE','REJECT'].includes(decision)||!p.canReview||!p.exactId||decision==='APPROVE'&&(!p.canApprove||fd.get('attestation')!=='on'))return;
      act(confirmationForm,()=>api.confirmClosure(incidentId,{verification_check_id:p.exactId,confirmed_by:ctx.authenticatedUser?.username||String(fd.get('confirmed_by')).trim(),role:p.role,decision,attestation:fd.get('attestation')==='on',note:String(fd.get('note')||'').trim()}),'Human simulated review recorded.');
    };
    confirmationForm?.addEventListener('submit',e=>{e.preventDefault();if(e.submitter?.value==='APPROVE')submitReview('APPROVE');});
    confirmationForm?.querySelector('[value="REJECT"]')?.addEventListener('click',()=>submitReview('REJECT'));
    function wire(id,permit,handler,message) {
      container.querySelector('#'+id)?.addEventListener('submit',e=>{
        e.preventDefault();
        if(!currentPolicy()[permit])return;
        act(e.target,()=>handler(new FormData(e.target)),message);
      });
    }
    wire('det-assign-form','canAssign',fd=>api.assignTech(incidentId,{assigned_by:ctx.authenticatedUser?.username||'Simulated Ops',assigned_by_role:'ops',technician_name:String(fd.get('technician_name')).trim(),eta_minutes:Number(fd.get('eta_minutes'))}),'Simulated handoff assigned.');
    container.querySelector('#det-start-repair-btn')?.addEventListener('click',()=>{if(currentPolicy().canStartRepair)act(null,()=>api.startRepair(incidentId,actor),'Simulated repair started.');});
    wire('det-repair-form','canRepair',fd=>api.recordRepairEvidence(incidentId,{...actor,summary:String(fd.get('summary')).trim(),ready_for_verification:fd.get('ready_for_verification')==='on'}),'Simulated evidence recorded.');
    wire('det-verify-form','canVerify',fd=>api.runVerification(incidentId,{...actor,mode:fd.get('mode'),note:String(fd.get('note')||'').trim()}),r=>r.gate?.allowed?'Verification accepted; human review required.':'Verification recorded; gate remains blocked.');
    wire('det-check-form','canCheck',fd=>api.executeCheck(incidentId,{...actor,check_id:fd.get('check_id'),outcome:fd.get('outcome'),note:String(fd.get('note')||'').trim()}),'Simulated outcome recorded.');
    wire('det-info-form','canInfo',fd=>api.submitInfo(incidentId,{...actor,answers:{notes:String(fd.get('notes')).trim()}}),'Simulated observation recorded.');
    wire('det-escalate-form','canEscalate',fd=>api.escalateIncident(incidentId,{...actor,reason:String(fd.get('reason')).trim(),safety_flag:fd.get('safety_flag')==='on',priority:fd.get('safety_flag')==='on'?'P1_SAFETY':'P2_URGENT'}),'Simulated draft escalation recorded.');
  }
  await loadAndRender();
}
