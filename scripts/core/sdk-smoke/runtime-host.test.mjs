import {syntheticTokenMeasurement} from '../synthetic_token_measurement.mjs';
import test from 'node:test';import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';import {execFileSync} from 'node:child_process';import {readFileSync} from 'node:fs';
import {createMemoedRuntime} from '../../../adapters/web/runtime.mjs';
import {openMemoedJournal} from '../../../adapters/web/indexeddb-journal.mjs';
import {randomUUID} from 'node:crypto';
const fixture = JSON.parse(readFileSync(new URL('../../../fixtures/core/runtime-begin.json',import.meta.url),'utf8'));
const cli = fileURLToPath(new URL('../../../target/debug/'+(process.platform==='win32'?'memoed-cli.exe':'memoed-cli'),import.meta.url));
const core = request => JSON.parse(execFileSync(cli,{input:JSON.stringify(request),timeout:5000,maxBuffer:4194304}));
/** Durable rows shared by journal instances (documents/processes) of one run. */
function storage(requests=new Map()) {return {claims:new Set(),outcomes:[],saved:null,requests};}
/** The adapters/web/indexeddb-journal.mjs contract, in memory: the first
 * commit binds `spec.requestKey` to the run, and a pending SDK effect claimed
 * by another instance without an outcome is recorded and returned as UNKNOWN. */
