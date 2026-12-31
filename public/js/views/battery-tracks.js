import { api } from '../api.js';
import { escapeHtml, formatDateTime, renderErrorBanner, renderLoading, stationStatusBadge } from '../components.js';
import { routeGuard, simulated } from './view-policy.js';

const ROLES = Object.freeze({ops:'ops', partner:'partner', tech:'technician', driver:'driver'});
const DEMO_NAMES = Object.freeze({ops:'demo-ops', partner:'demo-partner', technician:'demo-tech', driver:'demo-driver'});
const kindLabel = Object.freeze({MISSING:'Missing', DAMAGED:'Damaged', MISMATCH:'Mismatch'});
const resolutionLabel = Object.freeze({FOUND:'Found', DAMAGED_CONFIRMED:'Damage confirmed', MISMATCH_CORRECTED:'Mismatch corrected', UNRESOLVED:'Unresolved'});
const label = (map,value) => Object.hasOwn(map,value) ? map[value] : String(value ?? '—');
const text = value => escapeHtml(String(value ?? '—'));
const displayState = value => String(value ?? 'Unknown').replaceAll('_',' ').toLowerCase().replace(/^./,ch=>ch.toUpperCase());
const stamp = value => value ? text(formatDateTime(value)) : '—';
const roleName = ctx => ctx.authenticatedUser?.role || ROLES[ctx.lastRole] || null;
export function trackActor(ctx) {
  const actor_role=roleName(ctx), actor_name=ctx.authenticatedUser?.username || DEMO_NAMES[actor_role];
  return actor_role && actor_name ? {actor_role,actor_name} : null;
}
export function mayAllocate(role) {return role==='ops'||role==='partner';}
export function casePolicy(record,actor) {
  const staff=Boolean(actor && ['ops','partner','technician'].includes(actor.actor_role));
  const open=record?.status==='OPEN'||record?.status==='RESPONDED';
  return {
    evidence:open&&staff,
    respond:open&&record?.status==='OPEN'&&!record.response&&record.respondent===actor?.actor_name&&Array.isArray(record.evidence)&&record.evidence.length>0,
    close:open&&actor?.actor_role==='ops'&&record.respondent!==actor.actor_name&&Boolean(record.response)&&Array.isArray(record.evidence)&&record.evidence.length>0,
  };
}
export function visibleCustody(data,actor,serverScoped=false) {
  const source={batteries:Array.isArray(data?.batteries)?data.batteries:[],cases:Array.isArray(data?.cases)?data.cases:[],history:Array.isArray(data?.history)?data.history:[],history_truncated:data?.history_truncated===true};
  if(actor?.actor_role!=='driver'||serverScoped)return source;
  const cases=source.cases.filter(item=>item.respondent===actor.actor_name);
  const relevantIds=new Set(cases.map(item=>item.battery_id));
  return {cases,batteries:source.batteries.filter(item=>item.holder==='driver:'+actor.actor_name||relevantIds.has(item.battery_id)),history:source.history.filter(event=>[event.from_holder,event.to_holder].includes('driver:'+actor.actor_name)),history_truncated:source.history_truncated};
}
const option=(value,title,selected=false)=>`<option value="${text(value)}"${selected?' selected':''}>${text(title)}</option>`;
const select=(items,name,selected)=>`<select class="select" name="${text(name)}" required>${items.map(([value,title])=>option(value,title,selected===value)).join('')}</select>`;
const idField=(name,title,placeholder='',value='',required=true)=>`<label class="form-label">${text(title)}<input class="input mono" name="${text(name)}" maxlength="${name.endsWith('_holder')?72:64}" minlength="2" ${required?'required':''} spellcheck="false" autocomplete="off" placeholder="${text(placeholder)}" value="${text(value)}"/></label>`;
const noteField=(title='Observation')=>`<label class="form-label">${text(title)}<textarea class="textarea" name="note" rows="2" required minlength="5" maxlength="280" placeholder="Fictional record only"></textarea></label>`;
const roleButtons=(role)=>`<div class="page-actions"><button type="button" class="btn" data-track-back>Workspace</button>${mayAllocate(role)?'<button type="button" class="btn" data-track-link="allocate">Allocation</button>':''}<button type="button" class="btn" data-track-link="custody">Custody</button></div>`;
function wireLinks(container,ctx){
  container.querySelectorAll('[data-track-link]').forEach(el=>el.addEventListener('click',()=>ctx.isCurrent()&&ctx.openTrack(el.dataset.trackLink)));
  container.querySelector('[data-track-back]')?.addEventListener('click',()=>ctx.isCurrent()&&ctx.navigateRole(ctx.lastRole));
}
function disableForms(container,disabled){
  container.querySelectorAll('form').forEach(form=>{
    form.setAttribute('aria-busy',String(disabled));
    form.querySelectorAll('button[type=submit],input,textarea,select').forEach(control=>control.disabled=disabled);
  });
}
function renderResult(result) {
  if(!result||!['ALLOCATED','NO_MATCH','ALREADY_ASSIGNED'].includes(result.outcome))return renderErrorBanner(new Error('No confirmed allocation decision was returned.'),'Review current custody');
  const allocated=result.outcome==='ALLOCATED';
  const alternativeList=Array.isArray(result.alternatives)&&result.alternatives.length?`<ul class="track-alternatives">${result.alternatives.map(row=>`<li><strong>${text(row.station_name||row.station_id)}</strong><span class="mono">${text(row.estimated_range_km)} km · ${text(row.battery_count)} candidates</span></li>`).join('')}</ul><p class="text-xs secondary">Other stations are estimates, not reservations.</p>`:'';
  return `<section class="panel track-result" data-allocation-outcome="${text(result.outcome)}" aria-live="polite"><div class="panel-body stack-sm"><div class="row-gap"><span class="badge ${allocated?'badge--emerald':'badge--amber'}">${allocated?'Allocated':result.outcome==='NO_MATCH'?'No suitable pack':'Already assigned'}</span>${result.battery_id?`<strong class="mono">${text(result.battery_id)}</strong>`:''}</div><p>${text(result.reason)}</p><div class="track-metrics"><div><span>Trip requested</span><strong>${text(result.required_trip_km)} km</strong></div>${Number.isFinite(result.estimated_range_km)?`<div><span>Modeled usable range</span><strong>${text(result.estimated_range_km)} km</strong></div>`:''}${result.holder?`<div><span>Recorded holder</span><strong class="mono">${text(result.holder)}</strong></div>`:''}</div>${result.custody_event_id?`<p class="text-xs secondary">Custody receipt <code>${text(result.custody_event_id)}</code></p>`:''}${alternativeList}<p class="text-xs secondary">Synthetic trip estimate only. No real battery was issued.</p><button type="button" class="btn" data-track-link="custody">Review custody</button></div></section>`;
}

