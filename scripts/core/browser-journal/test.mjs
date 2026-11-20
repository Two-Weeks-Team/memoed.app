// Real browser IndexedDB/WebCrypto integration; no mock database implementation.
import {finishProof,deleteOwnedDatabase} from './completion.mjs';
const result=document.querySelector('#result');
async function verifyContextStore(effect) {
 if(effect.kind!=='store_context')return;
 const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(effect.manifestJson)))].map(x=>x.toString(16).padStart(2,'0')).join('');
 if(digest!==effect.manifestSha256)throw new Error('EXACT_MANIFEST_BYTES_HASH_MISMATCH');
}
document.querySelector('#run').onclick=async()=>{
 result.textContent='Running durable storage checks…';
 const checks=[];const check=(name,value)=>{if(!value)throw new Error(name);checks.push({name,pass:true});};
 const database='memoed-synthetic-proof-'+crypto.randomUUID();let journals=[],connection,report;
 try{
  const {openMemoedJournal}=await import('./indexeddb-journal.mjs');
  const settings={database,ownerId:'synthetic-owner',runId:'synthetic-run'};
  const open=async(extra={})=>{const journal=await openMemoedJournal({...settings,...extra});journals.push(journal);return journal;};
  const data={state:{revision:1,spec:{ownerId:settings.ownerId,runId:settings.runId},pending:{id:'synthetic-run:1',kind:'refresh_authority'}},view:{status:'awaiting_authority'},effect:{id:'synthetic-run:1',kind:'refresh_authority'}};
  let first=await open();check('new journal is empty',await first.load(settings.runId)===null);
  const contenders=await Promise.all(Array.from({length:12},()=>open()));
  const commits=await Promise.all(contenders.map(j=>j.commit(0,data)));
  check('concurrent CAS has exactly one winner',commits.filter(Boolean).length===1);
  const claims=await Promise.all(contenders.map(j=>j.claim('synthetic-run:1',1)));
  check('concurrent durable claim has exactly one winner',claims.filter(Boolean).length===1);
  await first.recordOutcome(data.effect,{type:'authority_refreshed',effectId:data.effect.id,syntheticText:'PRIVATE SYNTHETIC BODY'});
  for(const j of journals)j.close();journals=[];
  first=await open();
  check('reopen preserves exact state and pending outbox',JSON.stringify(await first.load(settings.runId))===JSON.stringify(data));
  check('reopen never reclaims an uncertain effect',await first.claim(data.effect.id,1)===false);
  const outcomes=await first.outcomes();check('reopen preserves original outcome',outcomes.length===1&&outcomes[0].event.syntheticText==='PRIVATE SYNTHETIC BODY');
  check('reopen recovers the exact recorded effect kind', (await first.loadOutcome(data.effect.id,'refresh_authority'))?.syntheticText==='PRIVATE SYNTHETIC BODY');
  check('a different effect kind cannot read the recorded outcome',await first.loadOutcome(data.effect.id,'invoke_sdk')===null);
  const other=await open({ownerId:'other-owner'});check('owners do not read each other',await other.load(settings.runId)===null);
  await other.commit(0,{...data,state:{...data.state,spec:{...data.state.spec,ownerId:'other-owner'}}});
  check('other owner has independent claim namespace',await other.claim(data.effect.id,1)===true);
  const measuring={...data,state:{...data.state,revision:2,pending:{id:'synthetic-run:2',kind:'measure_input'}},effect:{id:'synthetic-run:2',kind:'measure_input'}};
  const reopenedPeer=await open();
  await first.commit(1,measuring);const stale=await reopenedPeer.load(settings.runId);
  const cancelled={...measuring,state:{...measuring.state,revision:3,pending:{id:'synthetic-run:3',kind:'cancel_operation'}},effect:{id:'synthetic-run:3',kind:'cancel_operation'}};
  await first.commit(2,cancelled);
  check('cancelled pending effect cannot claim from an older connection snapshot',await reopenedPeer.claim(stale.effect.id,stale.state.revision)===false);
  check('current revision cannot claim a foreign pending id',await first.claim('synthetic-run:4',3)===false);
  check('current pending effect claims with the matching revision',await first.claim('synthetic-run:3',3)===true);
  await first.recordOutcome(measuring.effect,{type:'input_measured',effectId:measuring.effect.id,measurements:[]});
  await first.recordOutcome(measuring.effect,{type:'input_measured',effectId:measuring.effect.id,measurements:[],admission:{permitted:true}});
  const recovered=await first.loadOutcome(measuring.effect.id,'measure_input');
  check('legacy admission diagnostics cannot mask an authentic recorded event',recovered?.type==='input_measured'&&!Object.hasOwn(recovered,'admission'));
  let rejected=false;try{await first.commit(1,{...data,state:{...data.state,spec:{...data.state.spec,ownerId:'other-owner'}}});}catch{rejected=true;}
  check('foreign owner state rejected',rejected);
  rejected=false;try{await first.claim('foreign-run:1',1);}catch{rejected=true;}
  check('foreign run claim rejected',rejected);
  // A3: one requester key binds one run; a new run for the same Goal cannot commit.
  const keyed=runId=>({state:{revision:1,spec:{ownerId:settings.ownerId,runId,requestKey:'synthetic-goal-key'},pending:{id:runId+':1',kind:'refresh_authority'}},view:{status:'awaiting_authority'},effect:{id:runId+':1',kind:'refresh_authority'}});
  const goalA=await open({runId:'synthetic-goal-a'}),goalB=await open({runId:'synthetic-goal-b'});
  const racers=await Promise.all([goalA.commit(0,keyed('synthetic-goal-a')),goalB.commit(0,keyed('synthetic-goal-b'))]);
  check('concurrent first commits bind one requester key to exactly one run',racers.filter(Boolean).length===1);
  const owner=racers[0]?'synthetic-goal-a':'synthetic-goal-b',loser=racers[0]?goalB:goalA;
  check('the losing run has no state and no fresh budget',await loser.load(racers[0]?'synthetic-goal-b':'synthetic-goal-a')===null);
  check('either run journal resolves the key to the bound run',await goalA.requestRun('synthetic-goal-key')===owner&&await goalB.requestRun('synthetic-goal-key')===owner);
  check('a later commit of the bound run keeps its binding',await (racers[0]?goalA:goalB).commit(1,{...keyed(owner),state:{...keyed(owner).state,revision:2}})===true);
  check('another owner does not see the binding',await (await open({ownerId:'other-owner',runId:'synthetic-goal-c'})).requestRun('synthetic-goal-key')===null);
  // A3: a claimed SDK effect is UNKNOWN only once its claimant's lock is gone.
  const sdk={state:{revision:1,spec:{ownerId:settings.ownerId,runId:'synthetic-sdk'},pending:{id:'synthetic-sdk:1',kind:'invoke_sdk'}},view:{status:'in_flight'},effect:{id:'synthetic-sdk:1',kind:'invoke_sdk'}};
  check('Web Locks are available for claim liveness',typeof navigator.locks?.request==='function');
  const before=await open({runId:'synthetic-sdk'});await before.commit(0,sdk);
  check('the earlier document claims the SDK effect',await before.claim('synthetic-sdk:1',1)===true);
  check('its own live claim is not reported UNKNOWN',await before.loadOutcome('synthetic-sdk:1','invoke_sdk')===null);
  const after=await open({runId:'synthetic-sdk'});
  check('another document never closes a live claim as UNKNOWN',await after.loadOutcome('synthetic-sdk:1','invoke_sdk')===null&&(await after.outcomes()).length===0);
  before.close(); // the claimant ends: its lock is released without an outcome
  const unknown=await after.loadOutcome('synthetic-sdk:1','invoke_sdk');
  check('a later document receives UNKNOWN instead of re-running the interrupted call',unknown?.type==='sdk_failed'&&unknown.error==='unknown'&&unknown.noDispatchVerified===false&&await after.claim('synthetic-sdk:1',1)===false);
  check('UNKNOWN is recorded durably once',JSON.stringify(await (await open({runId:'synthetic-sdk'})).loadOutcome('synthetic-sdk:1','invoke_sdk'))===JSON.stringify(unknown)&&(await after.outcomes()).length===1);
  // Concurrent documents close one interrupted claim with one UNKNOWN.
  const raced={...sdk,state:{...sdk.state,spec:{...sdk.state.spec,runId:'synthetic-race'},pending:{id:'synthetic-race:1',kind:'measure_input'}},effect:{id:'synthetic-race:1',kind:'measure_input'}};
  const claimant=await open({runId:'synthetic-race'});await claimant.commit(0,raced);
  check('the race claimant claims the measurement',await claimant.claim('synthetic-race:1',1)===true);claimant.close();
  const racers2=await Promise.all(Array.from({length:6},()=>open({runId:'synthetic-race'})));
  const answers=await Promise.all(racers2.map(j=>j.loadOutcome('synthetic-race:1','measure_input')));
  const rows=(await racers2[0].outcomes()).filter(o=>o.effect.id==='synthetic-race:1');
  check('concurrent documents record exactly one UNKNOWN',rows.length===1&&rows[0].event.type==='input_measurement_failed'&&rows[0].event.error==='unknown');
  check('every concurrent answer is that UNKNOWN or still pending',answers.some(Boolean)&&answers.every(a=>a===null||JSON.stringify(a)===JSON.stringify(rows[0].event)));
  check('a non-SDK claimed effect is not given a fabricated outcome',await (await open()).loadOutcome('synthetic-run:3','cancel_operation')===null);
  // Inspect only this test's own database to establish ciphertext/tamper evidence.
  const db=await new Promise((resolve,reject)=>{const r=indexedDB.open(database);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
  connection=db;
  const read=(store,key)=>new Promise((resolve,reject)=>{const t=db.transaction(store);const r=t.objectStore(store).get(key);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
  const row=await read('runs',[settings.ownerId,settings.runId]);
  check('stored run is ciphertext, not serialized private state',row.envelope?.ciphertext instanceof ArrayBuffer&&!JSON.stringify(row).includes('awaiting_authority'));
  const key=await read('keys',settings.ownerId);check('AES key is nonextractable',key.extractable===false&&key.algorithm.name==='AES-GCM');
  row.envelope.ciphertext=new Uint8Array(row.envelope.ciphertext).map((v,i)=>i===0?v^1:v).buffer;
  await new Promise((resolve,reject)=>{const t=db.transaction('runs','readwrite');t.objectStore('runs').put(row,[settings.ownerId,settings.runId]);t.oncomplete=resolve;t.onabort=()=>reject(t.error);});
  rejected=false;try{await first.load(settings.runId);}catch{rejected=true;}check('tampered ciphertext is rejected',rejected);
  const binding=await read('requests',[settings.ownerId,'synthetic-goal-key']);
  check('the requester binding is ciphertext bound to its key',binding.envelope?.ciphertext instanceof ArrayBuffer);
  await new Promise((resolve,reject)=>{const t=db.transaction('requests','readwrite');t.objectStore('requests').put({...binding,runId:'synthetic-goal-x'},[settings.ownerId,'synthetic-goal-key']);t.oncomplete=resolve;t.onabort=()=>reject(t.error);});
  rejected=false;try{await first.requestRun('synthetic-goal-key');}catch{rejected=true;}check('a rewritten requester binding is rejected',rejected);
  // The binding's AAD names its key: the same sealed row under another key fails.
  await new Promise((resolve,reject)=>{const t=db.transaction('requests','readwrite');t.objectStore('requests').put(binding,[settings.ownerId,'synthetic-goal-moved']);t.oncomplete=resolve;t.onabort=()=>reject(t.error);});
  rejected=false;try{await first.requestRun('synthetic-goal-moved');}catch{rejected=true;}check('a requester binding moved to another key is rejected',rejected);db.close();
  report={status:'PASS',checks,providerCalls:0,authority:'not tested; local storage only'};
 }catch(error){report={status:'FAIL',error:String(error),checks};}
 report=await finishProof(report,async()=>{connection?.close();for(const j of journals)j.close();await new Promise((resolve,reject)=>{const r=indexedDB.deleteDatabase(database);r.onsuccess=resolve;r.onerror=()=>reject(r.error);r.onblocked=()=>reject(new Error('test cleanup blocked'));});});
 result.textContent=JSON.stringify(report,null,2);
};

async function runtimeFixture(settings,crash=false) {
 const [{openMemoedJournal},{createMemoedRuntime},{createMemoedCore},wasm,fixture]=await Promise.all([
  import('./indexeddb-journal.mjs'),import('./runtime.mjs'),import('./memoed.mjs'),import('./memoed_wasm.js'),fetch('./fixture.json').then(r=>r.json())]);
 await wasm.default();
 const journal=await openMemoedJournal(settings);let calls=0;
 if(crash){const commit=journal.commit;let injected=false;journal.commit=async(expected,next)=>{
  if(!injected&&next.state.ledger.committed===1){injected=true;throw new Error('SIMULATED_PROCESS_EXIT_AFTER_OUTCOME');}
  return commit(expected,next);
 };}
 const spec={...fixture.spec,runId:settings.runId,ownerId:settings.ownerId};
 const ports={authority:async()=>({ownerId:settings.ownerId,scopeDigest:spec.scope.digest,epoch:spec.scope.epoch,sourceRevision:spec.scope.sourceRevision,
  cloudAi:true,sync:false,share:false,deleted:false,observedAtMs:1100,leaseGeneration:1,serverSequence:1,sourceVersions:[]}),
  execute:async effect=>{
   const base={effectId:effect.id};
   switch(effect.kind){
    case 'measure_input':{const r=effect.request;return {type:'input_measured',effectId:effect.id,measurements:[{method:'firebase_cloud_count_tokens',payloadSha256:r.payload.sha256,mediaSha256:null,sdkVersion:r.sdkVersion,modelId:r.modelProfile.cloudModel,modelConfigDigest:r.modelProfile.configDigest,totalTokens:1,startedAtMs:1100,finishedAtMs:1100,completeEnvelope:true,responseSha256:'a'.repeat(64)}]};}
   case 'refresh_authority':return {...base,type:'authority_refreshed'};
    case 'reserve_attempts':return {...base,type:'reservation_committed',receiptId:'synthetic-'+effect.id};
    case 'invoke_sdk':calls++;return {...base,type:'sdk_returned',request:effect.request,provenance:'in_cloud',observedLocal:0,observedCloud:1,verifiedUnused:0,finishReason:'stop',
     rawOutput:JSON.stringify(effect.task==='plan'?{type:'plan',steps:[]}:{type:'explain',claim:{placeId:null,visited:false,sources:[]}}),
     observation:{sdkVersion:'13.3.0',modelId:'gemini-3.5-flash-lite',startedAtMs:effect.request.dispatchedAtMs,finishedAtMs:1100,traceId:effect.id,usage:null}};
    case 'commit_artifact':return {...base,type:'host_completed',success:true,receiptId:'synthetic-commit',records:[]};
    case 'cancel_operation':case 'release_reservation':return {...base,type:'cleanup_finished',success:true};
    default:throw new Error('UNEXPECTED_EFFECT');
   }
  }};
 const runtime=createMemoedRuntime({core:createMemoedCore({process_bytes:wasm.process_bytes}),ports,journal,clock:()=>1100});
 return {runtime,journal,spec,configuration:fixture.configuration,calls:()=>calls};
}
const restartKey='memoed-owned-synthetic-restart-proof';
document.querySelector('#save-crash').onclick=async()=>{
 let h;
 try{
  if(sessionStorage.getItem(restartKey))throw new Error('RESTORE_EXISTING_PROOF_FIRST');
  const settings={database:'memoed-outcome-crash-'+crypto.randomUUID(),ownerId:'synthetic-owner',runId:'synthetic-outcome-crash'};
  h=await runtimeFixture(settings,true);await h.runtime.start(h.spec,h.configuration);
  try{await h.runtime.run();throw new Error('CRASH_NOT_INJECTED');}catch(error){if(error.message!=='SIMULATED_PROCESS_EXIT_AFTER_OUTCOME')throw error;}
  if(h.calls()!==1)throw new Error('EXPECTED_ONE_ORIGINAL_SDK_CALL');
  sessionStorage.setItem(restartKey,JSON.stringify({...settings,recordedOutcomeCrash:true}));
  result.textContent=JSON.stringify({status:'SAVED_OUTCOME_CRASH',syntheticSdkCallsBeforeReload:h.calls(),durableOutcomes:(await h.journal.outcomes()).length,instruction:'Reload then restore; the recorded SDK event must be applied without repeating its call.'},null,2);
 }catch(error){result.textContent=JSON.stringify({status:'FAIL',error:String(error)});}
 finally{h?.journal.close();}
};
document.querySelector('#save').onclick=async()=>{
 let h;
 try{
  if(sessionStorage.getItem(restartKey))throw new Error('RESTORE_EXISTING_PROOF_FIRST');
  const settings={database:'memoed-restart-'+crypto.randomUUID(),ownerId:'synthetic-owner',runId:'synthetic-restart'};
  h=await runtimeFixture(settings);await h.runtime.start(h.spec,h.configuration);await h.runtime.run();
  if(h.runtime.view.status!=='completed'||h.calls()!==2)throw new Error('TASK_DID_NOT_COMPLETE');
  sessionStorage.setItem(restartKey,JSON.stringify(settings));
  result.textContent=JSON.stringify({status:'SAVED',syntheticSdkCalls:h.calls(),instruction:'Reload this page, then Restore after reload.'},null,2);
 }catch(error){result.textContent=JSON.stringify({status:'FAIL',error:String(error)});}
 finally{h?.journal.close();}
};
document.querySelector('#restore').onclick=async()=>{
 result.textContent='Restoring and settling owned cleanup…';
 let h,settings,report;
 try{
  settings=JSON.parse(sessionStorage.getItem(restartKey));if(!settings)throw new Error('NO_OWNED_FIXTURE');
  h=await runtimeFixture(settings);await h.runtime.restore(settings.runId);await h.runtime.run();
  if(h.runtime.view.status!=='completed'||h.calls()!==(settings.recordedOutcomeCrash?1:0)||!h.runtime.view.artifact)throw new Error('RESTART_REPLAY_OR_RESULT_LOSS');
  const outcomes=await h.journal.outcomes();if(outcomes.length!==9)throw new Error('OUTCOMES_LOST');
  report={status:'RESTART_PASS',syntheticSdkCallsAfterReload:h.calls(),durableOutcomes:outcomes.length,providerCalls:0,coreView:h.runtime.view};
 }catch(error){report={status:'FAIL',error:String(error)};}
 finally{
  report=await finishProof(report,async()=>{
   h?.journal.close();
   if(settings){await deleteOwnedDatabase(settings.database);sessionStorage.removeItem(restartKey);}
  });
 }
 result.textContent=JSON.stringify(report,null,2);
};

// Two real encrypted IndexedDB connections and two independent runtime pumps.
// No model/network/account access: the SDK ports below are explicit synthetic stubs.
document.querySelector('#run-race').onclick=async()=>{
 result.textContent='Running claim race and settling owned cleanup…';
 let a,b,report;const settings={database:'memoed-atomic-claim-'+crypto.randomUUID(),ownerId:'synthetic-owner',runId:'synthetic-atomic-claim'};
 try{
  a=await runtimeFixture(settings);b=await runtimeFixture(settings);
  await a.runtime.start(a.spec,a.configuration);await a.runtime.step();await a.runtime.step();await a.runtime.step();
  const target=a.runtime.state.pending.id;let entered,resume;
  const ready=new Promise(resolve=>{entered=resolve;}),gate=new Promise(resolve=>{resume=resolve;});
  const claim=b.journal.claim;
  b.journal.claim=async(id,revision)=>{if(id===target){entered();await gate;}return claim(id,revision);};
  await b.runtime.restore(settings.runId);
  const staleStep=b.runtime.step().catch(error=>error.message);await ready;
  await a.runtime.cancel();if(a.runtime.view.status!=='cancelled')throw new Error('OWNER_CANCEL_NOT_COMMITTED');
  const cancelledRevision=a.runtime.state.revision;resume();const executed=await staleStep;
  await b.runtime.refresh();
  if(executed!==false||a.calls()!==0||b.calls()!==0||b.runtime.view.status!=='cancelled')throw new Error('STALE_CANCELLED_OUTBOX_EXECUTED');
  report={status:'ATOMIC_CLAIM_PASS',connections:2,runtimeInstances:2,staleStepExecuted:executed,syntheticSdkCalls:a.calls()+b.calls(),cancelledRevision,refreshedRevision:b.runtime.state.revision,providerCalls:0,authority:'synthetic; real IndexedDB transactions'};
 }catch(error){report={status:'FAIL',error:String(error)};}
 finally{
  report=await finishProof(report,async()=>{
   a?.journal.close();b?.journal.close();await deleteOwnedDatabase(settings.database);
  });
 }
 result.textContent=JSON.stringify(report,null,2);
};

// Actual WASM and encrypted IndexedDB, explicitly synthetic OS/Store ports.
document.querySelector('#run-collection').onclick=async()=>{
 result.textContent='Running ContextSet flow…';
 const settings={database:'memoed-context-proof-'+crypto.randomUUID(),ownerId:'synthetic-owner',runId:'synthetic-context-'+crypto.randomUUID()};
 const journals=[],executed=[];let report;
 try {
  const [{openMemoedJournal},{createMemoedCollection},{createMemoedCore},wasm,f]=await Promise.all([
   import('./indexeddb-journal.mjs'),import('./runtime.mjs'),import('./memoed.mjs'),import('./memoed_wasm.js'),fetch('./collection.json').then(r=>r.json())]);
  await wasm.default();let now=1000,releaseFrame,entered;
  const began=new Promise(resolve=>{entered=resolve;});
  const ports={authority:async()=>({...f.authority,observedAtMs:now}),execute:async effect=>{
   executed.push(effect);
   if(effect.kind==='capture_frame'){entered();return new Promise(resolve=>{releaseFrame=()=>resolve({type:'frame_received',effectId:effect.id,asset:f.frameAsset});});}
   if(!['start_acquisition','stop_acquisition','store_context'].includes(effect.kind))throw new Error('UNEXPECTED_CONTEXT_EFFECT');
   await verifyContextStore(effect);
   return {type:'command_completed',effectId:effect.id,success:true,receiptId:'synthetic-os-or-store-'+effect.id};
  }};
  const open=async()=>{const j=await openMemoedJournal(settings);journals.push(j);return j;};
  let journal=await open();
  const create=j=>createMemoedCollection({core:createMemoedCore({process_bytes:wasm.process_bytes}),ports,journal:j,clock:()=>now,clockDomain:f.spec.clockDomain});
  const runtime=create(journal);
  await runtime.start({...f.spec,runId:settings.runId});await runtime.run();
  if(executed.length!==0)throw new Error('EARLY_ACQUISITION');
  now=2000;await runtime.send({type:'tick'});await runtime.run();
  now=2200;await runtime.send({type:'request_frame',targetId:'synthetic-window'});const frame=runtime.step();await began;
  now=2500;await runtime.send({type:'release'});if(runtime.view.collecting)throw new Error('GATE_STILL_OPEN');
  now=2600;releaseFrame();await frame;
  if(runtime.state.images.length!==1)throw new Error('IN_WINDOW_LATE_FRAME_LOST');
  await runtime.run();if(runtime.view.phase!=='saved'||runtime.view.imageCount!==1||!runtime.state.storeReceipt)throw new Error('STORE_NOT_ACKNOWLEDGED');
  const before=executed.length;const raw=await journal.outcomes();
  if(before!==4||raw.length!==4)throw new Error('UNEXPECTED_CONTEXT_EFFECT_OR_OUTCOME_COUNT');
  journal.close();journal=await open();now=5000;
  const restored=create(journal);await restored.restore(settings.runId);await restored.run();
  if(restored.view.phase!=='saved'||executed.length!==before||restored.state.images.length!==1||(await journal.outcomes()).length!==4)throw new Error('RELOAD_REPLAY_OR_SOURCE_LOSS');
  report={status:'COLLECTION_PASS',providerCalls:0,authority:'synthetic OS/Store; actual WASM/IndexedDB only',effects:executed.map(e=>e.kind),durableOutcomes:4,restoredView:restored.view,rawAcquisitionTiming:restored.state.images[0].asset.timing};
 } catch(error){report={status:'FAIL',error:String(error),effects:executed.map(e=>e.kind)};}
 finally {
  for(const j of journals)j.close();
  try {await new Promise((resolve,reject)=>{const r=indexedDB.deleteDatabase(settings.database);r.onsuccess=resolve;r.onerror=()=>reject(r.error);r.onblocked=()=>reject(new Error('OWNED_CONTEXT_DATABASE_BUSY'));});report.cleanup=true;}
  catch(error){report={...report,status:'FAIL',cleanup:false,cleanupError:String(error)};}
  result.textContent=JSON.stringify(report,null,2);
 }
};

// The clock origin below is read afresh from the real browser on every load.
// The OS/Store ports remain explicit synthetic ports; no sensor or provider I/O.
const contextClockKey='memoed-owned-real-clock-restart';
async function realClockContext(settings) {
 const [{openMemoedJournal},{createMemoedCollection},{createMemoedCore},wasm,f]=await Promise.all([
  import('./indexeddb-journal.mjs'),import('./runtime.mjs'),import('./memoed.mjs'),import('./memoed_wasm.js'),fetch('./collection.json').then(r=>r.json())]);
 await wasm.default();const clock=()=>Math.floor(performance.now()),clockDomain='browser-performance:'+Math.floor(performance.timeOrigin);
 const journal=await openMemoedJournal(settings),effects=[];
 const ports={authority:async()=>({...f.authority,observedAtMs:clock()}),execute:async effect=>{
  effects.push(effect);
  if(effect.kind==='capture_frame'){
   const at=clock();return {type:'frame_received',effectId:effect.id,asset:{...f.frameAsset,timing:{rawClockDomain:clockDomain,rawTicks:String(at),rawUnit:'ms',mappingId:'synthetic-event-same-clock',mappedClockDomain:clockDomain,verified:true,lowerMs:at,upperMs:at}}};
  }
  if(!['start_acquisition','stop_acquisition','store_context'].includes(effect.kind))throw new Error('UNEXPECTED_REAL_CLOCK_EFFECT');
  await verifyContextStore(effect);
  return {type:'command_completed',effectId:effect.id,success:true,receiptId:'synthetic-clock-receipt-'+effect.id};
 }};
 const runtime=createMemoedCollection({core:createMemoedCore({process_bytes:wasm.process_bytes}),ports,journal,clock,clockDomain});
 return {runtime,journal,effects,clock,clockDomain,spec:{...f.spec,runId:settings.runId,clockDomain,pressedAtMs:clock(),stopAtMs:clock()+121000}};
}
document.querySelector('#save-clock').onclick=async()=>{
 result.textContent='Arming a synthetic context using the real browser clock…';let h;
 try {
  if(sessionStorage.getItem(contextClockKey))throw new Error('RESTORE_OWNED_CLOCK_FIXTURE_FIRST');
  const settings={database:'memoed-clock-origin-'+crypto.randomUUID(),ownerId:'synthetic-owner',runId:'synthetic-clock-'+crypto.randomUUID()};
  h=await realClockContext(settings);await h.runtime.start(h.spec);
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,h.runtime.view.wakeAtMs-h.clock())+1));
  await h.runtime.send({type:'tick'});await h.runtime.run();
  if(h.runtime.view.phase!=='active')throw new Error('REAL_CLOCK_HOLD_NOT_ACTIVATED');
  await h.runtime.send({type:'request_frame',targetId:'synthetic-window'});await h.runtime.run();
  if(h.runtime.state.images.length!==1)throw new Error('SYNTHETIC_FRAME_NOT_RECORDED');
  sessionStorage.setItem(contextClockKey,JSON.stringify({...settings,oldClockDomain:h.clockDomain,originalTiming:h.runtime.state.images[0].asset.timing}));
  result.textContent=JSON.stringify({status:'CLOCK_FIXTURE_SAVED',actualMonotonicHold:true,syntheticOS:true,phase:h.runtime.view.phase,ownedSourceCount:1,providerCalls:0,instruction:'Reload this page, then restore the real-clock fixture.'},null,2);
 }catch(error){result.textContent=JSON.stringify({status:'FAIL',error:String(error)});}
 finally{h?.journal.close();}
};
document.querySelector('#restore-clock').onclick=async()=>{
 result.textContent='Restoring after a real browser clock-origin change…';let h,settings,report;
 try {
  settings=JSON.parse(sessionStorage.getItem(contextClockKey));if(!settings)throw new Error('NO_OWNED_CLOCK_FIXTURE');
  h=await realClockContext(settings);
  if(h.clockDomain===settings.oldClockDomain)throw new Error('RELOAD_REQUIRED_FOR_NEW_CLOCK_ORIGIN');
  await h.runtime.restore(settings.runId);await h.runtime.run();
  if(h.runtime.view.phase!=='saved'||h.runtime.view.collecting||h.runtime.state.spec.clockDomain!==settings.oldClockDomain||h.runtime.view.clockDomain!==h.clockDomain)throw new Error('CLOCK_ORIGIN_RECOVERY_FAILED');
  if(JSON.stringify(h.runtime.state.images[0].asset.timing)!==JSON.stringify(settings.originalTiming))throw new Error('ORIGINAL_TIMING_WAS_REWRITTEN');
  if(h.effects.some(e=>['start_acquisition','capture_frame'].includes(e.kind)))throw new Error('ACQUISITION_RESTARTED');
  report={status:'CLOCK_ORIGIN_RESTART_PASS',actualClockOriginChanged:true,originalAcquisitionTimingPreserved:true,acquisitionRestarted:false,effectsAfterReload:h.effects.map(e=>e.kind),providerCalls:0,authority:'synthetic OS/Store; actual performance clock, page reload, WASM and IndexedDB'};
 }catch(error){report={status:'FAIL',error:String(error)};}
 finally {
  h?.journal.close();
  if(settings){try{await new Promise((resolve,reject)=>{const r=indexedDB.deleteDatabase(settings.database);r.onsuccess=resolve;r.onerror=()=>reject(r.error);r.onblocked=()=>reject(new Error('OWNED_CLOCK_DATABASE_BUSY'));});sessionStorage.removeItem(contextClockKey);report.cleanup=true;}catch(error){report={...report,status:'FAIL',cleanup:false,cleanupError:String(error)};}}
  result.textContent=JSON.stringify(report,null,2);
 }
};

// Actual WASM and protected journal, with explicit synthetic copy/share I/O.
document.querySelector('#run-transfer').onclick=async()=>{
 result.textContent='Running transfer journal checks…';
 const database='memoed-transfer-proof-'+crypto.randomUUID(),journals=[];let report;
 try {
  const [{openMemoedJournal},{createMemoedTransfer},{createMemoedCore},wasm,f]=await Promise.all([
   import('./indexeddb-journal.mjs'),import('./runtime.mjs'),import('./memoed.mjs'),import('./memoed_wasm.js'),fetch('./source-flow.json').then(r=>r.json())]);
  await wasm.default();const core=createMemoedCore(wasm),source=f.source;
  const reference={sourceId:source.id,version:{rowRevision:source.rowRevision,contentRevision:source.contentRevision,sourceEpoch:source.sourceEpoch}};
  const executed=[];let queryEffect,preparedCopy,copyCalls=0;
  const open=async runId=>{const j=await openMemoedJournal({database,ownerId:source.ownerId,runId});journals.push(j);return j;};
  for(const original of [false,true]){
   const runId=original?'synthetic-transfer-original':'synthetic-transfer-collection';let journal=await open(runId);
   const intent={ownerId:source.ownerId,purpose:'share',selections:[{...reference,excerpt:null,includeOriginal:original}],collections:original?[]:[{id:'c1',body:'선택한 공유본',sources:[reference]}]};
   const preview=core({schemaVersion:1,operation:'source_transfer_preview',intent,sources:[source]}).result;
   const ports={authority:async()=>{const saved=(await journal.load(runId))?.state;return {ownerId:source.ownerId,scopeDigest:saved?.preview.payloadSha256??preview.payloadSha256,consentEpoch:1,sourceVersions:saved?.preview.payload.sources??preview.payload.sources,sync:false,share:true,cloudAi:false,revoked:false,observedAtMs:20,serverSequence:0};},execute:async effect=>{
    executed.push(effect.kind);
    if(effect.kind==='prepare_original_copy'){
     copyCalls++;preparedCopy={source:effect.source,originalSha256:effect.originalSha256,sha256:effect.originalSha256,bytes:effect.originalBytes,mime:'text/plain',metadataPolicy:'memoed-export@1',handle:'synthetic-protected-copy'};
     throw new Error('SYNTHETIC_COPY_ACK_LOST');
    }
    if(effect.kind==='query_original_copy'){queryEffect=effect;return {type:'original_copy_prepared',effectId:effect.targetEffectId,copy:preparedCopy};}
    if(effect.kind==='dispatch_transfer')return {type:'handoff_accepted',effectId:effect.id,payloadSha256:effect.payloadSha256,receiptId:'synthetic-OS-handoff'};
    if(effect.kind==='cleanup_prepared_copies')return {type:'copies_cleaned',effectId:effect.id,removedHandles:effect.handles};
    throw new Error('UNEXPECTED_SYNTHETIC_TRANSFER_IO');
   }};
   let runtime=createMemoedTransfer({core,ports,journal,clock:()=>20,clockDomain:'journal-clock'});
   await runtime.start({runId,clockDomain:'journal-clock',startedAtMs:10,stopAtMs:1000,consentEpoch:1,intent,sources:[source],reviewedSha256:original?null:preview.payloadSha256});
   if(await journal.claim(runId+':wrong-effect',runtime.state.revision))throw new Error('NONPENDING_TRANSFER_EFFECT_CLAIMED');
   let foreign=false;try{await journal.claim('foreign-run:dispatch',runtime.state.revision);}catch{foreign=true;}
   if(!foreign)throw new Error('FOREIGN_RUN_ID_ACCEPTED');
   await runtime.run();
   if(original){
    if(runtime.view.phase!=='awaiting_review'||copyCalls!==1||!queryEffect)throw new Error('COPY_RECEIPT_NOT_RECOVERED');
    const recovered=await journal.loadOutcome(queryEffect.id,'query_original_copy');
    if(recovered?.effectId!==queryEffect.targetEffectId)throw new Error('QUERY_TARGET_OUTCOME_LOST');
    let rejected=false;try{await journal.recordOutcome(queryEffect,{type:'original_copy_prepared',effectId:'foreign:copy:0',copy:preparedCopy});}catch{rejected=true;}
    if(!rejected)throw new Error('FOREIGN_COPY_OUTCOME_ACCEPTED');
   }else if(runtime.view.phase!=='handed_off')throw new Error('TRANSFER_ID_NOT_CLAIMED');
   journal.close();journal=await open(runId);runtime=createMemoedTransfer({core,ports,journal,clock:()=>20,clockDomain:'journal-clock'});
   await runtime.restore(runId);await runtime.run();
   if(original){await runtime.send({type:'reviewed',payloadSha256:runtime.view.payloadSha256});await runtime.run();}
   if(runtime.view.phase!=='handed_off'||runtime.view.delivered!==false)throw new Error('RESTORE_REPLAY_OR_DELIVERY_CLAIM');
   if(original){await runtime.send({type:'cleanup_requested'});await runtime.run();if(runtime.view.cleanupRequired)throw new Error('COPY_CLEANUP_INCOMPLETE');}
  }
  if(executed.filter(k=>k==='dispatch_transfer').length!==2||copyCalls!==1||executed.filter(k=>k==='query_original_copy').length!==1)throw new Error('TRANSFER_REPLAY');
  report={status:'TRANSFER_JOURNAL_PASS',actualWasm:true,actualEncryptedIndexedDB:true,copyCalls,dispatches:2,receiptQueries:1,providerCalls:0,io:'synthetic copy/share receipts; not OS or Firebase transfer'};
 }catch(error){report={status:'FAIL',error:String(error)};}
 finally{
  report=await finishProof(report,async()=>{for(const j of journals)j.close();await new Promise((resolve,reject)=>{const r=indexedDB.deleteDatabase(database);r.onsuccess=resolve;r.onerror=()=>reject(r.error);r.onblocked=()=>reject(new Error('OWNED_TRANSFER_DATABASE_BUSY'));});});
 }
 result.textContent=JSON.stringify(report,null,2);
};