function journal(store=storage()) {
 const {claims,outcomes,requests}=store,own=new Set();
 const unknown={invoke_sdk:id=>({type:'sdk_failed',effectId:id,error:'unknown',noDispatchVerified:false}),
  measure_input:id=>({type:'input_measurement_failed',effectId:id,error:'unknown'})};
 return {outcomes,store,load:async()=>structuredClone(store.saved),
  loadOutcome:async(id,kind)=>{
   const recorded=outcomes.findLast(row=>row.effect.id===id&&row.effect.kind===kind);
   if(recorded||outcomes.some(row=>row.effect.id===id))return structuredClone(recorded?.event??null);
   const pending=store.saved?.state.pending;
   if(!unknown[kind]||own.has(id)||!claims.has(id)||pending?.id!==id||pending.kind!==kind)return null;
   const event=unknown[kind](id);outcomes.push({effect:structuredClone(pending),event});return structuredClone(event);
  },
  commit:async(expected,result)=>{
   if((store.saved?.state.revision??0)!==expected)return false;
   const key=result.state.spec.requestKey,run=result.state.spec.runId;
   if(expected===0&&key!==undefined){if(requests.has(key)&&requests.get(key)!==run)return false;requests.set(key,run);}
   store.saved=structuredClone(result);return true;
  },
  requestRun:async key=>requests.get(key)??null,
  claim:async(id,expected)=>{const saved=store.saved;if(saved?.state.revision!==expected||saved.state.pending?.id!==id||claims.has(id))return false;claims.add(id);own.add(id);return true;},
  recordOutcome:async(effect,event)=>{outcomes.push({effect:structuredClone(effect),event:structuredClone(event)});}};
}
function setup(overrides={}) {
 let clock=1000, sdkCalls=0;
 const j=journal();
 const ports={
  authority:async()=>({ownerId:'synthetic-owner',scopeDigest:'synthetic-scope-1',epoch:1,sourceRevision:1,cloudAi:true,sync:false,share:false,deleted:false,observedAtMs:clock,leaseGeneration:1,serverSequence:1,sourceVersions:[]}),
  execute:async(effect)=>{
   clock+=10;
   switch(effect.kind){
    case 'measure_input':return syntheticTokenMeasurement(effect,clock);
    case 'refresh_authority':return {type:'authority_refreshed',effectId:effect.id};
    case 'reserve_attempts':return {type:'reservation_committed',effectId:effect.id,receiptId:'receipt-'+effect.id};
    case 'invoke_sdk':sdkCalls++;return {type:'sdk_completed',effectId:effect.id,request:effect.request,
      provenance:'in_cloud',observedLocal:0,observedCloud:1,verifiedUnused:0,finishReason:'stop',
      observation:{sdkVersion:'13.3.0',modelId:'gemini-3.5-flash-lite',startedAtMs:effect.request.dispatchedAtMs,finishedAtMs:clock,usage:null,traceId:effect.id},
      output:effect.task==='plan'?{type:'plan',steps:[]}:{type:'explain',claim:{placeId:'gangmun',visited:false,sources:[]}}};
    case 'commit_artifact':return {type:'host_completed',effectId:effect.id,success:true,receiptId:'commit-'+effect.id,records:[]};
    case 'cancel_operation':case 'release_reservation':return {type:'cleanup_finished',effectId:effect.id,success:true};
    default:throw new Error('UNEXPECTED_EFFECT');
   }
  },...overrides};
 const r=createMemoedRuntime({core,ports,journal:j,clock:()=>clock});
 return {r,j,ports,advanceClock:delta=>{clock+=delta;},get now(){return clock;},get sdkCalls(){return sdkCalls;}};
}
test('one shared task completes through actual Rust with a thin host and a durable-claim port',async()=>{
 const h=setup();await h.r.start(fixture.spec,fixture.configuration);await h.r.run();
 assert.equal(h.r.view.status,'completed');assert.equal(h.r.state.artifact.answer.status,'insufficient_evidence');
 assert.equal(h.r.state.ledger.logicalCalls,2);assert.equal(h.sdkCalls,2);assert.equal(h.j.outcomes.length,9);
 await assert.rejects(h.r.start(fixture.spec,fixture.configuration),/RUN_ALREADY_STARTED/);
});
test('a no-op Tick skips CAS while retaining the pending outbox and normal execution',async()=>{
 const h=setup(),commit=h.j.commit;let commits=0;
 h.j.commit=async(expected,result)=>{
  if(result.state.revision!==expected+1)throw new Error('INVALID_JOURNAL_STATE');
  commits++;return commit(expected,result);
 };
 await h.r.start(fixture.spec,fixture.configuration);
 const before=h.r.state;
 await h.r.send({type:'tick'});
 assert.equal(commits,1);assert.equal(h.r.state.revision,before.revision);
 assert.equal(h.r.state.pending.id,before.pending.id);assert.equal(h.sdkCalls,0);
 await h.r.run();assert.equal(h.r.view.status,'completed');assert.equal(h.sdkCalls,2);
});
test('a crash after durable SDK completion recovers that event once without invoking the SDK again',async()=>{
 const h=setup();await h.r.start(fixture.spec,fixture.configuration);await h.r.step();await h.r.step();await h.r.step();
 const commit=h.j.commit;let crashed=false;
 h.j.commit=async(expected,result)=>{if(!crashed&&result.state.ledger.committed===1){crashed=true;throw new Error('SIMULATED_PROCESS_EXIT');}return commit(expected,result);};
 await assert.rejects(h.r.step(),/SIMULATED_PROCESS_EXIT/);assert.equal(h.sdkCalls,1);
 const recovered=createMemoedRuntime({core,ports:h.ports,journal:h.j,clock:()=>h.now});
 await recovered.restore(fixture.spec.runId);await recovered.run();
 assert.equal(recovered.view.status,'completed');assert.equal(h.sdkCalls,2);
 assert.equal(recovered.state.ledger.committed,2);assert.equal(recovered.state.ledger.unknown,0);
 assert.equal(h.j.outcomes.filter(row=>row.effect.kind==='invoke_sdk').length,2);
});
test('restart replays a durably recorded non-pending reservation receipt after cancellation',async()=>{
 const h=setup(),execute=h.ports.execute;let entered,finish;
 const waiting=new Promise(resolve=>{entered=resolve;});
 h.ports.execute=async(effect,context)=>{
  if(effect.kind!=='reserve_attempts')return execute(effect,context);
  entered();return new Promise(resolve=>{finish=()=>resolve({type:'reservation_committed',effectId:effect.id,receiptId:'late-durable-reservation'});});
 };
 await h.r.start(fixture.spec,fixture.configuration);const running=h.r.run();await waiting;
 await h.r.cancel();assert.equal(h.r.view.status,'cancelled');
 const commit=h.j.commit;let crashed=false;
 h.j.commit=async(expected,result)=>{if(!crashed&&result.state.reservations.some(r=>r.receiptId==='late-durable-reservation')){crashed=true;throw new Error('CRASH_AFTER_LATE_OUTCOME');}return commit(expected,result);};
 finish();await assert.rejects(running,/CRASH_AFTER_LATE_OUTCOME/);
 const restored=createMemoedRuntime({core,ports:h.ports,journal:h.j,clock:()=>h.now});await restored.restore(fixture.spec.runId);await restored.run();
 assert.equal(restored.view.status,'cancelled');assert.equal(restored.state.ledger.unknown,0);
 assert.equal(restored.state.reservations[0].receiptId,'late-durable-reservation');assert.equal(h.sdkCalls,0);
 const released=h.j.outcomes.filter(row=>row.effect.kind==='release_reservation').length;
 await restored.refresh();assert.equal(h.j.outcomes.filter(row=>row.effect.kind==='release_reservation').length,released);
});
test('read-only input diagnostics never collide with a recorded measurement recovered after a crash',async()=>{
 const h=setup(),execute=h.ports.execute;
 h.ports.execute=async(effect,context)=>{
  if(effect.kind==='measure_input')assert.equal((await context.checkInput(syntheticTokenMeasurement(effect,h.now).measurements)).permitted,true);
  return execute(effect,context);
 };
 await h.r.start(fixture.spec,fixture.configuration);await h.r.step();
 const commit=h.j.commit;let crashed=false;
 h.j.commit=async(expected,result)=>{if(!crashed&&result.effect?.kind==='reserve_attempts'){crashed=true;throw new Error('SIMULATED_PROCESS_EXIT');}return commit(expected,result);};
 await assert.rejects(h.r.step(),/SIMULATED_PROCESS_EXIT/);
 const restored=createMemoedRuntime({core,ports:h.ports,journal:h.j,clock:()=>h.now});
 await restored.restore(fixture.spec.runId);await restored.run();
 assert.equal(restored.view.status,'completed');assert.equal(h.sdkCalls,2);
 assert(h.j.outcomes.every(row=>!Object.hasOwn(row.event,'admission')));
});
test('a late reservation ACK after UI cancellation is released through the core without an SDK call',async()=>{
 let entered,release;const ready=new Promise(resolve=>{entered=resolve;});
 const h=setup(),execute=h.ports.execute;let releases=0;
 h.ports.execute=async(effect,context)=>{
  if(effect.kind==='reserve_attempts'){entered();await new Promise(resolve=>{release=resolve;});}
  if(effect.kind==='release_reservation')releases++;
  return execute(effect,context);
 };
 await h.r.start(fixture.spec,fixture.configuration);const running=h.r.run();await ready;
 await h.r.cancel();assert.equal(h.r.view.status,'cancelled');release();await running;
 assert.equal(h.sdkCalls,0);assert.equal(releases,1);assert.equal(h.r.view.status,'cancelled');
 assert.equal(h.r.state.ledger.unknown,0);assert.equal(h.r.state.reservations[0].verifiedUnused,1);assert.equal(h.r.state.ledger.logicalCalls,0);
});
test('a thrown reservation outcome remains UNKNOWN in the actual core',async()=>{
 const h=setup();const execute=h.ports.execute;
 h.ports.execute=async(effect,context)=>{if(effect.kind==='reserve_attempts')throw new Error('ACK_LOST');return execute(effect,context);};
 await h.r.start(fixture.spec,fixture.configuration);await h.r.run();
 assert.equal(h.r.state.reason,'host_reservation_unknown');assert.equal(h.r.state.ledger.unknown,1);assert.equal(h.sdkCalls,0);
});
test('a journal CAS conflict stops before any effect is dispatched',async()=>{
 let executed=0;
 const h=setup({execute:async()=>{executed++;throw new Error('MUST_NOT_RUN');}});
 h.j.commit=async()=>false;
 await assert.rejects(h.r.start(fixture.spec,fixture.configuration),/STATE_CAS_CONFLICT/);
 assert.equal(executed,0);
});
test('concurrent pumps cannot execute the same SDK effect twice',async()=>{
 const h=setup();await h.r.start(fixture.spec,fixture.configuration);
 await Promise.all([h.r.run(),h.r.run()]);
 assert.equal(h.r.view.status,'completed');assert.equal(h.r.state.ledger.logicalCalls,2);assert.equal(h.sdkCalls,2);
});
test('a separate stale pump cannot claim or execute an SDK outbox after cancellation committed',async()=>{
 const h=setup();await h.r.start(fixture.spec,fixture.configuration);await h.r.step();await h.r.step();await h.r.step();
 const target=h.r.state.pending.id,claim=h.j.claim;let reached,resume;
 const ready=new Promise(resolve=>{reached=resolve;});const gate=new Promise(resolve=>{resume=resolve;});
 h.j.claim=async(id,revision)=>{if(id===target){reached();await gate;}return claim(id,revision);};
 const stale=createMemoedRuntime({core,ports:h.ports,journal:h.j,clock:()=>h.now});await stale.restore(fixture.spec.runId);
 const stepping=stale.step().catch(error=>error.message);await ready;
 await h.r.cancel();assert.equal(h.r.view.status,'cancelled');resume();await stepping;
 assert.equal(h.sdkCalls,0,'the latest cancelled outbox must be checked atomically with its durable claim');
 await stale.refresh();assert.equal(stale.view.status,'cancelled','refresh must reread the newer committed run');
});