export async function renderAllocationView(container,ctx) {
  container.classList.add('track-view');
  const actor=trackActor(ctx);
  if(!mayAllocate(actor?.actor_role)){
    container.innerHTML=`<section class="panel panel-body"><h1 class="page-title">Allocation</h1><p>Only Operations or Partner can record a simulated issue.</p>${roleButtons(actor?.actor_role)}</section>`;wireLinks(container,ctx);return;
  }
  container.innerHTML=renderLoading('Loading station inventory…');
  const guard=routeGuard(ctx),ticket=guard.next();
  let stations;
  try{stations=(await api.getStations()).filter(row=>simulated(row.is_simulated));}
  catch(error){if(guard.current(ticket))container.innerHTML=renderErrorBanner(error,'Inventory unavailable');return;}
  if(!guard.current(ticket))return;
  if(!stations.length){container.innerHTML='<section class="panel panel-body"><h1 class="page-title">Allocation</h1><p>No simulated stations available.</p></section>';return;}
  const preferred=stations.some(s=>s.id===ctx.selectedPartnerStationId)?ctx.selectedPartnerStationId:stations[0].id;
  container.innerHTML=`<div class="section-stack"><div class="page-header"><div><h1 class="page-title">Battery allocation</h1><p class="page-subtitle">Match a fictional driver’s trip to available, eligible stock.</p></div></div>
  <div class="track-grid"><section class="panel"><div class="panel-header"><h2 class="panel-title">Trip and station</h2></div><div class="panel-body"><form id="battery-allocation-form" class="stack-md"><label class="form-label">Station${select(stations.map(s=>[s.id,s.name+' · '+s.id]),'station_id',preferred)}</label>${idField('driver_id','Driver alias','e.g. demo-driver',ctx.authenticatedUser?'':'demo-driver')}<div class="form-grid"><label class="form-label">Trip distance (km)<input class="input" type="number" name="trip_km" min="0.1" max="200" step="any" value="15" required/></label><label class="form-label">Load${select([['light','Light'],['standard','Standard'],['heavy','Heavy']],'load','standard')}</label></div><p class="text-sm secondary">Checks simulated range, pack condition and station eligibility. Allocation removes the issued pack from ready inventory and records custody.</p><div><button type="submit" class="btn btn--primary" id="allocate-battery-btn">Check &amp; allocate</button></div></form></div></section><div class="section-stack"><section class="panel panel-body stack-sm"><h2 class="panel-title">Station snapshot</h2><div id="allocation-station"></div><p class="text-xs secondary">Readiness counts are not guarantees. Exact stock eligibility is checked on submit.</p></section><div id="allocation-result" aria-live="polite"></div></div></div></div>`;
  wireLinks(container,ctx);
  const form=container.querySelector('#battery-allocation-form'), result=container.querySelector('#allocation-result'), preview=container.querySelector('#allocation-station');
  let busy=false;
  const renderStation=()=>{const station=stations.find(s=>s.id===form.elements.station_id.value);preview.innerHTML=station?`<div class="row-between"><strong>${text(station.name)}</strong>${stationStatusBadge(station.status)}</div><div class="track-metrics"><div><span>Ready packs</span><strong>${text(station.ready_batteries_count)}</strong></div><div><span>Telemetry</span><strong>${station.telemetry_fresh===true?'Fresh':'Stale'}</strong></div></div>`:'';};
  form.elements.station_id.addEventListener('change',renderStation);renderStation();
  form.addEventListener('submit',async event=>{
    event.preventDefault();if(busy||!guard.current(ticket)||!form.reportValidity())return;
    const payload={...actor,station_id:form.elements.station_id.value,driver_id:form.elements.driver_id.value.trim(),trip_km:Number(form.elements.trip_km.value),load:form.elements.load.value};
    busy=true;disableForms(container,true);result.textContent='Evaluating current stock…';
    try{
      const decision=await api.allocateBattery(payload);if(!guard.current(ticket))return;
      result.innerHTML=renderResult(decision);result.querySelectorAll('[data-track-link]').forEach(el=>el.addEventListener('click',()=>ctx.isCurrent()&&ctx.openTrack(el.dataset.trackLink)));
      if(decision?.outcome==='ALLOCATED'){
        try{const refreshed=await api.getStations();if(guard.current(ticket)){stations=refreshed.filter(row=>simulated(row.is_simulated));renderStation();}}catch{}
      }
      if(guard.current(ticket))ctx.refreshAuditBadge();
    }catch(error){if(guard.current(ticket))result.innerHTML=renderErrorBanner(error,'Allocation not confirmed');}
    finally{busy=false;if(guard.current(ticket))disableForms(container,false);}
  });
}

