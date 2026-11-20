/** PR-C2 restart and tab-move recovery: a new companion document opens the
 * same store. A completed outcome is returned as is, an interrupted claim is
 * UNKNOWN (or a measurement failure) exactly once and never re-run, a live
 * claim held by another document is never closed, and the lease and single
 * deadline are never reset. Synthetic only (see companion-fixture.mjs). */
import test from 'node:test';import assert from 'node:assert/strict';
import {OWNER,advance,ask,bound,companionDocument,companionInput,core,documents,execute,fixture,flight,holdOpen,localHarness,localInput,lockHeld,lockName,post,requesterWindow,rows,sdkStub,unknownOf,until} from './companion-fixture.mjs';
import {companionLocalJournal,restoreCompanionLocalRun,startCompanionLocalRun} from '../src/local-run.ts';

for(const stage of ['measure','invoke'])test(`${stage}: after a restart or a tab move the completed outcome is returned as is`,async()=>{
 const docs=documents(),requester=requesterWindow(),h=flight(companionInput(),stage),effect=h.result.effect,message=await bound(effect);
 const a=await companionDocument(docs,{opener:requester});
 const done=await ask(a,requester,execute(message));assert.equal(done.result.status,'executed');
 a.end(); // the document restarts
 const b=await companionDocument(docs,{opener:requester});
 // The tab moves to another window: a new document, and the requester
 // reconnects from a new window of the same origin.
 const moved=requesterWindow(),c=await companionDocument(docs,{opener:moved});
 for(const [doc,from] of [[b,requester],[c,moved]]){
  const again=await ask(doc,from,execute(message));
  assert.equal(again.result.status,'recorded');assert.equal(again.effectId,effect.id);
  assert.equal(JSON.stringify(again.result.envelope),JSON.stringify(done.result.envelope));assert.deepEqual(again.result.receipt,done.result.receipt);
  assert.equal(doc.stub.total,0,'nothing executes again');
 }
 assert.equal(rows(docs,'outcomes').size,1);
 assert.equal(advance(h,(await ask(c,moved,execute(message))).result.envelope).ok,true,'actual Core accepts the recorded envelope');
 b.end();c.end();
});

for(const stage of ['measure','invoke'])test(`${stage}: an interrupted claim is UNKNOWN exactly once in the next documents and never re-run`,async()=>{
 const docs=documents(),requester=requesterWindow(),h=flight(companionInput(),stage),effect=h.result.effect,message=await bound(effect),hold=holdOpen();
 const a=await companionDocument(docs,{opener:requester,stub:sdkStub({gate:hold.gate})});
 const body=execute(message);post(a,requester,body);await a.stub.started;
 a.end(); // the document goes away mid-call
 assert.equal(a.stub.calls.signals.at(-1).aborted,true,'the abandoned SDK call is aborted with the store');
 // Two documents (a restart and a moved tab) receive the redelivery at once.
 const [b,c]=await Promise.all([companionDocument(docs,{opener:requester}),companionDocument(docs,{opener:requester})]);
 const answers=await Promise.all([ask(b,requester,execute(message)),ask(c,requester,execute(message))]);
 assert.equal(rows(docs,'outcomes').size,1,'one UNKNOWN for one interrupted claim');
 assert.ok(answers.some(r=>r.result.status==='recorded'),JSON.stringify(answers.map(r=>r.result.status)));
 for(const r of answers){
  assert.ok(['recorded','in_progress'].includes(r.result.status),r.result.status);
  if(r.result.status==='recorded')assert.deepEqual(r.result.envelope,unknownOf(effect));
 }
 assert.equal(b.stub.total+c.stub.total,0,'the interrupted call is never executed again');
 hold.release();
 const d=await companionDocument(docs,{opener:requester}),later=await ask(d,requester,execute(message));
 assert.equal(later.result.status,'recorded');assert.deepEqual(later.result.envelope,unknownOf(effect));assert.equal(d.stub.total,0);
 assert.equal(advance(h,later.result.envelope).ok,true,'actual Core accepts the UNKNOWN envelope');
 for(const x of [b,c,d])x.end();
});