test('UI cancellation keeps a late SDK completion in the journal and never publishes it',async()=>{
 let release,entered;const enteredPromise=new Promise(resolve=>{entered=resolve;});
 const h=setup();const execute=h.ports.execute;
 h.ports.execute=(effect,context)=>{
  if(effect.kind==='invoke_sdk'){entered();return new Promise(resolve=>{release=()=>execute(effect,context).then(resolve);});}
  return execute(effect,context);
 };
 await h.r.start(fixture.spec,fixture.configuration);const running=h.r.run();await enteredPromise;
 await h.r.cancel();assert.equal(h.r.view.status,'cancelled');assert.equal(h.r.state.ledger.unknown,1);
 release();await running;
 assert.equal(h.r.view.status,'cancelled');assert.equal(h.r.state.ledger.committed,0);
 assert.equal(h.j.outcomes.at(-1).event.type,'sdk_completed');
 assert.equal(h.r.state.artifact.answer,null);assert.equal(h.r.state.ledger.logicalCalls,1);
 // Core keeps the late outcome once, never applied and never refunded.
 assert.equal(h.r.state.sdkOutcomes.length,1);assert.equal(h.r.state.sdkOutcomes[0].applied,false);
 assert.equal(h.r.state.ledger.unknown,1);assert.equal(h.r.view.remainingAttempts,1);
 assert.deepEqual(h.r.state.traces.map(t=>t.observation),[null]);
 const revision=h.r.state.revision;await h.r.run();assert.equal(h.r.state.revision,revision);
});
test('a re-request for the same Goal cannot open a fresh budget and resumes the bound run once',async()=>{
 const h=setup(),spec={...structuredClone(fixture.spec),requestKey:'synthetic-goal-key'};
 await h.r.start(spec,fixture.configuration);await h.r.step();await h.r.step();await h.r.step();
 assert.equal(h.r.state.pending.kind,'invoke_sdk');const before=h.r.state,beforeView=h.r.view;
 // A new request from a new document: a new run id, the same requester key.
 const again={...structuredClone(spec),runId:'synthetic-goal-2',nowMs:h.now};
 const other=journal(storage(h.j.store.requests));
 const fresh=createMemoedRuntime({core,ports:h.ports,journal:other,clock:()=>h.now});
 await assert.rejects(fresh.start(again,fixture.configuration),/STATE_CAS_CONFLICT/);
 assert.equal(h.sdkCalls,0);assert.equal(other.store.saved,null);
 assert.equal(await other.requestRun(spec.requestKey),spec.runId);
 const resumed=createMemoedRuntime({core,ports:h.ports,journal:journal(h.j.store),clock:()=>h.now});
 await resumed.restore(spec.runId);
 await resumed.send({type:'request_redelivered',spec:again,configuration:fixture.configuration});
 assert.deepEqual(resumed.state.ledger,before.ledger);assert.equal(resumed.view.remainingAttempts,beforeView.remainingAttempts);
 assert.deepEqual(resumed.state.spec,before.spec);assert.equal(resumed.state.pending.id,before.pending.id);
 for(const changed of [{inputText:'A different question.'},{deadlineMs:spec.deadlineMs+1000},{stopAtMs:spec.stopAtMs+1000},{lease:{...spec.lease,generation:2}}])
  await assert.rejects(resumed.send({type:'request_redelivered',spec:{...again,...changed},configuration:fixture.configuration}),/invalid_state/);
 await resumed.run();
 assert.equal(resumed.view.status,'completed');assert.equal(h.sdkCalls,2);
 assert.equal(resumed.state.ledger.logicalCalls,2);assert.equal(resumed.state.ledger.committed,2);
 assert.equal(resumed.state.spec.runId,spec.runId);
});
test('an SDK call claimed before a restart without a recorded outcome is UNKNOWN and never re-executed',async()=>{
 const h=setup(),execute=h.ports.execute;let entered;const ready=new Promise(resolve=>{entered=resolve;});
 // The document holding the claimed call disappears before any outcome.
 h.ports.execute=(effect,context)=>{if(effect.kind==='invoke_sdk'){entered();return new Promise(()=>{});}return execute(effect,context);};
 await h.r.start(fixture.spec,fixture.configuration);h.r.run();await ready;
 const claimed=h.r.state.pending.id;h.ports.execute=execute;
 for(const pass of [1,2]){
  const restored=createMemoedRuntime({core,ports:h.ports,journal:journal(h.j.store),clock:()=>h.now});
  await restored.restore(fixture.spec.runId);await restored.run();
  assert.equal(h.sdkCalls,0,'a claimed SDK effect is never re-executed');
  assert.equal(restored.view.status,'failed');assert.equal(restored.state.reason,'sdk_unknown');
  assert.equal(restored.state.ledger.unknown,1);assert.equal(restored.state.ledger.logicalCalls,1);
  assert.equal(restored.state.sdkOutcomes.length,1);assert.equal(restored.state.sdkOutcomes[0].applied,true);
  assert.equal(h.j.outcomes.filter(row=>row.effect.id===claimed).length,1,'pass '+pass+': UNKNOWN recorded once');
 }
});
test('restoring an unclaimed SDK effect after its deadline performs no model request',async()=>{
 const h=setup();await h.r.start(fixture.spec,fixture.configuration);
 await h.r.step();await h.r.step();await h.r.step();assert.equal(h.r.state.pending.kind,'invoke_sdk');
 const restored=createMemoedRuntime({core,ports:h.ports,journal:h.j,clock:()=>47000});
 await restored.restore(fixture.spec.runId);await restored.run();
 assert.equal(h.sdkCalls,0);assert.equal(restored.view.status,'expired');
 assert.equal(restored.state.ledger.unknown,1);
});
test('the transition clock is sampled after awaited authority, even across a millisecond boundary',async()=>{
 const h=setup();const read=h.ports.authority;
 h.ports.authority=async()=>{h.advanceClock(1);return read();};
 await h.r.start(fixture.spec,fixture.configuration);await h.r.run();
 assert.equal(h.r.view.status,'completed');assert.equal(h.sdkCalls,2);
});
test('restoring a completed result after a scope change hides it before publishing a view',async()=>{
 const h=setup();await h.r.start(fixture.spec,fixture.configuration);await h.r.run();
 const original=h.ports.authority;h.ports.authority=async()=>({...await original(),epoch:2});
 const shown=[];const restored=createMemoedRuntime({core,ports:h.ports,journal:h.j,clock:()=>1100,onView:v=>shown.push(v)});
 await restored.restore(fixture.spec.runId);
 assert.equal(restored.view.status,'invalidated');assert.equal(restored.view.artifact,null);
 assert(shown.every(v=>v.artifact===null));assert.equal(h.sdkCalls,2);
});
test('completed artifact freshness uses current source authority, separately from its expired execution lease',async()=>{
 const h=setup();await h.r.start(fixture.spec,fixture.configuration);await h.r.run();
 const original=h.ports.authority;h.ports.authority=async()=>({...await original(),observedAtMs:100000,leaseGeneration:2});
 const restored=createMemoedRuntime({core,ports:h.ports,journal:h.j,clock:()=>100000});
 await restored.restore(fixture.spec.runId);
 assert.equal(restored.view.status,'completed');assert.equal(restored.view.verifiedAtMs,100000);
 assert(restored.view.artifact);assert.equal(h.sdkCalls,2);
});
test('enabling unrelated sync/share purposes preserves a fresh completed recall artifact',async()=>{
 const h=setup();await h.r.start(fixture.spec,fixture.configuration);await h.r.run();
 const read=h.ports.authority;h.ports.authority=async()=>({...await read(),sync:true,share:true});
 await h.r.refresh();assert.equal(h.r.view.status,'completed');assert(h.r.view.artifact);assert.equal(h.sdkCalls,2);
});
test('a temporary authority outage hides a cached result and fresh revalidation recovers without inference',async()=>{
 const h=setup();await h.r.start(fixture.spec,fixture.configuration);await h.r.run();
 const read=h.ports.authority;h.ports.authority=async()=>{throw new Error('OFFLINE');};
 await h.r.refresh();assert.equal(h.r.view.status,'invalidated');assert.equal(h.r.view.artifact,null);
 h.ports.authority=read;await h.r.refresh();
 assert.equal(h.r.view.status,'completed');assert(h.r.view.artifact);assert.equal(h.sdkCalls,2);
});
test('a journal reload failure hides the cached artifact until a successful fresh reload',async()=>{
 const h=setup();await h.r.start(fixture.spec,fixture.configuration);await h.r.run();
 const load=h.j.load;h.j.load=async()=>{throw new Error('STORAGE_OFFLINE');};
 await assert.rejects(h.r.refresh(),/STORAGE_OFFLINE/);
 assert.equal(h.r.view.artifact,null);assert.equal(h.r.view.reason,'freshness_unverified');
 h.j.load=load;await h.r.refresh();assert.equal(h.r.view.status,'completed');assert(h.r.view.artifact);assert.equal(h.sdkCalls,2);
});
test('foreground authority revocation immediately pumps cancellation of the active SDK operation',async()=>{
 const h=setup(),execute=h.ports.execute,read=h.ports.authority;let entered,signal;
 const ready=new Promise(resolve=>{entered=resolve;});
 h.ports.execute=(effect,context)=>{if(effect.kind==='invoke_sdk'){signal=context.signal;entered();return new Promise((resolve,reject)=>{signal.addEventListener('abort',()=>reject(new Error('ABORTED')),{once:true});});}return execute(effect,context);};
 await h.r.start(fixture.spec,fixture.configuration);const running=h.r.run();await ready;
 h.ports.authority=async()=>({...await read(),epoch:2});await h.r.refresh();
 assert.equal(signal.aborted,true);await running;assert.equal(h.r.view.status,'invalidated');assert.equal(h.r.view.artifact,null);
});
test('Rust-owned measurement events gate reservation and SDK generation',async()=>{
 for(const count of [1,99999]){
  const h=setup(),execute=h.ports.execute;
  h.ports.execute=async(effect,context)=>effect.kind==='measure_input'?syntheticTokenMeasurement(effect,h.now,count):execute(effect,context);
  await h.r.start(fixture.spec,fixture.configuration);await h.r.run();
  const measured=h.j.outcomes.filter(o=>o.event.type==='input_measured');
  if(count===1){assert.equal(h.r.view.status,'completed');assert.equal(h.sdkCalls,2);assert.equal(measured.length,2);}
  else{assert.equal(h.r.state.reason,'input_token_limit_exceeded');assert.equal(h.sdkCalls,0);assert.equal(h.r.state.ledger.unknown,0);assert.equal(h.r.state.reservations.length,0);assert.equal(measured.length,1);}
  assert.equal(measured[0].event.measurements[0].totalTokens,count);
 }
});