function custodyBody(data,actor,selectedId){
  const staff=['ops','partner','technician'].includes(actor.actor_role),selected=data.cases.find(record=>record.case_id===selectedId)||data.cases[0];
  const batteryChoices=data.batteries.map(b=>[b.battery_id,b.battery_id+' · '+displayState(b.status)]);
  const defaultRespondent=actor.actor_name.startsWith('demo-')?'demo-driver':'';
  const inventory=data.batteries.map(item=>`<tr><td class="mono">${text(item.battery_id)}</td><td class="mono">${text(item.holder)}</td><td><span class="badge badge-status ${item.open_case_id?'badge--danger':item.status==='READY'?'badge--emerald':'badge--neutral'}">${text(displayState(item.status))}</span></td></tr>`).join('');
  const historyChoices=[['','All visible packs'],...data.batteries.map(b=>[b.battery_id,b.battery_id])];
  return `<div class="section-stack"><div class="page-header"><div><h1 class="page-title">Battery custody</h1><p class="page-subtitle">Record fictional handovers and resolve discrepancies fairly.</p></div></div><div id="custody-status" aria-live="polite"></div>
  <div class="track-grid"><div class="section-stack">
  <section class="panel"><div class="panel-header"><h2 class="panel-title">Current custody</h2><span class="panel-meta">${data.batteries.length} packs</span></div><div class="table-wrap track-inventory" role="region" aria-label="Current custody inventory" tabindex="0"><table class="data-table track-table"><thead><tr><th>Pack</th><th>Holder</th><th>Stock state</th></tr></thead><tbody>${inventory||'<tr><td colspan="3">No relevant packs.</td></tr>'}</tbody></table></div></section>
  <section class="panel"><div class="panel-header"><h2 class="panel-title">Handover history</h2></div><div class="panel-body stack-sm"><label class="form-label">Filter pack${select(historyChoices,'history_battery','').replace(' required','')}</label><div id="custody-history">${renderHistory(data.history,data.history_truncated)}</div></div></section>
  ${staff&&batteryChoices.length?`<section class="panel"><div class="panel-header"><h2 class="panel-title">Record a handover</h2></div><div class="panel-body"><form id="battery-handover-form" class="stack-sm"><label class="form-label">Pack${select(batteryChoices,'battery_id',batteryChoices[0][0])}</label><div class="form-grid">${idField('from_holder','Reported source','driver:demo-driver')}${idField('to_holder','Proposed destination','station:STN-NCR-01')}</div><label class="form-label">Observed condition${select([['OK','OK'],['DAMAGED','Damaged'],['MISSING','Missing']],'condition','OK')}</label>${idField('respondent','Alias to invite if discrepant','e.g. demo-driver',defaultRespondent)}${noteField('Record of observation')}<p class="text-xs secondary">Mismatch, damage or missing stock opens a case. Issue packs through Allocation. Returns do not automatically become ready.</p><div><button type="submit" class="btn btn--primary">Record handover</button></div></form></div></section>
  <section class="panel"><div class="panel-header"><h2 class="panel-title">Report discrepancy</h2></div><div class="panel-body"><form id="battery-case-open-form" class="stack-sm"><label class="form-label">Pack${select(batteryChoices,'battery_id',batteryChoices[0][0])}</label><label class="form-label">Issue${select(Object.entries(kindLabel),'kind','MISSING')}</label>${idField('respondent','Alias to invite','e.g. demo-driver',defaultRespondent)}${noteField('Initial observation')}<div><button type="submit" class="btn btn--primary">Open case</button></div></form></div></section>`:''}
  </div><div class="section-stack"><section class="panel"><div class="panel-header"><h2 class="panel-title">Disputes</h2><span class="panel-meta">${data.cases.length} cases</span></div><div class="panel-body stack-md">${data.cases.length?`<label class="form-label">Case${select(data.cases.map(c=>[c.case_id,c.battery_id+' · '+label(kindLabel,c.kind)+' · '+String(c.status).toLowerCase()+' · '+c.case_id]),'case_id',selected.case_id)}</label><div id="custody-case-detail">${renderCase(selected,actor)}</div>`:'<p class="secondary">No relevant discrepancies recorded.</p>'}</div></section></div></div></div>`;
}
export function renderHistory(events,truncated=false){
  return `<div class="stack-sm">${events.length?`<ol class="track-evidence">${events.map(event=>`<li><strong class="mono">${text(event.battery_id)}</strong><div class="mono text-sm">${text(event.from_holder)} → ${text(event.to_holder)}</div><span class="text-xs secondary">${text(event.actor_name)} · ${text(event.actor_role)} · ${stamp(event.at)}</span></li>`).join('')}</ol>`:'<p class="secondary text-sm">No handovers recorded for this selection.</p>'}${truncated?'<p class="text-xs secondary">Showing a bounded recent history, not the entire ledger.</p>':''}</div>`;
}
export function renderCase(record,actor){
  if(!record)return '';
  const p=casePolicy(record,actor);
  const evidence=Array.isArray(record.evidence)?record.evidence:[];
  return `<div class="stack-md" data-case-status="${text(record.status)}"><div class="row-gap"><span class="badge badge-status ${record.status==='CLOSED'?'badge--neutral':'badge--amber'}">${text(displayState(record.status))}</span><strong class="mono">${text(record.battery_id)}</strong></div><div class="text-xs mono">${text(record.case_id)}</div><dl class="track-record"><dt>Issue</dt><dd>${text(label(kindLabel,record.kind))}</dd><dt>Invited alias</dt><dd>${text(record.respondent)}</dd><dt>Opened</dt><dd>${text(record.opened_by)} · ${stamp(record.opened_at)}</dd></dl>${record.note?`<div class="track-note"><strong>Initial observation</strong><p>${text(record.note)}</p>${record.reported_from&&record.reported_to?`<div class="mono text-xs">Reported: ${text(record.reported_from)} → ${text(record.reported_to)} · ${text(record.condition)}</div>`:''}</div>`:''}<h3 class="track-subtitle">Evidence</h3>${evidence.length?`<ol class="track-evidence">${evidence.map(item=>`<li><strong>${text(item.actor_name)} · ${text(item.actor_role)}</strong><p>${text(item.note)}</p><span class="text-xs secondary">${stamp(item.at)}</span></li>`).join('')}</ol>`:'<p class="secondary text-sm">No supporting evidence added yet.</p>'}
  <h3 class="track-subtitle">Invited response</h3>${record.response?`<div class="track-note"><strong>${text(record.response.actor_name)}</strong><p>${text(record.response.note)}</p><span class="text-xs secondary">${stamp(record.response.at)}</span></div>`:'<p class="secondary text-sm">Awaiting the named respondent. This is not a finding of fault.</p>'}
  ${record.status==='CLOSED'?`<div class="track-note"><strong>Resolution: ${text(label(resolutionLabel,record.resolution))}</strong><p>${text(record.closure_note)}</p><span class="text-xs secondary">Recorded by ${text(record.closed_by)} · ${stamp(record.closed_at)}</span></div>`:''}
  ${p.evidence?`<form id="battery-case-evidence-form" class="stack-sm">${noteField('Supporting evidence')}<button type="submit" class="btn">Add evidence</button></form>`:''}
  ${p.respond?`<form id="battery-case-response-form" class="stack-sm">${noteField('Your response')}<button type="submit" class="btn btn--primary">Respond to case</button></form>`:''}
  ${actor?.actor_role==='ops'&&record.status!=='CLOSED'?`<form id="battery-case-close-form" class="stack-sm"><label class="form-label">Resolution${select(Object.entries(resolutionLabel),'resolution','UNRESOLVED')}</label>${noteField('Decision rationale')}<label class="form-label"><span class="row-gap"><input type="checkbox" name="reviewed" required/> I reviewed the evidence and the named response.</span></label><button type="submit" class="btn btn--primary"${p.close?'':' disabled'}>Close case</button>${p.close?'':record.respondent===actor.actor_name?'<p class="secondary text-xs">The named respondent cannot close their own case. A different Operations account must review it.</p>':'<p class="secondary text-xs">Closure requires supporting evidence and the named response.</p>'}</form>`:''}<p class="text-xs secondary">A case records observations and a human decision; it never automatically assigns fault, changes custody or makes a pack ready.</p></div>`;
}