test('a live claim held by another document is never closed; its outcome is adopted afterwards',async()=>{
 const docs=documents(),requester=requesterWindow(),effect=flight(companionInput(),'invoke').result.effect,message=await bound(effect),hold=holdOpen();
 const a=await companionDocument(docs,{opener:requester,stub:sdkStub({gate:hold.gate})});
 const body=execute(message);post(a,requester,body);await a.stub.started;
 const moved=requesterWindow(),b=await companionDocument(docs,{opener:moved}); // a second tab of the companion
 for(let i=0;i<2;i++){
  const busy=await ask(b,moved,execute(message));
  assert.deepEqual(busy.result,{status:'in_progress',reason:'claimed_by_live_document'});
 }
 assert.equal(rows(docs,'outcomes').size,0);assert.equal(b.stub.total,0);assert.equal(a.stub.calls.signals[0].aborted,false);
 hold.release();const done=(await requester.reply(body.requestId)).message;assert.equal(done.result.status,'executed');
 const adopted=await ask(b,moved,execute(message));
 assert.equal(adopted.result.status,'recorded');assert.equal(JSON.stringify(adopted.result.envelope),JSON.stringify(done.result.envelope));
 assert.equal(b.stub.total,0);a.end();b.end();
});

test('a restart resets neither the deadline nor the lease: the capability window stays the original one',async()=>{
 const docs=documents(),requester=requesterWindow(),effect=flight(companionInput(),'invoke').result.effect,message=await bound(effect);
 const a=await companionDocument(docs,{opener:requester});
 const done=await ask(a,requester,execute(message));a.end();
 assert.equal(done.result.envelope.request.deadlineMs,effect.request.deadlineMs);
 assert.equal(done.result.envelope.request.leaseGeneration,effect.request.leaseGeneration);
 // A document started long after the run began still measures the original
 // deadline: a redelivery at it is refused, not given a fresh window.
 const b=await companionDocument(docs,{opener:requester,now:()=>effect.request.deadlineMs});
 assert.deepEqual((await ask(b,requester,execute(message))).result,{status:'rejected',reason:'expired'});
 // Neither can a capability re-signed with a later deadline reopen it.
 const extended=await bound(effect,{deadlineMs:effect.request.deadlineMs+60000,expiresAtMs:effect.request.deadlineMs+60000});
 const c=await companionDocument(docs,{opener:requester,now:()=>effect.request.deadlineMs+1});
 assert.deepEqual((await ask(c,requester,execute(extended))).result,{status:'rejected',reason:'deadline'});
 assert.equal(b.stub.total+c.stub.total,0);assert.equal(rows(docs,'outcomes').size,1);
 b.end();c.end();
});

// ---------------------------------------------- companion-local run recovery

test('local run store: run-state CAS, a claim only at the current revision, outcomes bound to their claim',async()=>{
 const docs=documents(),store=await docs.open(),begun=core(localInput()).result,runId=begun.state.spec.runId;
 assert.equal(await store.loadRun(runId),null);
 assert.equal(await store.commitRun(runId,0,begun),true);
 assert.equal(await store.commitRun(runId,0,begun),false,'a second commit at the same revision loses the CAS');
 assert.deepEqual(await store.loadRun(runId),begun);
 await assert.rejects(store.commitRun(runId,1,begun),/INVALID_RUN_STATE/);
 const id=begun.state.pending.id,nonce='synthetic-local-nonce-0001';
 assert.deepEqual(await store.admit(id,'b'.repeat(64),nonce,{runId,revision:begun.state.revision+1}),{state:'stale'});
 assert.equal(rows(docs,'claims').size,0,'no claim after a newer run state');
 assert.deepEqual(await store.admit(id,'b'.repeat(64),nonce,{runId,revision:begun.state.revision}),{state:'claimed'});
 await store.recordOutcome(id,'b'.repeat(64),{eventJson:JSON.stringify({type:'authority_refreshed',effectId:id}),receipt:null,receiptError:null});
 assert.equal(await store.outcome(id,'c'.repeat(64)),null,'another binding sees no outcome');
 assert.equal(JSON.parse((await store.outcome(id,'b'.repeat(64))).eventJson).effectId,id);
 assert.equal(await store.closeIfInterrupted(id,'b'.repeat(64),{eventJson:'{}',receipt:null,receiptError:null}),'recorded');
 store.close();
});

