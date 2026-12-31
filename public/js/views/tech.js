import { api } from '../api.js';
import { escapeHtml,formatRelativeTime,freshnessBadge,getAffectedBays,renderErrorBanner,renderLoading,stateBadge,toast } from '../components.js';
import { deriveViewPolicy,routeGuard,setFormBusy } from './view-policy.js';

const TECH_STATES=new Set(['ESCALATED','TECH_ASSIGNED','IN_REPAIR','AWAITING_REPAIR','VERIFYING','VERIFIED']);
const PAGE_SIZE=8, DETAIL_CONCURRENCY=3;
const metric=value=>Number.isFinite(value)?value.toFixed(1):'—';
const priorityText=Object.freeze({P1_SAFETY:"P1 safety",P2_URGENT:"P2 urgent",P3_STANDARD:"P3 standard"});

export async function renderTechView(container,ctx) {
  container.classList.remove('app-main--narrow');
  container.innerHTML=renderLoading('Loading simulated technician queue…');
  const guard=routeGuard(ctx);
  let lastError=null,busy=false,page=0;

  async function loadAndRender() {
    const ticket=guard.next();
    if(!guard.current(ticket))return;
    container.innerHTML=renderLoading('Loading simulated technician queue…');
    try{
      const incidents=await api.getIncidents();
      if(!guard.current(ticket))return;
      const queue=incidents.filter(i=>i.state!=='CLOSED'&&(TECH_STATES.has(i.state)||i.safety_locked));
      const pages=Math.max(1,Math.ceil(queue.length/PAGE_SIZE));
      page=Math.min(page,pages-1);
      const visible=queue.slice(page*PAGE_SIZE,(page+1)*PAGE_SIZE);
      const bundles=[];
      for(let offset=0;offset<visible.length;offset+=DETAIL_CONCURRENCY){
        if(!guard.current(ticket))return;
        bundles.push(...await Promise.all(visible.slice(offset,offset+DETAIL_CONCURRENCY).map(i=>api.getIncident(i.id))));
      }
      if(!guard.current(ticket))return;
      draw(bundles,queue.length,pages,ticket);
    }catch(err){
      if(!guard.current(ticket))return;
      container.innerHTML=`${renderErrorBanner(err,'Technician queue failed to load')}<button type="button" class="btn" id="tech-retry">Retry</button>`;
      container.querySelector('#tech-retry')?.addEventListener('click',loadAndRender);
    }
  }

  function draw(bundles,total,pages,ticket) {
    const cards=bundles.map(bundle=>{
      const inc=bundle.incident,policy=deriveViewPolicy(bundle,'tech',Date.now(),ctx.authenticatedUser),handoff=policy.handoff;
      const priority=handoff?.priority||(inc.safety_locked?'P1_SAFETY':'P2_URGENT');
      const assigned=policy.assigned;
      const latest=bundle.verification_checks?.[0];
      const verification=bundle.verification_gate;
      const scoped=(bundle.telemetry||[]).filter(row=>row.station_id===inc.station_id&&getAffectedBays(inc).includes(row.bay_code));
      const affected=getAffectedBays(inc);
      const telemetry=affected.map(bay=>scoped.find(row=>row.bay_code===bay)).filter(Boolean);
      const stateMessage=!assigned?(policy.hasAssignment?'Assigned to another account. Technician controls are disabled.':'Draft awaiting human Ops assignment. Technician controls are disabled.'):inc.state==='VERIFIED'?'Review the exact latest verification before sign-off; Ops performs final closure.':'Record repair evidence before requesting verification.';
      return `<article class="handoff-card handoff-card--${priority==='P1_SAFETY'?'p1':priority==='P2_URGENT'?'p2':'p3'}" data-inc-card="${escapeHtml(inc.id)}">
        <div class="handoff-head"><div class="stack-sm"><div class="row-gap"><span class="mono fw-700">${escapeHtml(inc.code)}</span>${stateBadge(inc.state)}${inc.severity==='CRITICAL'?'<span class="badge badge--danger">Critical</span>':''}<span class="text-xs muted">${escapeHtml(priorityText[priority]||priority)} · ${escapeHtml(String(inc.severity||'Medium').toLowerCase())} severity</span></div><h2 class="handoff-title">${escapeHtml(inc.title)}</h2><div class="text-xs muted">${escapeHtml(bundle.station?.name||inc.station_id)} · Bays ${escapeHtml(affected.join(', '))}</div></div><button type="button" class="btn btn--sm" data-open-detail="${escapeHtml(inc.id)}">Open detail</button></div>
        <div class="handoff-body stack-md">
          <div class="banner ${assigned?'banner--info':'banner--amber'}" role="status"><div class="banner__content"><strong>${policy.hasAssignment?'Assigned technician: '+escapeHtml(handoff.assigned_tech_name):'Awaiting human Ops'}</strong><div>${escapeHtml(stateMessage)}</div></div></div>
          ${!assigned&&!ctx.authenticatedUser?'<div><button type="button" class="btn btn--sm" data-go-ops>Go to Operations</button></div>':''}
          ${inc.safety_locked?'<div class="banner banner--danger"><div class="banner__content">Safety lock active. No equipment action or automatic dispatch is authorized.</div></div>':''}
          <div class="grid-2">
            <div class="stack-sm"><h3 class="subhead">Scoped telemetry</h3>${telemetry.length?telemetry.map(row=>`<div class="metric-box"><div class="row-between"><strong>Bay ${escapeHtml(row.bay_code)}</strong>${freshnessBadge(row.fresh===true,row.age_minutes)}</div><div class="text-sm">Mains ${metric(row.mains_voltage_v)} V · Output ${metric(row.output_voltage_v)} V / ${metric(row.output_current_a)} A · ${metric(row.pack_temp_c)} °C</div><div class="text-xs muted">${escapeHtml(formatRelativeTime(row.observed_at))}</div></div>`).join(''):'<p class="text-sm muted">No exact affected-bay snapshot.</p>'}${!policy.scopedFresh?'<span class="text-xs muted">Fresh scoped telemetry is not established for every affected bay.</span>':''}</div>
            <div class="stack-sm"><h3 class="subhead">Verification record</h3>${latest?`<div class="banner ${verification?.allowed===true&&verification.is_fresh===true?'banner--emerald':'banner--amber'}"><div class="banner__content"><strong>${escapeHtml(latest.result)} · ${escapeHtml(latest.id)}</strong><div>${freshnessBadge(verification?.is_fresh===true,null)} · ${metric(latest.voltage_v)} V / ${metric(latest.current_a)} A</div><p>${verification?.allowed===true?'Verification gate accepted. Human closure gates still apply.':'Verification gate blocked.'}</p></div></div>`:'<p class="text-sm muted">No verification attempt recorded.</p>'}</div>
          </div>
          ${policy.canStartRepair?`<form class="stack-sm" data-start-repair-form="${escapeHtml(inc.id)}"><h3 class="subhead">Start repair record</h3><label class="form-label">Observation (optional)<input class="input" name="note" maxlength="600" placeholder="Synthetic repair started" /></label><button type="submit" class="btn btn--primary btn--sm">Record repair start</button></form>`:''}
          ${policy.canRepair?`<form class="stack-sm" data-repair-form="${escapeHtml(inc.id)}"><h3 class="subhead">Repair evidence</h3><label class="form-label">Evidence summary<textarea class="textarea" name="summary" required minlength="5" maxlength="1500" placeholder="Describe the simulated repair record"></textarea></label><div class="form-grid"><label class="form-label">Simulated parts (optional)<input class="input" name="parts_replaced" maxlength="300" /></label><label class="form-label">Fixture reference (optional)<input class="input" name="photo_ref" maxlength="200" placeholder="sim://fixture" /></label></div><label class="checkbox-row"><input type="checkbox" name="ready_for_verification" /><span>Record completion for all affected bays and enter verification</span></label><button type="submit" class="btn btn--sm">Save evidence</button></form>`:''}
          ${policy.canVerify?`<form class="stack-sm" data-verify-form="${escapeHtml(inc.id)}"><h3 class="subhead">Verification</h3><label class="form-label">Verification mode<select class="select" name="mode"><option value="AUTO">AUTO · simulated telemetry</option>${policy.canForceVerify?'<option value="FORCE_PASS">Fixture · fresh pass</option><option value="FORCE_FAIL">Fixture · technical failure</option><option value="FORCE_STALE">Fixture · stale result</option>':''}</select></label><label class="form-label">Request note (optional)<input class="input" name="note" maxlength="600" /></label><button type="submit" class="btn btn--primary btn--sm">Run verification</button></form>`:''}
        </div></article>`;
    }).join('');
    container.innerHTML=`<div class="section-stack"><div class="page-header"><div><h1 class="page-title">Technician Queue</h1><p class="page-subtitle">Human-assigned simulated repair cases. No real dispatch or electrical operation.</p></div><div class="page-actions"><span class="panel-meta">${total} cases</span><button type="button" class="btn" id="tech-refresh-btn">Refresh</button></div></div>${lastError?renderErrorBanner(lastError):''}<div class="section-stack">${cards||'<div class="panel"><div class="empty-state">No active simulated repair cases.</div></div>'}</div>${pages>1?`<nav class="row-between" aria-label="Technician queue pages"><button type="button" class="btn btn--sm" id="tech-page-prev"${page===0?' disabled':''}>Previous</button><span class="text-sm muted">Page ${page+1} of ${pages}</span><button type="button" class="btn btn--sm" id="tech-page-next"${page+1>=pages?' disabled':''}>Next</button></nav>`:''}</div>`;

    const byId=new Map(bundles.map(bundle=>[bundle.incident.id,bundle]));
    const action=async(form,fn,message)=>{
      if(busy||!guard.current(ticket))return;busy=true;lastError=null;setFormBusy(form,true);
      container.querySelectorAll('button[type="submit"]').forEach(control=>control.disabled=true);
      try{const res=await fn();toast(typeof message==='function'?message(res):message,{type:'info'});}
      catch(err){lastError=err;}
      finally{busy=false;await loadAndRender();}
    };
    container.querySelector('#tech-page-prev')?.addEventListener('click',()=>{if(!busy&&guard.current(ticket)&&page>0){page--;loadAndRender();}});
    container.querySelector('#tech-page-next')?.addEventListener('click',()=>{if(!busy&&guard.current(ticket)&&page+1<pages){page++;loadAndRender();}});
    container.querySelector('#tech-refresh-btn')?.addEventListener('click',()=>{if(!busy){lastError=null;loadAndRender();}});
    container.querySelectorAll('[data-open-detail]').forEach(btn=>btn.addEventListener('click',()=>ctx.openIncident(btn.dataset.openDetail)));
    container.querySelectorAll('[data-go-ops]').forEach(btn=>btn.addEventListener('click',()=>ctx.navigateRole('ops')));
    function wire(selector,attribute,permit,handler,message) {
      container.querySelectorAll(selector).forEach(form=>form.addEventListener('submit',event=>{
        event.preventDefault();
        const id=form.getAttribute(attribute),bundle=byId.get(id),policy=deriveViewPolicy(bundle,'tech',Date.now(),ctx.authenticatedUser);
        if(!policy[permit]||!policy.handoff?.assigned_tech_name)return;
        const actor={actor_role:'technician',actor_name:ctx.authenticatedUser?.username||policy.handoff.assigned_tech_name};
        action(form,()=>handler(id,actor,new FormData(form)),message);
      }));
    }
    wire('[data-start-repair-form]','data-start-repair-form','canStartRepair',(id,actor,fd)=>api.startRepair(id,{...actor,note:String(fd.get('note')||'').trim()}),'Simulated repair started.');
    wire('[data-repair-form]','data-repair-form','canRepair',(id,actor,fd)=>{
      const parts=String(fd.get('parts_replaced')||'').split(',').map(x=>x.trim()).filter(Boolean);
      return api.recordRepairEvidence(id,{...actor,summary:String(fd.get('summary')||'').trim(),... (parts.length?{parts_replaced:parts}:{}),...(fd.get('photo_ref')?{photo_ref:String(fd.get('photo_ref')).trim()}:{}),ready_for_verification:fd.get('ready_for_verification')==='on'});
    },'Simulated evidence recorded.');
    wire('[data-verify-form]','data-verify-form','canVerify',(id,actor,fd)=>api.runVerification(id,{...actor,mode:fd.get('mode'),note:String(fd.get('note')||'').trim()}),res=>res.gate?.allowed?'Verification accepted; explicit human review remains required.':'Verification recorded; gate blocked.');
  }
  await loadAndRender();
}
