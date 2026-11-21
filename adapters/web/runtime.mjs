/** Thin shared host pump. Rust owns tasks, routing, permission and recovery.
 * journal.commit(expectedRevision, result) MUST atomically CAS state + enqueue
 * its effect; claim(id) MUST durably prevent repeated execution across restarts.
 * recordOutcome must retain the completion before state publication, including
 * late/unknown outcomes. An in-memory journal is only a synthetic example.
 */
export function createMemoedRuntime({core,ports,journal,clock:providedClock,onView=()=>{},engine='workflow',clockDomain}) {
 const clock=providedClock??Date.now;
 if(!['workflow','collection','source','source_transfer'].includes(engine))throw new TypeError('INVALID_CORE_ENGINE');
 if(engine!=='workflow'&&typeof providedClock!=='function')throw new TypeError(engine.toUpperCase()+'_MONOTONIC_CLOCK_REQUIRED');
 if(engine!=='workflow'&&(typeof clockDomain!=='string'||!clockDomain))throw new TypeError(engine.toUpperCase()+'_CLOCK_DOMAIN_REQUIRED');
 const invoke=request=>{
  if(engine!=='workflow'){
   request={...request,operation:request.operation.replace(/^runtime_/, engine+'_')};
   delete request.configuration;
   if(!request.operation.endsWith('_withhold_view')&&(engine==='collection'||!request.operation.endsWith('_begin')))request.clockDomain=clockDomain;
  }
  return core(request);
 };
 for(const name of ['commit','claim','recordOutcome','loadOutcome'])if(typeof journal?.[name]!=='function')throw new TypeError('MISSING_JOURNAL_'+name);
 let current=null,serial=Promise.resolve();const operations=new Map();
 const copy=value=>structuredClone(value);
 const queue=action=>{const next=serial.then(action);serial=next.catch(()=>{});return next;};
 const invalidAuthority=()=>{
  if(engine==='source')return {ownerId:'',sourceId:'',rowRevision:0,contentRevision:0,sourceEpoch:0,deleted:true,observedAtMs:clock()};
  if(engine==='source_transfer')return {ownerId:'',scopeDigest:'',consentEpoch:0,sourceVersions:[],sync:false,share:false,cloudAi:false,revoked:true,observedAtMs:clock(),serverSequence:0};
  return engine==='collection'?({ownerId:'',scopeDigest:'',permissionEpoch:0,targets:[],audioAllowed:false,imagesAllowed:false,eventsAllowed:false,observedAtMs:clock(),revoked:true}):({ownerId:'',scopeDigest:'',epoch:0,sourceRevision:0,cloudAi:false,sync:false,share:false,deleted:true,observedAtMs:clock(),leaseGeneration:0,serverSequence:0,sourceVersions:[]});
 };
 async function authority(){try{return await ports.authority();}catch{return invalidAuthority();}}
 async function accept(response,expected,allowUnchanged=false){
  if(!response?.ok)throw Object.assign(new Error(response?.error?.code??'INVALID_CORE_RESPONSE'),{code:response?.error?.code});
  const result=response.result;
  if(!(allowUnchanged&&result.state.revision===expected)&&!await journal.commit(expected,copy(result)))throw new Error('STATE_CAS_CONFLICT');
  current=copy(result);onView(copy(current.view));return copy(current.view);
 }
 async function digestQuery(query){
  if(typeof query!=='string')return null;
  const bytes=new TextEncoder().encode(query);
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))]
   .map(byte=>byte.toString(16).padStart(2,'0')).join('');
 }
 async function registerQuery(state,snapshot,change,retrySequence=true){
  if(typeof ports.registerPttQuery!=='function'||snapshot?.ownerId!==state.spec.ownerId
   ||snapshot.leaseGeneration!==state.spec.lease.generation||!Number.isSafeInteger(snapshot.serverSequence)){
   throw new Error('PTT_QUERY_AUTHORITY_UNAVAILABLE');
  }
  try{
   const receipt=await ports.registerPttQuery({
    runId:state.spec.runId,
    leaseGeneration:state.spec.lease.generation,
    serverSequence:snapshot.serverSequence,
    ...change,
   });
   if(receipt?.queryDigest!==change.queryDigest||!Number.isSafeInteger(receipt.serverSequence)
    ||receipt.serverSequence<snapshot.serverSequence)throw new Error('PTT_QUERY_AUTHORITY_MISMATCH');
   return receipt;
  }catch(error){
   if(error?.code!=='stale_sequence'||!retrySequence)throw error;
   // Re-read once for an unrelated authenticated workspace change. The
   // digest, run and lease are unchanged; no SDK effect has been claimed.
   return registerQuery(state,await authority(),change,false);
  }
 }
 function applyEvent(state,event,snapshot){
  return accept(invoke({
   schemaVersion:1,operation:'runtime_advance',state,expectedRevision:state.revision,nowMs:clock(),authority:snapshot,event,
  }),state.revision,true);
 }
 function awaitingFirstPttPlan(state){
  return engine==='workflow'&&state.pending?.kind==='refresh_authority'&&state.stepIndex===1
   &&state.spec.kind==='ptt_goal'&&state.spec.scope.cloudAi&&state.pttQuery;
 }
 function holdLocalView(result){
  const hidden=invoke({schemaVersion:1,operation:'runtime_withhold_view',state:result.state});
  if(!hidden?.ok)throw new Error(hidden?.error?.code??'INVALID_CORE_RESPONSE');
  current=copy(result);
  current.view=copy(hidden.result);
  onView(copy(current.view));
  return copy(current.view);
 }
 const pttRejectionCodes=new Set(['stale_query','stale_lease','stale_authority','expired','authority_denied']);
 const cleanupPending=state=>['cancel_operation','release_reservation'].includes(state.pending?.kind);
 async function flushPttQuery(){
  while(current.state.pendingPttQuery){
   const state=current.state,change=state.pendingPttQuery;
   const snapshot=await authority();
   let withheld;
   try{
    const receipt=await registerQuery(state,snapshot,change);
    withheld=receipt.withheld===true;
   }catch(error){
    if(!pttRejectionCodes.has(error?.code))throw error;
    withheld=true;
   }
   // A held cleanup may already be claimed by another document. Advance its
   // existing identity first, then settle the idempotent registration.
   if(cleanupPending(state))return;
   await applyEvent(state,{
    type:'ptt_query_registration_settled',queryDigest:change.queryDigest,withheld,
   },snapshot);
  }
 }
 async function advance(event){
  if(!current)throw new Error('RUN_NOT_STARTED');
  const before=current.state;
  if(engine!=='workflow'||event.type!=='ptt_query_edited'){
   const snapshot=await authority();
   if(awaitingFirstPttPlan(before)&&!snapshot?.ownerId&&event.type!=='cancel'){
    throw new Error('PTT_QUERY_AUTHORITY_UNAVAILABLE');
   }
   return applyEvent(before,event,snapshot);
  }

  const pending=before.pending;
  const withhold=pending?.kind==='measure_input'&&operations.has(pending.id);
  await applyEvent(before,{
   ...event,registerWithServer:before.spec.scope.cloudAi,withhold,
  },invalidAuthority());
  if(pending&&current.state.pttQueryDraft===event.query&&current.state.revision!==before.revision){
   operations.get(pending.id)?.abort();
  }
  await flushPttQuery();
  return copy(current.view);
 }
 const api={
  get state(){return copy(current?.state??null);},
  get view(){return copy(current?.view??null);},
  start(spec,configuration){return queue(async()=>{
   if(current)throw new Error('RUN_ALREADY_STARTED');
   return accept(invoke({schemaVersion:1,operation:'runtime_begin',spec,configuration}),0);
  });},
  /** Loading preserves journal ownership. Previously claimed effects are never
   * automatically replayed; the Store port must reconcile an uncertain outbox. */
  restore(runId){return queue(async()=>{
   if(current)throw new Error('RUN_ALREADY_STARTED');
   const loaded=await journal.load(runId);if(!loaded?.state)throw new Error('RUN_NOT_FOUND');
   if(loaded.state.spec?.runId!==runId)throw new Error('RUN_ID_MISMATCH');
   const snapshot=await authority(),expected=loaded.state.revision;
   if(awaitingFirstPttPlan(loaded.state)&&!snapshot?.ownerId)return holdLocalView(loaded);
   return accept(invoke({schemaVersion:1,operation:'runtime_restore',state:loaded.state,expectedRevision:expected,nowMs:clock(),authority:snapshot}),expected,true);
  });},
  async refresh(){
   const paused=await queue(async()=>{
    if(!current)throw new Error('RUN_NOT_STARTED');
    holdLocalView(current);
    const identity=current.state.spec,loaded=await journal.load(identity.runId);
    if(!loaded?.state||loaded.state.spec?.runId!==identity.runId||loaded.state.spec.ownerId!==identity.ownerId)throw new Error('RUN_ID_MISMATCH');
    if(loaded.state.revision<current.state.revision)throw new Error('JOURNAL_REVISION_ROLLBACK');
    const snapshot=await authority(),expected=loaded.state.revision;
    if(awaitingFirstPttPlan(loaded.state)&&!snapshot?.ownerId){
     holdLocalView(loaded);
     return true;
    }
    const active=engine==='collection'||operations.has(loaded.state.pending?.id);
    await accept(invoke({schemaVersion:1,operation:active?'runtime_advance':'runtime_restore',state:loaded.state,expectedRevision:expected,nowMs:clock(),authority:snapshot,...(active?{event:{type:'tick'}}:{})}),expected,true);
    return false;
   });
   return paused?api.view:api.run();
  },
  checkInput(measurement){return queue(async()=>{
   if(!current?.state.pending)throw new Error('RUN_NOT_IN_FLIGHT');
   const snapshot=await authority(),expected=current.state.revision;
   const response=invoke({schemaVersion:1,operation:'runtime_input_admission',state:current.state,expectedRevision:expected,nowMs:clock(),authority:snapshot,measurements:copy(measurement)});
   if(!response?.ok)throw new Error(response?.error?.code??'INVALID_CORE_RESPONSE');
   return copy(response.result);
  });},
  send(event){return queue(()=>advance(copy(event)));},
  async step(){
   const started=await queue(async()=>{
    for(const ref of current?.recoveryEffects??[]){
     if(operations.has(ref.effectId))continue;
     const recorded=await journal.loadOutcome(ref.effectId,ref.kind);
     if(recorded&&ref.acceptedEventTypes.includes(recorded.type)){await advance(copy(recorded));return {recovered:true};}
    }
    if(!current)return null;
    if(!cleanupPending(current.state))await flushPttQuery();
    if(!current.state.pending)return null;
    const pending=current.state.pending;
    if(operations.has(pending.id))return {claimed:false};
    const recorded=await journal.loadOutcome(pending.id,pending.kind);
    if(recorded){await advance(copy(recorded));return {recovered:true};}
    const expected=current.state.revision;
    let snapshot=await authority();
    const state=current.state;
    if(awaitingFirstPttPlan(state)){
     if(!snapshot?.ownerId)throw new Error('PTT_QUERY_AUTHORITY_UNAVAILABLE');
     if(snapshot.ownerId===state.spec.ownerId&&snapshot.cloudAi&&!snapshot.deleted){
      try{
       await registerQuery(state,snapshot,{queryDigest:await digestQuery(state.pttQuery),priorQueryDigest:null});
       snapshot=await authority();
       if(!snapshot?.ownerId)throw new Error('PTT_QUERY_AUTHORITY_UNAVAILABLE');
      }catch(error){
       if(!pttRejectionCodes.has(error?.code))throw error;
       // Registration can lose the race with revoke or expiry. Settle the
       // pending Core effect using the denial before claiming any SDK work.
       snapshot={...(await authority()),deleted:true};
      }
     }
    }
    const prepared=invoke({schemaVersion:1,operation:'runtime_prepare_effect',state:current.state,expectedRevision:expected,nowMs:clock(),authority:snapshot});
    if(!prepared?.ok)throw new Error(prepared?.error?.code??'INVALID_CORE_RESPONSE');
    if(prepared.result.state.revision!==expected)await accept(prepared,expected);
    const effect=prepared.result.effect;if(!effect)return null;
    if(operations.has(effect.id)||!await journal.claim(effect.id,prepared.result.state.revision))return {claimed:false};
    const controller=new AbortController();operations.set(effect.id,controller);
    if(effect.kind==='cancel_operation')operations.get(effect.targetEffectId)?.abort();
    // Start outside the state lock; UI cancellation may advance while I/O waits.
    const completion=Promise.resolve().then(()=>ports.execute(copy(effect),{signal:controller.signal,checkInput:api.checkInput})).then(
      event=>({event}),()=>({event:{type:'effect_failed',effectId:effect.id,error:'unknown'}}));
    return {claimed:true,effect:copy(effect),completion};
   });
   if(started?.recovered)return true;
   if(!started||!started.claimed)return false;
   const {event}=await started.completion;
   await journal.recordOutcome(started.effect,copy(event));
   await queue(async()=>{
    operations.delete(started.effect.id);
    // A late result is retained in the durable journal for reconciliation; it
    // cannot overwrite cancelled/invalidated state or cause another SDK call.
    if(engine==='workflow'&&current?.state.pending?.id!==started.effect.id&&event.type!=='reservation_committed'&&!(event.type==='host_completed'&&current?.state.interruptedHostEffectId===started.effect.id))return;
    await advance(event);
   });
   return true;
  },
  async run(){for(let i=0;i<64;i++){if(!await api.step())return api.view;}throw new Error('HOST_PUMP_LIMIT');},
  async cancel(){await api.send({type:'cancel'});return api.run();}
 };
 return api;
}

/** ContextSet uses the same atomic outbox pump; all acquisition policy is Rust. */
export function createMemoedCollection(options) {
 if(typeof options?.clock!=='function')throw new TypeError('COLLECTION_MONOTONIC_CLOCK_REQUIRED');
 return createMemoedRuntime({...options,engine:'collection'});
}
export function createMemoedSource(options) {
 return createMemoedRuntime({...options,engine:'source'});
}
export function createMemoedTransfer(options) {
 return createMemoedRuntime({...options,engine:'source_transfer'});
}
