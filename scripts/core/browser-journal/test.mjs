// Real browser IndexedDB/WebCrypto integration; no mock database implementation.
const result=document.querySelector('#result');
document.querySelector('#run').onclick=async()=>{
 const checks=[];const check=(name,value)=>{if(!value)throw new Error(name);checks.push({name,pass:true});};
 const database='memoed-synthetic-proof-'+crypto.randomUUID();let journals=[];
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
  // Inspect only this test's own database to establish ciphertext/tamper evidence.
  const db=await new Promise((resolve,reject)=>{const r=indexedDB.open(database);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
  const read=(store,key)=>new Promise((resolve,reject)=>{const t=db.transaction(store);const r=t.objectStore(store).get(key);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
  const row=await read('runs',[settings.ownerId,settings.runId]);
  check('stored run is ciphertext, not serialized private state',row.envelope?.ciphertext instanceof ArrayBuffer&&!JSON.stringify(row).includes('awaiting_authority'));
  const key=await read('keys',settings.ownerId);check('AES key is nonextractable',key.extractable===false&&key.algorithm.name==='AES-GCM');
  row.envelope.ciphertext=new Uint8Array(row.envelope.ciphertext).map((v,i)=>i===0?v^1:v).buffer;
  await new Promise((resolve,reject)=>{const t=db.transaction('runs','readwrite');t.objectStore('runs').put(row,[settings.ownerId,settings.runId]);t.oncomplete=resolve;t.onabort=()=>reject(t.error);});
  rejected=false;try{await first.load(settings.runId);}catch{rejected=true;}check('tampered ciphertext is rejected',rejected);db.close();
  result.textContent=JSON.stringify({status:'PASS',checks,providerCalls:0,authority:'not tested; local storage only'},null,2);
 }catch(error){result.textContent=JSON.stringify({status:'FAIL',error:String(error),checks},null,2);}
 finally{for(const j of journals)j.close();await new Promise((resolve,reject)=>{const r=indexedDB.deleteDatabase(database);r.onsuccess=resolve;r.onerror=()=>reject(r.error);r.onblocked=()=>reject(new Error('test cleanup blocked'));});}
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
 let h,settings;
 try{
  settings=JSON.parse(sessionStorage.getItem(restartKey));if(!settings)throw new Error('NO_OWNED_FIXTURE');
  h=await runtimeFixture(settings);await h.runtime.restore(settings.runId);await h.runtime.run();
  if(h.runtime.view.status!=='completed'||h.calls()!==(settings.recordedOutcomeCrash?1:0)||!h.runtime.view.artifact)throw new Error('RESTART_REPLAY_OR_RESULT_LOSS');
  const outcomes=await h.journal.outcomes();if(outcomes.length!==9)throw new Error('OUTCOMES_LOST');
  result.textContent=JSON.stringify({status:'RESTART_PASS',syntheticSdkCallsAfterReload:h.calls(),durableOutcomes:outcomes.length,providerCalls:0,coreView:h.runtime.view},null,2);
 }catch(error){result.textContent=JSON.stringify({status:'FAIL',error:String(error)});}
 finally{
  h?.journal.close();
  if(settings){await new Promise((resolve,reject)=>{const r=indexedDB.deleteDatabase(settings.database);r.onsuccess=resolve;r.onerror=()=>reject(r.error);});sessionStorage.removeItem(restartKey);}
 }
};

// Two real encrypted IndexedDB connections and two independent runtime pumps.
// No model/network/account access: the SDK ports below are explicit synthetic stubs.
document.querySelector('#run-race').onclick=async()=>{
 let a,b;const settings={database:'memoed-atomic-claim-'+crypto.randomUUID(),ownerId:'synthetic-owner',runId:'synthetic-atomic-claim'};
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
  result.textContent=JSON.stringify({status:'ATOMIC_CLAIM_PASS',connections:2,runtimeInstances:2,staleStepExecuted:executed,syntheticSdkCalls:a.calls()+b.calls(),cancelledRevision,refreshedRevision:b.runtime.state.revision,providerCalls:0,authority:'synthetic; real IndexedDB transactions'},null,2);
 }catch(error){result.textContent=JSON.stringify({status:'FAIL',error:String(error)});}
 finally{
  a?.journal.close();b?.journal.close();
  await new Promise((resolve,reject)=>{const request=indexedDB.deleteDatabase(settings.database);request.onsuccess=resolve;request.onerror=()=>reject(request.error);request.onblocked=()=>reject(new Error('OWNED_RACE_DATABASE_BUSY'));});
 }
};