/** A local run whose first generation is held open in document A. */
async function interruptedLocalRun(docs){
 const hold=holdOpen(),h=localHarness({gate:hold.gate}),store=await docs.open(),input=localInput();
 const running=h.with(()=>startCompanionLocalRun({...h.options({store}),...input})).catch(error=>({error}));
 await h.stub.started;
 const saved=await store.loadRun(input.spec.runId);
 assert.equal(saved.state.pending.kind,'invoke_sdk');
 return {hold,h,store,input,running,pending:saved.state.pending,started:saved.state};
}
test('local run: an interrupted generation is UNKNOWN once after a restart, never re-run, lease and deadline kept',async()=>{
 const docs=documents(),{hold,store,input,running,pending,started}=await interruptedLocalRun(docs);
 store.close(); // document A ends mid-generation
 const b=localHarness(),storeB=await docs.open();
 const generated=[];b.options=(base=>o=>({...base(o),port:{...base(o).port,observeResponse:async effect=>{generated.push(effect.id);return {};}}}))(b.options);
 const result=await b.with(()=>restoreCompanionLocalRun({...b.options({store:storeB}),runId:input.spec.runId}));
 assert.equal(result.status,'ran');
 const outcome=await storeB.outcome(pending.id);
 assert.deepEqual(JSON.parse(outcome.eventJson),{type:'sdk_failed',effectId:pending.id,error:'unknown',noDispatchVerified:false});
 assert.equal(generated.includes(pending.id),false,'the interrupted generation is not dispatched again');
 assert.equal(result.view.ledger.unknown,1);
 for(const field of ['deadlineMs','stopAtMs','lease'])assert.deepEqual(result.state.spec[field],started.spec[field],field+' is not reset');
 assert.deepEqual(result.state.spec,started.spec);
 // Another restart applies nothing twice.
 storeB.close();
 const c=localHarness(),storeC=await docs.open();
 const again=await c.with(()=>restoreCompanionLocalRun({...c.options({store:storeC}),runId:input.spec.runId}));
 assert.equal(again.view.ledger.unknown,1);assert.equal(again.generationCalls,0);assert.equal(c.stub.calls.generateContent,0);
 assert.deepEqual(again.state.spec,started.spec);
 hold.release();
 // Document A's store closed under it: neither its return nor UNKNOWN is
 // durable there, so it reports a failure instead of throwing.
 assert.deepEqual(await running,{status:'failed',reason:'outcome_not_durable',generationCalls:1},'document A could not keep its late return');
 assert.deepEqual(JSON.parse((await storeC.outcome(pending.id)).eventJson),JSON.parse(outcome.eventJson),'the UNKNOWN stays the outcome');
 storeC.close();
});
test('local run: a live generation in another document is never closed; its outcome is applied later',async()=>{
 const docs=documents(),{hold,h,store,input,running,pending}=await interruptedLocalRun(docs);
 const b=localHarness(),storeB=await docs.open();
 const waiting=await b.with(()=>restoreCompanionLocalRun({...b.options({store:storeB}),runId:input.spec.runId}));
 assert.equal(waiting.status,'ran');assert.equal(waiting.generationCalls,0);assert.equal(b.stub.total,0);
 assert.equal(await storeB.outcome(pending.id),null,'the live claim is not closed as UNKNOWN');
 assert.equal(waiting.state.pending?.id,pending.id);
 hold.release();await running;
 const recorded=JSON.parse((await storeB.outcome(pending.id)).eventJson);
 assert.equal(recorded.type,'sdk_returned');assert.equal(h.stub.calls.generateContent>=1,true);
 storeB.close();store.close();
 const c=localHarness(),storeC=await docs.open();
 const adopted=await c.with(()=>restoreCompanionLocalRun({...c.options({store:storeC}),runId:input.spec.runId}));
 assert.equal(adopted.view.ledger.unknown,0);
 assert.equal(adopted.view.ledger.observedLocal,h.stub.calls.generateContent+c.stub.calls.generateContent);
 storeC.close();
});
test('local run: a claimant that ends between the liveness check and the claim is closed as UNKNOWN, not re-run',async()=>{
 const docs=documents(),{hold,store,input,running,pending}=await interruptedLocalRun(docs);
 const b=localHarness(),storeB=await docs.open(),admit=storeB.admit;
 // Document A is still alive when B looks for a stranded claim, and ends
 // right before B tries to claim the same effect.
 storeB.admit=async(...args)=>{
  if(args[0]===pending.id&&!store.ended){store.ended=true;store.close();await until(async()=>!await lockHeld(lockName(docs,pending.id)),'A released its claim lock');}
  return admit(...args);
 };
 const result=await b.with(()=>restoreCompanionLocalRun({...b.options({store:storeB}),runId:input.spec.runId}));
 assert.equal(result.generationCalls,0);assert.equal(b.stub.calls.generateContent,0);
 assert.deepEqual(JSON.parse((await storeB.outcome(pending.id)).eventJson),{type:'sdk_failed',effectId:pending.id,error:'unknown',noDispatchVerified:false});
 // The UNKNOWN is applied in this same call, not left for a later pump.
 assert.equal(result.view.ledger.unknown,1);assert.notEqual(result.state.pending?.id,pending.id);
 assert.equal(result.view.status,'failed');assert.equal(result.view.reason,'sdk_unknown');
 hold.release();await running;storeB.close();
});
test('local run: a transiently contended claim lock is retried once and the run finishes in the same call',async()=>{
 const docs=documents(),h=localHarness(),store=await docs.open(),admit=store.admit;let contended=0;
 // Another document's check holds the first claim lock briefly, with no claim.
 store.admit=async(id,...rest)=>{
  if(!contended++){const release=await new Promise(granted=>navigator.locks.request(lockName(docs,id),()=>new Promise(done=>granted(done))));setTimeout(release,5);}
  return admit(id,...rest);
 };
 const result=await h.with(()=>startCompanionLocalRun({...h.options({store}),...localInput()}));
 assert.ok(contended>1);assert.equal(result.status,'ran');
 assert.equal(result.view.status,'partial','the run reaches the same end as the uncontended control');assert.equal(result.state.pending,null);
 assert.ok(result.generationCalls>=1);store.close();
});

