export const CLOSURE_PREDICATES = [
  'verification_present','verification_passed','verification_fresh','verification_newer_than_repair',
  'no_safety_lock','state_ready_to_close','human_confirmation_approved',
];

export function routeGuard(ctx) {
  let generation=0;
  return {
    next() { return ++generation; },
    current(ticket) { return ticket===generation && (typeof ctx.isCurrent!=='function'||ctx.isCurrent()); },
  };
}

export const simulated = value => value===true || value===1;
export const latestHandoff = bundle => (bundle?.handoffs || []).find(row=>row.id===bundle?.incident?.active_handoff_id) || null;

export function scopedTelemetryFresh(bundle, now=Date.now()) {
  const inc=bundle?.incident;
  if(!inc || !simulated(bundle.station?.is_simulated) || !Array.isArray(inc.affected_bay_ids) || !inc.affected_bay_ids.length || !Array.isArray(bundle.telemetry)) return false;
  return inc.affected_bay_ids.every(bay=>{
    const sample=bundle.telemetry.find(row=>row.station_id===inc.station_id&&row.bay_code===bay);
    if(!sample||sample.fresh!==true||!simulated(sample.is_simulated)||typeof sample.observed_at!=='string')return false;
    const observed=Date.parse(sample.observed_at);
    return Number.isFinite(observed)&&new Date(observed).toISOString()===sample.observed_at&&now-observed>=-60000&&now-observed<=600000;
  });
}

export function recommendedChecks(bundle) {
  const inc=bundle?.incident;
  if(!inc||!Array.isArray(inc.recommended_check_ids)) return [];
  const ids=new Set(inc.recommended_check_ids);
  return (bundle.approved_checks || []).filter(check=>ids.has(check.id)&&check.recommended===true&&check.matches_category===true);
}

export function deriveViewPolicy(bundle,role,now=Date.now(),authenticatedUser=null) {
  const inc=bundle?.incident||{};
  const transitions=Array.isArray(bundle?.allowed_transitions)?bundle.allowed_transitions:[];
  const verified=bundle?.verification_checks?.[0] || null;
  const exactId=verified?.id && bundle?.verification_gate?.latest_check?.id===verified.id && bundle?.closure_gate?.latest_check?.id===verified.id ? verified.id : null;
  const handoff=latestHandoff(bundle);
  const active=Boolean(inc.id)&&inc.state!=='CLOSED';
  const mutationsAllowed=active&&bundle?.guided_check_gate?.audit_valid===true;
  const isPartner=role==='partner', isOps=role==='ops', isTech=role==='tech';
  const hasAssignment=Boolean(handoff?.assigned_tech_name && ['ASSIGNED','IN_PROGRESS'].includes(handoff.status));
  const assigned=hasAssignment&&(!isTech||!authenticatedUser||(authenticatedUser.role==='technician'&&handoff.assigned_tech_name===authenticatedUser.username));
  const checkList=recommendedChecks(bundle);
  const scopedFresh=scopedTelemetryFresh(bundle,now);
  const observed=Date.parse(verified?.observed_at);
  const expires=Date.parse(verified?.expires_at);
  const proofFresh=Number.isFinite(observed)&&Number.isFinite(expires)&&new Date(observed).toISOString()===verified.observed_at&&new Date(expires).toISOString()===verified.expires_at&&now-observed>=-60000&&now-observed<=900000&&expires>=now;
  const humanRole=isOps||isPartner||isTech&&assigned;
  const canReview=mutationsAllowed&&humanRole&&inc.state==='VERIFIED'&&Boolean(exactId);
  const reviewed=bundle?.closure_gate?.latest_confirmation;
  const exactApproval=reviewed?.verification_check_id===exactId&&reviewed?.decision==='APPROVE'&&simulated(reviewed?.attestation);
  const canApprove=Boolean(canReview&&proofFresh&&bundle?.verification_gate?.allowed===true&&bundle?.verification_gate?.is_fresh===true);
  return {
    role:isTech?'technician':role,
    active,mutationsAllowed,handoff,hasAssignment,assigned,scopedFresh,checkList,exactId,canReview,canApprove,
    canInfo:mutationsAllowed&&isPartner,
    canCheck:mutationsAllowed&&isPartner&&!inc.safety_locked&&inc.state==='GUIDED_CHECKS'&&scopedFresh&&bundle?.guided_check_gate?.allowed===true&&checkList.length>0,
    canAssign:mutationsAllowed&&isOps&&inc.state==='ESCALATED'&&handoff?.status==='DRAFT',
    canStartRepair:mutationsAllowed&&isTech&&assigned&&['TECH_ASSIGNED','AWAITING_REPAIR'].includes(inc.state)&&transitions.includes('IN_REPAIR'),
    canRepair:mutationsAllowed&&isTech&&assigned&&['IN_REPAIR','AWAITING_REPAIR','VERIFYING'].includes(inc.state),
    canVerify:mutationsAllowed&&inc.state==='VERIFYING'&&((isPartner&&!inc.safety_locked&&!handoff)||(isTech&&assigned)),
    canForceVerify:mutationsAllowed&&bundle?.demo_mode===true&&inc.state==='VERIFYING'&&((isPartner&&!inc.safety_locked&&!handoff)||(isTech&&assigned)),
    canEscalate:mutationsAllowed&&isOps&&transitions.includes('ESCALATED'),
    canClose:Boolean(mutationsAllowed&&isOps&&inc.state==='VERIFIED'&&exactId&&exactApproval&&proofFresh&&bundle?.closure_gate?.allowed===true&&CLOSURE_PREDICATES.every(key=>bundle.closure_gate.checks?.[key]===true)),
  };
}

export function splitAlternatives(result, originId) {
  const available=Array.isArray(result?.fresh_alternatives) ? result.fresh_alternatives : Array.isArray(result?.alternatives)?result.alternatives:[];
  const excluded=Array.isArray(result?.stale_stations)?result.stale_stations:[];
  const fresh=[], other=[], seen=new Set(),availableSet=new Set(available);
  for(const item of [...available,...excluded]){
    const id=item?.station_id;
    if(typeof id!=='string'||!id||id===originId||seen.has(id))continue;
    seen.add(id);
    const eligible=availableSet.has(item)&&item.recommended===true&&item.telemetry_fresh===true&&simulated(item.is_simulated)&&['ONLINE','DEGRADED','PARTIAL'].includes(item.status)&&Number.isFinite(item.available_bays_count)&&item.available_bays_count>0&&Number.isFinite(item.ready_batteries_count)&&item.ready_batteries_count>0;
    (eligible?fresh:other).push(item);
  }
  return {fresh,other};
}

export function setFormBusy(form,busy) {
  if(!form)return;
  form.setAttribute('aria-busy',String(busy));
  for(const control of form.querySelectorAll('button[type="submit"]')) control.disabled=busy;
}