test('content recall and typed preparation flow through the shared facade with Rust-owned source decisions',async()=>{
 const content=JSON.parse(readFileSync(new URL('../../../fixtures/core/runtime-content.json',import.meta.url),'utf8'));
 for(const kind of ['text_goal','prepare']) {
  const spec=structuredClone(content.spec);spec.kind=kind;
  const h=setup(),execute=h.ports.execute,read=h.ports.authority;let generations=0,revoked=false;
  h.ports.authority=async()=>({...await read(),epoch:revoked?2:1,sourceVersions:spec.scope.sourceVersions});
  h.ports.execute=async(effect,context)=>{
   if(effect.kind==='read_tool')return {type:'host_completed',effectId:effect.id,success:true,receiptId:'synthetic-body-read',records:spec.records.filter(r=>effect.command.sources.some(s=>s.originalId===r.original.id))};
   if(effect.kind!=='invoke_sdk')return execute(effect,context);
   generations++;h.advanceClock(10);
   const packet=effect.context.explainPacket;
   // This explicit SDK fixture returns candidates only. Classification, body
   // admission, source scope, preparation and publication all remain in Rust.
   const output=effect.task==='plan'?{type:'plan',steps:[{tool:'get_evidence',sources:spec.scope.sources}]}:
    {type:'explain',claim:{placeId:'gangmun',visited:true,sources:[spec.scope.sources[0]]},cards:packet.cards.filter(c=>c.focus).map(c=>({cardId:c.id,body:c.allowedBody,evidenceIds:[c.evidence.id]}))};
   return {type:'sdk_completed',effectId:effect.id,request:effect.request,provenance:'in_cloud',observedLocal:0,observedCloud:1,verifiedUnused:0,finishReason:'stop',output,
    observation:{sdkVersion:'13.3.0',modelId:'gemini-3.5-flash-lite',startedAtMs:effect.request.dispatchedAtMs,finishedAtMs:h.now,traceId:effect.id,usage:null}};
  };
  await h.r.start(spec,content.configuration);await h.r.run();assert.equal(h.r.view.status,'completed');
  if(kind==='text_goal') {assert.equal(generations,1);assert.equal(h.r.view.artifact.explanations.length,3);assert(h.r.view.artifact.explanations.every(line=>line.origin==='deterministic_template'));}
  else {assert.equal(generations,1);assert.deepEqual(h.r.view.artifact.prepare.items.map(i=>i.kind),['experience','reference','plan']);assert.equal(h.r.view.artifact.prepare.items[2].holdReason,'plan_not_completed');}
  const restored=createMemoedRuntime({core,ports:h.ports,journal:h.j,clock:()=>h.now});await restored.restore(spec.runId);assert.equal(restored.view.status,'completed');
  const before=generations;revoked=true;await restored.refresh();assert.equal(restored.view.status,'invalidated');assert.equal(restored.view.artifact,null);assert.equal(generations,before);
 }
});