// The record-failure path (#106 class) of a local run.
async function failingWrites(docs,count){
 const h=localHarness(),store=await docs.open(),generated=[],options=h.options({store});let left=0;
 options.port={...options.port,observeResponse:async effect=>{
  generated.push(effect.id);
  // Arm right after the first generation: its outcome write fails `count` times.
  if(generated.length===1){left=count;globalThis.indexedDB.fault=({database,store:name,op})=>database===docs.database&&name==='outcomes'&&op==='add'&&left-->0?new DOMException('quota','QuotaExceededError'):null;}
  return {};
 }};
 try{return {h,store,generated,result:await h.with(()=>startCompanionLocalRun({...options,...localInput()}))};}
 finally{globalThis.indexedDB.fault=null;}
}
test('local run: an outcome that cannot be written is replaced by UNKNOWN and applied in the same call',async()=>{
 const docs=documents(),{store,generated,result}=await failingWrites(docs,1),first=generated[0];
 assert.equal(result.status,'ran',JSON.stringify(result));
 assert.deepEqual(JSON.parse((await store.outcome(first)).eventJson),{type:'sdk_failed',effectId:first,error:'unknown',noDispatchVerified:false});
 assert.equal(generated.filter(id=>id===first).length,1,'the generation is not repeated');
 assert.equal(result.view.ledger.unknown,1);assert.notEqual(result.state.pending?.id,first);
 assert.equal(await lockHeld(lockName(docs,first)),false,'the claim lock ends');
 store.close();
});
test('local run: if not even UNKNOWN can be written the run fails, the lock ends and the next document closes the claim once',async()=>{
 const docs=documents(),{store,generated,result}=await failingWrites(docs,2),first=generated[0];
 assert.deepEqual(result,{status:'failed',reason:'outcome_not_durable',generationCalls:1});
 assert.equal(await store.outcome(first),null);
 assert.equal(await lockHeld(lockName(docs,first)),false,'no lock is left held');
 const b=localHarness(),storeB=await docs.open(),again=[];
 const options=b.options({store:storeB});options.port={...options.port,observeResponse:async effect=>{again.push(effect.id);return {};}};
 const restored=await b.with(()=>restoreCompanionLocalRun({...options,runId:localInput().spec.runId}));
 assert.equal(restored.status,'ran');assert.equal(restored.view.ledger.unknown,1);
 assert.deepEqual(JSON.parse((await storeB.outcome(first)).eventJson),{type:'sdk_failed',effectId:first,error:'unknown',noDispatchVerified:false});
 assert.equal(again.includes(first),false,'never generated again');
 store.close();storeB.close();
});

