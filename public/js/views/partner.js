import { api } from '../api.js';
import { CATEGORY_LABELS,escapeHtml,formatRelativeTime,freshnessBadge,getAffectedBays,renderErrorBanner,renderLoading,renderStationBayTiles,severityBadge,stateBadge,stationStatusBadge,toast } from '../components.js';
import { openNewFaultModal } from './ops.js';
import { deriveViewPolicy,routeGuard,setFormBusy,simulated } from './view-policy.js';

const observation=(value,unit)=>Number.isFinite(value)?`${value.toFixed(1)} ${unit}`:'Unavailable';

export async function renderPartnerView(container,ctx) {
  container.classList.remove('app-main--narrow');
  container.innerHTML=renderLoading('Loading simulated partner workspace…');
  const guard=routeGuard(ctx);
  let selectedStationId=ctx.selectedPartnerStationId||'STN-NCR-01';
  let selectedIncidentId=null;
  let lastError=null;
  let busy=false;

  async function loadAndRender() {
    const ticket=guard.next();
    if(!guard.current(ticket))return;
    container.innerHTML=renderLoading('Loading simulated partner station…');
    try {
      const stations=(await api.getStations()).filter(s=>simulated(s.is_simulated));
      if(!guard.current(ticket))return;
      const station=stations.find(s=>s.id===selectedStationId)||stations[0];
      if(!station){container.innerHTML='<div class="panel"><div class="empty-state">No simulated stations available.</div></div>';return;}
      selectedStationId=station.id;
      ctx.selectedPartnerStationId=station.id;
      const incidents=await api.getIncidents({station_id:station.id});
      if(!guard.current(ticket))return;
      const primary=incidents.find(i=>i.id===selectedIncidentId)||incidents.find(i=>i.state!=='CLOSED')||incidents[0]||null;
      selectedIncidentId=primary?.id || null;
      const bundle=primary?await api.getIncident(primary.id):null;
      if(!guard.current(ticket))return;
      draw(stations,station,incidents,bundle,ticket);
    }catch(err){
      if(!guard.current(ticket))return;
      container.innerHTML=`${renderErrorBanner(err,'Partner workspace failed to load')}<button type="button" class="btn" id="partner-retry">Retry</button>`;
      container.querySelector('#partner-retry')?.addEventListener('click',loadAndRender);
    }
  }

  function draw(stations,station,incidents,bundle,ticket) {
    const inc=bundle?.incident;
    const policy=deriveViewPolicy(bundle,'partner');
    const telemetry=station.latest_telemetry;
    const checks=policy.checkList;
    const latestCheck=new Map((bundle?.check_executions||[]).map(row=>[row.check_id,row]));
    const reportModal=()=>guard.current(ticket)&&openNewFaultModal({stations,defaultStationId:station.id,reporterRole:'partner',authenticatedUser:ctx.authenticatedUser,onCreated:r=>{selectedStationId=r.incident.station_id;selectedIncidentId=r.incident.id;loadAndRender();}});
    const options=stations.map(s=>`<option value="${escapeHtml(s.id)}"${s.id===station.id?' selected':''}>${escapeHtml(s.name)}</option>`).join('');
    const incidentOptions=incidents.map(i=>`<option value="${escapeHtml(i.id)}"${i.id===selectedIncidentId?' selected':''}>${escapeHtml(i.code)} · ${escapeHtml(i.state)} · ${escapeHtml(i.title)}</option>`).join('');

    const checkHtml=policy.canCheck?checks.map(chk=>{
      const last=latestCheck.get(chk.id);
      return `<article class="check-item"><div class="check-item__head"><strong>${escapeHtml(chk.title)}</strong>${last?`<span class="badge ${last.outcome==='PASS'?'badge--emerald':last.outcome==='FAIL'?'badge--danger':'badge--amber'}">${escapeHtml(last.outcome)}</span>`:''}</div>
        <p class="text-xs muted">${escapeHtml(chk.id)} · Record a simulated fixture outcome only.</p>
        <form data-check-form="${escapeHtml(chk.id)}" class="stack-sm">
          <label class="form-label">Simulated outcome <select class="select" name="outcome" required><option value="">Choose outcome</option><option value="PASS">Pass</option><option value="FAIL">Fail</option><option value="UNABLE">Unable</option></select></label>
          <label class="form-label">Observation (optional)<input class="input" name="note" maxlength="1000" type="text" /></label>
          <button type="submit" class="btn btn--sm">Record outcome</button>
        </form></article>`;
    }).join(''):`<div class="banner ${inc?.safety_locked?'banner--danger':'banner--amber'}" role="status"><div class="banner__content">${inc?.safety_locked?'Safety lock active. Guided checks are blocked. Human Ops review is required.':inc?.state==='CLOSED'?'Incident is closed. No further actions are available.':bundle?.guided_check_gate?.safety_lock_required===true?'A new simulated hazard requires review. Guided checks are blocked.':!policy.scopedFresh?'Fresh telemetry for every affected bay is required before recording guided outcomes.':bundle?.guided_check_gate?.allowed!==true?'The current server safety gate does not permit guided outcomes.':'No guided action is permitted in this state.'}</div></div>`;

    container.innerHTML=`<div class="section-stack">
      <div class="page-header"><div><h1 class="page-title">Partner Station</h1><p class="page-subtitle">Record simulated observations and approved test outcomes. This workspace cannot control equipment.</p></div><div class="page-actions"><button type="button" class="btn" id="partner-refresh-btn">Refresh</button><button type="button" class="btn btn--primary" id="partner-report-btn">Report fault</button></div></div>
      ${lastError?renderErrorBanner(lastError):''}
      <section class="panel"><div class="panel-header"><div class="station-heading"><h2 class="panel-title">${escapeHtml(station.name)}</h2><div class="station-card__id">${escapeHtml(station.id)}${station.area?' · '+escapeHtml(station.area):''}</div></div>${stationStatusBadge(station.status)}</div><div class="panel-body stack-md">
      <label class="form-label" for="partner-station-select">Station</label><select class="select" id="partner-station-select">${options}</select>
      <div class="row-gap">${freshnessBadge(station.telemetry_fresh===true,station.telemetry_age_minutes)}<span class="ready-pack"><strong class="mono">${escapeHtml(station.ready_batteries_count??'—')}</strong><span>simulated ready packs</span></span></div>
      <div class="bay-row">${renderStationBayTiles(station.bays||[])}</div>
      ${telemetry?`<p class="text-xs muted">Station snapshot · Bay ${escapeHtml(telemetry.bay_code||'station-wide')} · ${escapeHtml(formatRelativeTime(telemetry.observed_at))}. Not proof for other bays.</p><div class="grid-telemetry">${[['Mains',telemetry.mains_voltage_v,'V'],['Output',telemetry.output_voltage_v,'V'],['Current',telemetry.output_current_a,'A'],['Pack temperature',telemetry.pack_temp_c,'°C']].map(([label,value,unit])=>`<div class="metric-box"><div class="metric-box__label">${label}</div><div class="metric-box__value">${observation(value,unit)}</div></div>`).join('')}</div>`:'<p class="text-sm muted">No simulated telemetry snapshot is available.</p>'}
      </div></section>
      ${inc?`<div class="grid-partner"><div class="section-stack"><section class="panel"><div class="panel-header"><div class="row-gap"><h2 class="panel-title">Incident</h2>${stateBadge(inc.state)}${severityBadge(inc.severity)}</div><button type="button" class="btn btn--sm" id="partner-open-detail">Open detail</button></div><div class="panel-body stack-md">
       <label class="form-label" for="partner-incident-select">Incident at this station</label><select class="select" id="partner-incident-select">${incidentOptions}</select>
       <strong>${escapeHtml(inc.title)}</strong><p class="text-sm secondary">${escapeHtml(inc.description)}</p><div class="text-xs muted">${escapeHtml(CATEGORY_LABELS[inc.category]||inc.category)} · Bays: ${escapeHtml(getAffectedBays(inc).join(', '))}</div>
       <h3 class="subhead">Approved simulated checks</h3><div class="check-list">${checkHtml}</div>
      </div></section></div><div class="section-stack">
        <section class="panel"><div class="panel-header"><h2 class="panel-title">Site observations</h2></div><div class="panel-body stack-md">
        ${policy.canInfo?`<form id="partner-info-form" class="stack-sm"><label class="form-label" for="pi-led">Recorded LED status</label><select id="pi-led" class="select" name="led_color"><option value="">Unknown</option><option value="amber_blink">Amber blinking</option><option value="solid_green">Solid green</option><option value="solid_red">Solid red</option><option value="dark">Dark / off</option></select>
          <label class="form-label" for="pi-bays">Other bays recorded operational?</label><select id="pi-bays" class="select" name="other_bays_working"><option value="">Unknown</option><option value="yes">Yes</option><option value="no">No</option></select>
          <label class="form-label" for="pi-odor">Simulated odor or smoke report</label><select id="pi-odor" class="select" name="burnt_odor_or_smoke"><option value="">Unknown</option><option value="no">None recorded</option><option value="yes - burnt smell observed">Hazard recorded</option></select>
          <label class="form-label" for="pi-notes">Additional simulated observations</label><textarea id="pi-notes" class="textarea" name="notes" maxlength="1000"></textarea><button type="submit" class="btn btn--primary btn--sm">Submit observations</button></form>`:'<p class="text-sm muted">No observation can be accepted in the current server state. Read-only history remains available.</p>'}</div></section>
        <section class="panel"><div class="panel-header"><h2 class="panel-title">Next action</h2></div><div class="panel-body stack-sm">
         ${policy.canVerify?'<button type="button" class="btn btn--primary" id="partner-run-verify">Run simulated AUTO verification</button>':inc.state==='VERIFIED'&&policy.canReview?'<p class="text-sm">Review the exact latest verification in incident detail before confirming.</p>':inc.safety_locked?'<p class="text-sm">Await Ops assignment and simulated technician evidence. Partners cannot release locks or record repair completion.</p>':'<p class="text-sm">Wait for the next permitted workflow action.</p>'}
         <button type="button" class="btn btn--sm" id="partner-goto-detail">Review incident detail</button>
        </div></section>
      </div></div>`:'<div class="panel"><div class="empty-state"><strong>No incidents recorded at this station.</strong><span>Current availability is based only on simulated evidence.</span></div></div>'}
    </div>`;

    const action=async(fn,form,message)=>{
      if(busy||!guard.current(ticket))return;
      busy=true;lastError=null;setFormBusy(form,true);
      container.querySelectorAll('button[type="submit"], #partner-run-verify, #partner-report-btn').forEach(control=>control.disabled=true);
      try{const result=await fn();if(message)toast(typeof message==='function'?message(result):message,{type:'success'});}
      catch(err){lastError=err;}
      finally{busy=false;await loadAndRender();}
    };
    container.querySelector('#partner-refresh-btn')?.addEventListener('click',()=>{if(!busy){lastError=null;loadAndRender();}});
    container.querySelector('#partner-station-select')?.addEventListener('change',e=>{selectedStationId=e.target.value;selectedIncidentId=null;lastError=null;loadAndRender();});
    container.querySelector('#partner-incident-select')?.addEventListener('change',e=>{selectedIncidentId=e.target.value;lastError=null;loadAndRender();});
    container.querySelector('#partner-report-btn')?.addEventListener('click',reportModal);
    if(!inc)return;
    const actor={actor_role:'partner',actor_name:ctx.authenticatedUser?.username||'Simulated partner'};
    const open=()=>ctx.openIncident(inc.id);
    container.querySelector('#partner-open-detail')?.addEventListener('click',open);
    container.querySelector('#partner-goto-detail')?.addEventListener('click',open);
    container.querySelectorAll('[data-check-form]').forEach(form=>form.addEventListener('submit',e=>{
      e.preventDefault();
      if(!deriveViewPolicy(bundle,'partner').canCheck)return;
      const fd=new FormData(form),outcome=fd.get('outcome'),checkId=form.dataset.checkForm;
      if(!['PASS','FAIL','UNABLE'].includes(outcome)||!checks.some(c=>c.id===checkId))return;
      action(()=>api.executeCheck(inc.id,{...actor,check_id:checkId,outcome,note:String(fd.get('note')||'').trim()}),form,'Simulated outcome recorded.');
    }));
    container.querySelector('#partner-info-form')?.addEventListener('submit',e=>{
      e.preventDefault();
      if(!policy.canInfo)return;
      const fd=new FormData(e.target);
      const answers=Object.fromEntries([...fd].map(([key,value])=>[key,String(value).trim()]).filter(([,value])=>value));
      action(()=>api.submitInfo(inc.id,{...actor,answers}),e.target,'Simulated observations recorded.');
    });
    container.querySelector('#partner-run-verify')?.addEventListener('click',()=>{if(policy.canVerify)action(()=>api.runVerification(inc.id,{...actor,mode:'AUTO'}),null,r=>r.gate?.allowed?'Verification accepted. Human review remains required.':'Verification recorded; gate remains blocked.');});
  }
  await loadAndRender();
}
