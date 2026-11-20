/** PR-C2 restart and tab-move recovery: a new companion document opens the
 * same store. A completed outcome is returned as is, an interrupted claim is
 * UNKNOWN (or a measurement failure) exactly once and never re-run, a live
 * claim held by another document is never closed, and the lease and single
 * deadline are never reset. Synthetic only (see companion-fixture.mjs). */
import test from 'node:test';import assert from 'node:assert/strict';
import {advance,ask,bound,companionDocument,companionInput,core,documents,execute,flight,holdOpen,localHarness,localInput,lockHeld,lockName,post,requesterWindow,rows,sdkStub,unknownOf,until} from './companion-fixture.mjs';
import {restoreCompanionLocalRun,startCompanionLocalRun} from '../src/local-run.ts';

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
 hold.release();assert.ok((await running).error,'document A could not keep its late return');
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