// The local journal on its own (the store path the pump uses).
const runState=(begun,revision,pending)=>({...structuredClone(begun),state:{...structuredClone(begun.state),revision,pending}});
test('local journal: a claim for a run that moved on takes no lock, and a run that moves on meanwhile is stale',async()=>{
 const docs=documents(),store=await docs.open(),begun=core(localInput()).result,runId=begun.state.spec.runId,x={id:runId+':5',kind:'measure_input'};
 let admits=0;const admit=store.admit;store.admit=async(...args)=>{admits++;return admit(...args);};
 const journal=companionLocalJournal(store,OWNER,runId);
 assert.equal(await store.commitRun(runId,0,runState(begun,1,x)),true);assert.equal(await store.commitRun(runId,1,runState(begun,2,x)),true);
 // Revision 1 is gone: no admission is attempted at all.
 assert.equal(await journal.claim(x.id,1),false);assert.equal(admits,0);
 // Revision 2 is current when checked, and moves on before the admission.
 store.admit=async(...args)=>{admits++;await store.commitRun(runId,2,runState(begun,3,x));return admit(...args);};
 assert.equal(await journal.claim(x.id,2),false);assert.equal(admits,1);
 assert.equal(rows(docs,'claims').size,0,'no claim follows a newer run state');assert.equal(rows(docs,'nonces').size,0);
 store.admit=admit;assert.equal(await journal.claim(x.id,3),true);
 store.close();
});
test('local journal: only the pending SDK effect, with its kind, is closed as UNKNOWN',async()=>{
 const docs=documents(),a=await docs.open(),begun=core(localInput()).result,runId=begun.state.spec.runId,id=runId+':5';
 assert.equal(await a.commitRun(runId,0,runState(begun,1,{id,kind:'measure_input'})),true);
 assert.equal(await companionLocalJournal(a,OWNER,runId).claim(id,1),true);
 a.close(); // the claimant ends
 const b=await docs.open(),journal=companionLocalJournal(b,OWNER,runId);
 assert.equal(await b.commitRun(runId,1,runState(begun,2,{id:runId+':6',kind:'measure_input'})),true);
 assert.equal(await journal.loadOutcome(id,'measure_input'),null,'not the pending effect');
 assert.equal(await b.commitRun(runId,2,runState(begun,3,{id,kind:'invoke_sdk'})),true);
 assert.equal(await journal.loadOutcome(id,'measure_input'),null,'not the pending kind');
 assert.equal(await b.outcome(id),null);
 assert.equal(await b.commitRun(runId,3,runState(begun,4,{id,kind:'measure_input'})),true);
 assert.deepEqual(await journal.loadOutcome(id,'measure_input'),{type:'input_measurement_failed',effectId:id,error:'unknown'});
 b.close();
});
test('closeIfInterrupted never closes a claim made under another binding',async()=>{
 const docs=documents(),a=await docs.open(),id='synthetic-goal-1:5';
 assert.deepEqual(await a.admit(id,'b'.repeat(64),'synthetic-binding-nonce-01'),{state:'claimed'});a.close();
 const b=await docs.open(),record={eventJson:JSON.stringify({type:'input_measurement_failed',effectId:id,error:'unknown'}),receipt:null,receiptError:null};
 assert.equal(await b.closeIfInterrupted(id,'c'.repeat(64),record),'binding_mismatch');assert.equal(await b.outcome(id),null);
 assert.equal(await b.closeIfInterrupted(id,'b'.repeat(64),record),'closed');b.close();
});