test('refresh and run reentry do not expire an SDK call already claimed before its permit expired',async()=>{
 for(const reenter of ['run','refresh']) {
  let entered,release,aborted=false;const ready=new Promise(resolve=>{entered=resolve;});
  const h=setup(),execute=h.ports.execute;let held=false;
  h.ports.execute=async(effect,context)=>{
   if(effect.kind==='invoke_sdk'&&!held){held=true;entered();await new Promise(resolve=>{release=resolve;context.signal.addEventListener('abort',()=>{aborted=true;resolve();},{once:true});});}
   return execute(effect,context);
  };
  await h.r.start(fixture.spec,fixture.configuration);const first=h.r.run();await ready;
  h.advanceClock(32000-h.now);
  await h.r[reenter]();
  assert.equal(aborted,false,reenter+' cancelled a call that was already dispatched');
  assert.equal(h.r.state.status,'in_flight');
  release();await first;
  assert.equal(h.r.view.status,'completed');assert.equal(h.sdkCalls,2);assert.equal(h.r.state.ledger.unknown,0);
 }
});

test('a completed export ACK after cancellation remains a durable fact without republishing its artifact',async()=>{
 let entered,release;const ready=new Promise(resolve=>{entered=resolve;});
 const h=setup(),execute=h.ports.execute;
 h.ports.execute=async(effect,context)=>{
  if(effect.kind==='export'){entered();await new Promise(resolve=>{release=resolve;});return {type:'host_completed',effectId:effect.id,success:true,receiptId:'late-export-completed',records:[]};}
  return execute(effect,context);
 };
 const input=structuredClone(fixture);input.spec.kind='export';input.spec.scope.share=true;
 const authority=h.ports.authority;h.ports.authority=async()=>({...await authority(),share:true});
 await h.r.start(input.spec,input.configuration);const running=h.r.run();await ready;
 await h.r.cancel();assert.equal(h.r.view.status,'cancelled');release();await running;
 assert.equal(h.r.view.status,'cancelled');assert.equal(h.r.view.artifact,null);
 assert.equal(h.r.state.hostCompletions.at(-1).receiptId,'late-export-completed');
 assert.equal(h.r.state.pending,null);
});

