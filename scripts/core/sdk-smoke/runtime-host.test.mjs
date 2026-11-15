import {syntheticTokenMeasurement} from '../synthetic_token_measurement.mjs';
import test from 'node:test';import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';import {execFileSync} from 'node:child_process';import {readFileSync} from 'node:fs';
import {createMemoedRuntime} from '../../../adapters/web/runtime.mjs';
const fixture = JSON.parse(readFileSync(new URL('../../../fixtures/core/runtime-begin.json',import.meta.url),'utf8'));
const cli = fileURLToPath(new URL('../../../target/debug/'+(process.platform==='win32'?'memoed-cli.exe':'memoed-cli'),import.meta.url));
const core = request => JSON.parse(execFileSync(cli,{input:JSON.stringify(request),timeout:5000,maxBuffer:4194304}));
function journal() {
 const claims=new Set(),outcomes=[];let saved=null;
 return {outcomes,load:async()=>structuredClone(saved),
  loadOutcome:async(id,kind)=>structuredClone(outcomes.find(row=>row.effect.id===id&&row.effect.kind===kind)?.event??null),
  commit:async(expected,result)=>{if((saved?.state.revision??0)!==expected)return false;saved=structuredClone(result);return true;},
  claim:async(id,expected)=>{if(saved?.state.revision!==expected||saved.state.pending?.id!==id||claims.has(id))return false;claims.add(id);return true;},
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
