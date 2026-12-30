import { api } from '../api.js';
import { escapeHtml, freshnessBadge, renderErrorBanner, renderLoading, stationStatusBadge } from '../components.js';
import { routeGuard,splitAlternatives,simulated } from './view-policy.js';

const metric=(value,unit,digits=0)=>Number.isFinite(value)?`${value.toFixed(digits)} ${unit}`:'—';

export async function renderDriverView(container,ctx) {
  container.classList.add('app-main--narrow');
  container.innerHTML=renderLoading('Loading simulated nearby stations…');
  const guard=routeGuard(ctx);
  let originId=ctx.selectedDriverStationId||'STN-NCR-02';

  async function loadAndRender() {
    const ticket=guard.next();
    if(!guard.current(ticket))return;
    container.innerHTML=renderLoading('Loading simulated nearby stations…');
    try {
      const stations=await api.getStations();
      if(!guard.current(ticket))return;
      const origin=stations.find(s=>s.id===originId&&simulated(s.is_simulated))||stations.find(s=>simulated(s.is_simulated));
      if(!origin){container.innerHTML='<div class="panel"><div class="empty-state">No simulated stations are available.</div></div>';return;}
      originId=origin.id;
      ctx.selectedDriverStationId=originId;
      const alternatives=await api.getAlternatives(originId);
      if(!guard.current(ticket))return;
      if(alternatives.origin_station_id!==originId)throw new Error('Station selection changed; refresh to try again.');
      draw(stations.filter(s=>simulated(s.is_simulated)),origin,alternatives);
    }catch(err){
      if(!guard.current(ticket))return;
      container.innerHTML=`${renderErrorBanner(err,'Unable to load simulated swap stations')}<button type="button" class="btn" id="driver-retry">Retry</button>`;
      container.querySelector('#driver-retry')?.addEventListener('click',loadAndRender);
    }
  }

  function draw(stations,origin,result) {
    const {fresh,other}=splitAlternatives(result,origin.id);
    const affected=(origin.bays||[]).filter(b=>b.status!=='AVAILABLE');
    const locked=affected.some(b=>b.status==='LOCKED_SAFETY');
    const originFresh=origin.telemetry_fresh===true&&result.origin_telemetry_fresh===true;
    const statusTitle=locked?'Safety restriction recorded':affected.length?'Reduced simulated capacity':originFresh?'Simulated snapshot available':'Availability unverified';
    const originMessage=affected.length?`Affected bays: ${affected.map(b=>b.bay_code).join(', ')}.`:'No unavailable bays are recorded in the current snapshot.';

    const card=(alt,top=false,eligible=false)=>`<article class="alt-card${top?' alt-card--recommended':eligible?'':' alt-card--stale'}">
      <div class="alt-card__top">
        <div><div class="row-gap"><strong>${escapeHtml(alt.name||alt.station_id)}</strong>${top?'<span class="badge badge--emerald">Top simulated match</span>':''}</div><div class="text-xs muted">${escapeHtml(alt.area||alt.station_id)}</div></div>
        ${stationStatusBadge(alt.status||'UNKNOWN')}
      </div>
      <div class="alt-stats">
        <div><div class="alt-stat__label">Distance estimate</div><div class="alt-stat__val">${metric(alt.distance_km,'km',1)}</div></div>
        <div><div class="alt-stat__label">ETA estimate</div><div class="alt-stat__val">${metric(alt.eta_minutes,'min')}</div></div>
        <div><div class="alt-stat__label">Ready packs</div><div class="alt-stat__val">${escapeHtml(alt.ready_batteries_count??'—')}</div></div>
      </div>
      <div class="row-between">${freshnessBadge(alt.telemetry_fresh===true,alt.telemetry_age_minutes)}<span class="text-xs muted">${escapeHtml(alt.available_bays_count??'—')} eligible bays</span></div>
      <p class="text-sm secondary">${escapeHtml(alt.reason||(eligible?'Simulated inventory and telemetry met the criteria.':'Excluded from recommendation; availability not established.'))}</p>
      <p class="text-xs muted">${eligible?'Estimate only. No real route, reservation or pack allocation.':'Not recommended. No availability guarantee.'}</p>
    </article>`;

    container.innerHTML=`<div class="section-stack">
      <div class="page-header"><div><h1 class="page-title">Nearby Swap Stations</h1><p class="page-subtitle">Compare simulated available bays and ready packs. No live routing or reservations.</p></div><button type="button" class="btn" id="driver-refresh">Refresh</button></div>
      <section class="panel"><div class="panel-body stack-sm"><label class="form-label" for="driver-origin-select">Origin station</label><select class="select" id="driver-origin-select">${stations.map(s=>`<option value="${escapeHtml(s.id)}"${s.id===originId?' selected':''}>${escapeHtml(s.name)} — ${escapeHtml(s.area||s.id)}</option>`).join('')}</select></div></section>
      <div class="banner ${locked?'banner--danger':affected.length||!originFresh?'banner--amber':'banner--emerald'}" role="status"><div class="banner__content"><div class="banner__title">${escapeHtml(origin.name)}: ${escapeHtml(statusTitle)}</div><div>${escapeHtml(originMessage)} ${originFresh?'Snapshot is fresh.':'Telemetry is stale or missing; do not rely on this snapshot.'}</div></div></div>
      <section><h2 class="subhead">Recommended simulated alternatives (${fresh.length})</h2><div class="section-stack">${fresh.length?fresh.map((entry,i)=>card(entry,i===0,true)).join(''):'<div class="panel"><div class="empty-state">No eligible fresh alternatives currently meet the simulated criteria.</div></div>'}</div></section>
      ${other.length?`<section><h2 class="subhead">Excluded stations (${other.length})</h2><div class="section-stack">${other.map(entry=>card(entry)).join('')}</div></section>`:''}
    </div>`;
    container.querySelector('#driver-origin-select')?.addEventListener('change',event=>{originId=event.target.value;ctx.selectedDriverStationId=originId;loadAndRender();});
    container.querySelector('#driver-refresh')?.addEventListener('click',loadAndRender);
  }
  await loadAndRender();
}