/** The IndexedDB subset adapters/web/indexeddb-journal.mjs uses, in process,
 * so this CI node test runs the journal module itself (no added dependency).
 * Transactions run one at a time, requests fire asynchronously in order,
 * an unhandled request error or abort() rolls the transaction back, and
 * values are structured clones. Web Locks and WebCrypto are Node's own. The
 * actual-browser proof of the same module is scripts/core/browser-journal. */
function memoryIndexedDB() {
 const databases=new Map(),keyOf=key=>JSON.stringify(key);let queue=Promise.resolve();
 function transaction(data,names,mode){
  const ops=[];let finished=false,active=false,scheduled=false,release,snapshot;
  const finish=error=>{
   if(finished)return;finished=true;
   if(error&&snapshot)for(const [name,copy] of snapshot)data.stores.set(name,copy);
   if(error)tx.error=error;
   setTimeout(()=>{(error?tx.onabort:tx.oncomplete)?.();release?.();},0);
  };
  const pump=()=>{if(!scheduled&&active&&!finished){scheduled=true;setTimeout(step,0);}};
  function step(){
   scheduled=false;if(finished)return;
   const op=ops.shift();if(!op){finish(null);return;}
   try{op.req.result=op.run();op.req.onsuccess?.({target:op.req});}
   catch(error){
    op.req.error=error;let prevented=false;
    op.req.onerror?.({target:op.req,preventDefault(){prevented=true;},stopPropagation(){}});
    if(!prevented){finish(error);return;}
   }
   pump();
  }
  const request=run=>{const req={result:undefined,error:null,onsuccess:null,onerror:null};ops.push({req,run});pump();return req;};
  const write=()=>{if(mode!=='readwrite')throw new DOMException('read-only transaction','ReadOnlyError');};
  const store=name=>{
   if(!names.includes(name))throw new DOMException(name,'NotFoundError');
   const s=()=>data.stores.get(name);
   const put=(value,key,add)=>{
    write();const t=s();if(key===undefined)key=t.next++;
    if(add&&t.rows.has(keyOf(key)))throw new DOMException('key exists','ConstraintError');
    t.rows.set(keyOf(key),{key,value:structuredClone(value)});return key;
   };
   return {get:key=>request(()=>structuredClone(s().rows.get(keyOf(key))?.value)),
    put:(value,key)=>request(()=>put(value,key,false)),add:(value,key)=>request(()=>put(value,key,true)),
    index:index=>({getAll:key=>request(()=>{const path=s().indexes.get(index);
     return [...s().rows.values()].filter(r=>keyOf(path.map(k=>r.value[k]))===keyOf(key)).map(r=>structuredClone(r.value));})})};
  };
  const tx={error:null,oncomplete:null,onabort:null,onerror:null,objectStore:store,abort(){finish(new DOMException('aborted','AbortError'));}};
  queue=queue.then(()=>new Promise(resolve=>{
   release=resolve;if(finished){resolve();return;}
   snapshot=new Map(names.map(name=>{const t=data.stores.get(name);return [name,{...t,rows:new Map(t.rows)}];}));
   active=true;pump();
  }));
  return tx;
 }
 return {databases,open(name,version){
  const req={result:null,error:null,onsuccess:null,onerror:null,onupgradeneeded:null,onblocked:null};
  setTimeout(()=>{
   if(!databases.has(name))databases.set(name,{version:0,stores:new Map()});
   const data=databases.get(name),old=data.version;
   req.result={close(){},onversionchange:null,objectStoreNames:[...data.stores.keys()],
    createObjectStore(store,{autoIncrement=false}={}){const t={autoIncrement,next:1,rows:new Map(),indexes:new Map()};data.stores.set(store,t);return {createIndex(index,path){t.indexes.set(index,path);}};},
    transaction:(names,mode)=>transaction(data,[].concat(names),mode)};
   if(version>old){data.version=version;req.onupgradeneeded?.({oldVersion:old,newVersion:version});}
   req.onsuccess?.();
  },0);
  return req;
 }};
}
globalThis.indexedDB=memoryIndexedDB();
/** Open documents of one encrypted journal database (real journal module). */
function documents() {
 const database='memoed-a3-'+randomUUID();
 return {database,open:()=>openMemoedJournal({database,ownerId:'synthetic-owner',runId:fixture.spec.runId})};
}
const runtimeOn=(h,journal)=>createMemoedRuntime({core,ports:h.ports,journal,clock:()=>h.now});
const outcomesOf=async(journal,id)=>(await journal.outcomes()).filter(row=>row.effect.id===id);
/** Document A claims the first SDK call and keeps executing it (never settles
 * unless `finish` is called). Returns A, its journal and the claimed id. */