test('local restore refuses a run that is not this owner\'s CloudAI=false run, before any effect',async()=>{
 const docs=documents(),store=await docs.open(),h=localHarness();
 const cloud=core(structuredClone(fixture)).result;assert.equal(cloud.state.spec.scope.cloudAi,true);
 assert.equal(await store.commitRun(cloud.state.spec.runId,0,cloud),true);
 assert.deepEqual(await h.with(()=>restoreCompanionLocalRun({...h.options({store}),runId:cloud.state.spec.runId})),{status:'refused',reason:'not_local_only',generationCalls:0});
 const local=core(localInput(i=>{i.spec.runId='synthetic-goal-2';})).result;
 assert.equal(await store.commitRun('synthetic-goal-2',0,local),true);
 assert.deepEqual(await h.with(()=>restoreCompanionLocalRun({...h.options({store}),ownerId:'synthetic-other-owner',runId:'synthetic-goal-2'})),{status:'refused',reason:'owner',generationCalls:0});
 assert.equal(h.stub.total,0);assert.equal(h.counts.localMeasure,0);assert.equal(rows(docs,'claims').size,0,'no effect was claimed');
 store.close();
});
test('local restore recovers without the document conditions but generates nothing without them',async()=>{
 const docs=documents(),{hold,store,input,running,pending}=await interruptedLocalRun(docs);
 store.close();
 const b=localHarness({activation:null}),storeB=await docs.open();
 const result=await b.with(()=>restoreCompanionLocalRun({...b.options({store:storeB}),runId:input.spec.runId}));
 assert.equal(result.status,'ran');assert.equal(result.view.ledger.unknown,1,'the interrupted claim is closed');
 assert.notEqual(result.state.pending?.id,pending.id);b.assertNoGeneration(result,'no activation');
 hold.release();await running;storeB.close();
});
test('local run: a restore at the original deadline expires without generating',async()=>{
 const docs=documents(),{hold,store,input,running,started}=await interruptedLocalRun(docs);
 store.close();
 const b=localHarness(),storeB=await docs.open();b.state.now=started.spec.deadlineMs;
 const result=await b.with(()=>restoreCompanionLocalRun({...b.options({store:storeB}),runId:input.spec.runId}));
 assert.equal(result.status,'ran');b.assertNoGeneration(result,'after the deadline');assert.equal(b.counts.localMeasure,0);
 assert.equal(result.view.status,'expired',JSON.stringify(result.view));
 assert.deepEqual(result.state.spec,started.spec);
 hold.release();await running;storeB.close();
});