export async function renderCustodyView(container,ctx){
  container.classList.add('track-view');
  const actor=trackActor(ctx);if(!actor){container.innerHTML=renderErrorBanner(new Error('No workspace identity.'));return;}
  const guard=routeGuard(ctx);let selectedId=null,busy=false;
  async function load(message=''){
    const ticket=guard.next();container.innerHTML=renderLoading('Loading custody and cases…');
    let data;
    try{data=visibleCustody(await api.getBatteryCustody(),actor,Boolean(ctx.authenticatedUser));}
    catch(error){if(guard.current(ticket)){container.innerHTML=renderErrorBanner(error,'Custody unavailable');const btn=document.createElement('button');btn.className='btn';btn.textContent='Retry';btn.addEventListener('click',()=>load());container.append(btn);}return;}
    if(!guard.current(ticket))return;
    if(!data.cases.some(c=>c.case_id===selectedId))selectedId=data.cases[0]?.case_id||null;
    container.innerHTML=custodyBody(data,actor,selectedId);wireLinks(container,ctx);
    const status=container.querySelector('#custody-status');if(message){status.className='track-note';status.textContent=message;}
    const handover=container.querySelector('#battery-handover-form');
    function defaultHolders(){if(!handover)return;const battery=data.batteries.find(b=>b.battery_id===handover.elements.battery_id.value);if(battery){handover.elements.from_holder.value=battery.holder;handover.elements.to_holder.value=battery.holder.startsWith('station:')?'repair:'+(ctx.authenticatedUser?'':DEMO_NAMES.technician):'station:'+battery.station_id;}}
    handover?.elements.battery_id.addEventListener('change',defaultHolders);defaultHolders();
    const historySelect=container.querySelector('select[name=history_battery]');
    historySelect?.addEventListener('change',()=>{
      if(guard.current(ticket))container.querySelector('#custody-history').innerHTML=renderHistory(data.history.filter(event=>!historySelect.value||event.battery_id===historySelect.value),data.history_truncated);
    });
    const caseSelect=container.querySelector('select[name=case_id]');
    const caseActions=()=>{
      const record=data.cases.find(c=>c.case_id===selectedId);if(!record)return;
      container.querySelector('#custody-case-detail').innerHTML=renderCase(record,actor);
      const id=record.case_id;
      wireForm('#battery-case-evidence-form',payload=>api.addBatteryCaseEvidence(id,payload));
      wireForm('#battery-case-response-form',payload=>api.respondBatteryCase(id,payload));
      if(casePolicy(record,actor).close)wireForm('#battery-case-close-form',(payload,form)=>api.closeBatteryCase(id,{...payload,resolution:form.elements.resolution.value}));
    };
    caseSelect?.addEventListener('change',()=>{selectedId=caseSelect.value;caseActions();});
    function wireForm(selector,action,build=form=>({note:form.elements.note.value.trim(),...actor})){
      const form=container.querySelector(selector);if(!form)return;
      form.addEventListener('submit',async event=>{
        event.preventDefault();if(busy||!guard.current(ticket)||!form.reportValidity())return;
        const payload=build(form);busy=true;const controls=[...container.querySelectorAll('form input,form textarea,form select,form button[type=submit],select[name=case_id]')],previous=controls.map(el=>el.disabled);controls.forEach(el=>el.disabled=true);form.setAttribute('aria-busy','true');
        try{
          const response=await action(payload,form);
          if(!guard.current(ticket))return;
          if(!response||!['RECORDED','CASE_OPENED','CASE_UPDATED','CLOSED'].includes(response.outcome))throw Error('No confirmed custody outcome was returned.');
          selectedId=response.case?.case_id||response.case_id||selectedId;
          const resultMessage={RECORDED:'Handover recorded. Current custody refreshed.',CASE_OPENED:'Discrepancy case opened. Review the evidence and invite the named response.',CASE_UPDATED:'Case updated.',CLOSED:'Case closed. No automatic blame or ready-stock change.'}[response.outcome];
          ctx.refreshAuditBadge();await load(resultMessage);
        }catch(error){if(guard.current(ticket)){status.innerHTML=renderErrorBanner(error,'Action not confirmed');controls.forEach((el,index)=>el.disabled=previous[index]);form.setAttribute('aria-busy','false');}}
        finally{busy=false;}
      });
    }
    wireForm('#battery-handover-form',payload=>api.recordBatteryHandover(payload),form=>({...actor,battery_id:form.elements.battery_id.value,from_holder:form.elements.from_holder.value.trim(),to_holder:form.elements.to_holder.value.trim(),condition:form.elements.condition.value,respondent:form.elements.respondent.value.trim(),note:form.elements.note.value.trim()}));
    wireForm('#battery-case-open-form',payload=>api.openBatteryCase(payload),form=>({...actor,battery_id:form.elements.battery_id.value,kind:form.elements.kind.value,respondent:form.elements.respondent.value.trim(),note:form.elements.note.value.trim()}));
    caseActions();
  }
  await load();
}