async function claimedByLiveDocument(h,docs){
 const execute=h.ports.execute;let entered,finish=null;const ready=new Promise(resolve=>{entered=resolve;});
 h.ports.execute=(effect,context)=>{
  if(effect.kind==='invoke_sdk'&&!finish){return new Promise(resolve=>{finish=()=>resolve(execute(effect,context));entered();});}
  return execute(effect,context);
 };
 const journal=await docs.open(),a=runtimeOn(h,journal);
 await a.start(fixture.spec,fixture.configuration);const running=a.run().catch(error=>error.message);await ready;
 return {a,journal,running,claimed:a.state.pending.id,finish:()=>finish()};
}
test('the journal never closes a live claim as UNKNOWN; another document adopts its recorded outcome',async()=>{
 const h=setup(),docs=documents(),A=await claimedByLiveDocument(h,docs);
 // A records the outcome, then its document exits before advancing the run.
 const commit=A.journal.commit;A.journal.commit=async(expected,result)=>{if(result.state.ledger.committed===1)throw new Error('DOCUMENT_A_EXIT');return commit(expected,result);};
 const journalB=await docs.open(),b=runtimeOn(h,journalB);
 await b.restore(fixture.spec.runId);await b.run();await b.run();
 assert.equal(b.view.status,'in_flight');assert.equal(b.state.pending.id,A.claimed);
 assert.equal(await journalB.loadOutcome(A.claimed,'invoke_sdk'),null,'a live claim is never UNKNOWN');
 assert.equal((await outcomesOf(journalB,A.claimed)).length,0);assert.equal(h.sdkCalls,0,'B never executes the claimed call');
 A.finish();assert.equal(await A.running,'DOCUMENT_A_EXIT');assert.equal(h.sdkCalls,1);
 // Recording the outcome ends the claim: A no longer holds its claim lock.
 assert(!(await navigator.locks.query()).held.some(lock=>lock.name.includes(JSON.stringify(A.claimed))),'claim lock released with the outcome');
 await b.run();
 const rows=await outcomesOf(journalB,A.claimed);
 assert.deepEqual(rows.map(row=>row.event.type),['sdk_completed']);
 assert.equal(b.view.status,'completed');assert.equal(h.sdkCalls,2);
 assert.equal(b.state.ledger.committed,2);assert.equal(b.state.ledger.unknown,0);
 A.journal.close();journalB.close();
});
test('a claim whose document ended is closed as UNKNOWN exactly once, even by concurrent documents',async()=>{
 const h=setup(),docs=documents(),A=await claimedByLiveDocument(h,docs);
 A.journal.close(); // the document ends: its claim lock is released, no outcome exists
 const journals=await Promise.all([docs.open(),docs.open()]),pumps=journals.map(j=>runtimeOn(h,j));
 await Promise.all(pumps.map(r=>r.restore(fixture.spec.runId)));
 const settled=await Promise.allSettled(pumps.map(r=>r.run()));
 for(const s of settled)if(s.status==='rejected')assert.match(s.reason.message,/STATE_CAS_CONFLICT/);
 const reader=await docs.open(),d=runtimeOn(h,reader);await d.restore(fixture.spec.runId);await d.run();
 const rows=await outcomesOf(reader,A.claimed);
 assert.equal(rows.length,1,'one UNKNOWN for one interrupted claim');
 assert.deepEqual(rows[0].event,{type:'sdk_failed',effectId:A.claimed,error:'unknown',noDispatchVerified:false});
 assert.equal(h.sdkCalls,0,'the interrupted call is never re-executed');
 assert.equal(d.view.status,'failed');assert.equal(d.state.reason,'sdk_unknown');assert.equal(d.state.ledger.unknown,1);
 const again=runtimeOn(h,await docs.open());await again.restore(fixture.spec.runId);await again.run();
 assert.equal((await outcomesOf(reader,A.claimed)).length,1);
 for(const j of [...journals,reader])j.close();
});
test('without Web Locks a claim is never closed as UNKNOWN and stays pending until its permit expires',async()=>{
 Object.defineProperty(globalThis.navigator,'locks',{value:undefined,configurable:true});
 try{
  const h=setup(),docs=documents(),A=await claimedByLiveDocument(h,docs);A.journal.close();
  const journal=await docs.open(),b=runtimeOn(h,journal);
  await b.restore(fixture.spec.runId);await b.run();
  assert.equal(b.view.status,'in_flight');assert.equal((await outcomesOf(journal,A.claimed)).length,0);
  h.advanceClock(32000-h.now);await b.run();
  assert.equal(b.view.status,'expired');assert.equal(b.state.ledger.unknown,1);assert.equal(h.sdkCalls,0);
  assert.equal((await outcomesOf(journal,A.claimed)).length,0);journal.close();
 }finally{delete globalThis.navigator.locks;}
 assert.equal(typeof navigator.locks?.request,'function');
});
test('the journal binds one requester key to one run and rejects a binding moved to another key',async()=>{
 const docs=documents(),spec={...structuredClone(fixture.spec),requestKey:'synthetic-goal-key'};
 const h=setup(),first=await docs.open();await runtimeOn(h,first).start(spec,fixture.configuration);
 const second=await openMemoedJournal({database:docs.database,ownerId:'synthetic-owner',runId:'synthetic-goal-2'});
 await assert.rejects(runtimeOn(h,second).start({...spec,runId:'synthetic-goal-2'},fixture.configuration),/STATE_CAS_CONFLICT/);
 assert.equal(await second.load('synthetic-goal-2'),null);
 assert.equal(await second.requestRun(spec.requestKey),spec.runId);
 assert.equal(await second.requestRun('synthetic-goal-other'),null);
 // The binding's AAD names its key: the same row under another key is rejected.
 const requests=globalThis.indexedDB.databases.get(docs.database).stores.get('requests').rows;
 const row=requests.get(JSON.stringify(['synthetic-owner',spec.requestKey]));
 requests.set(JSON.stringify(['synthetic-owner','synthetic-goal-moved']),{key:['synthetic-owner','synthetic-goal-moved'],value:row.value});
 await assert.rejects(second.requestRun('synthetic-goal-moved'));
 requests.set(JSON.stringify(['synthetic-owner',spec.requestKey]),{...row,value:{...row.value,runId:'synthetic-goal-2'}});
 await assert.rejects(second.requestRun(spec.requestKey),/INVALID_REQUEST_BINDING/);
 first.close();second.close();
});
test('a document that read no outcome before another closed the claim still records no second UNKNOWN',async()=>{
 const docs=documents(),id=fixture.spec.runId+':4';
 const state={revision:1,spec:{ownerId:'synthetic-owner',runId:fixture.spec.runId},pending:{id,kind:'invoke_sdk'}};
 const claimant=await docs.open();await claimant.commit(0,{state,view:{},effect:state.pending});
 assert.equal(await claimant.claim(id,1),true);claimant.close();
 const [b,c]=await Promise.all([docs.open(),docs.open()]);
 // Both documents read "no outcome"; C may take the lock only after B has
 // recorded UNKNOWN, so only the in-transaction recheck can stop C.
 const request=navigator.locks.request;let calls=0,bDone;const firstDone=new Promise(resolve=>{bDone=resolve;});
 Object.defineProperty(navigator.locks,'request',{configurable:true,value:async(...args)=>{
  if(String(args[0]).includes(JSON.stringify(id))&&++calls===2)await firstDone;
  return request.apply(navigator.locks,args);
 }});
 try{
  const first=b.loadOutcome(id,'invoke_sdk').then(event=>{bDone();return event;});
  const answers=await Promise.all([first,c.loadOutcome(id,'invoke_sdk')]);
  assert.equal(calls,2,'both documents reached the claim lock');
  const rows=await outcomesOf(b,id);
  assert.equal(rows.length,1,'one UNKNOWN for one interrupted claim');
  assert.deepEqual(answers,[rows[0].event,rows[0].event]);
 }finally{delete navigator.locks.request;b.close();c.close();}
});
