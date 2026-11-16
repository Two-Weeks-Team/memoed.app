import {trackedDiffDigest} from './git_digest.mjs';
import {syntheticTokenMeasurement} from './synthetic_token_measurement.mjs';
/** Independent lifecycle invariants across actual CLI and WASM. SDK/Store ports
 * are synthetic; this campaign performs no provider calls or account access. */
import assert from 'node:assert/strict';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {createMemoedRuntime} from '../../adapters/web/runtime.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const require=createRequire(import.meta.url),wasm=require('../../adapters/web/pkg/memoed_wasm.js');
const decoder=new TextDecoder('utf-8',{fatal:true}),encoder=new TextEncoder();
const coreCli=request=>JSON.parse(execFileSync(root+'target/debug/'+(process.platform==='win32'?'memoed-cli.exe':'memoed-cli'),{input:JSON.stringify(request),timeout:5000,maxBuffer:4194304}));
const coreWasm=request=>JSON.parse(decoder.decode(wasm.process_bytes(encoder.encode(JSON.stringify(request)))));
const index=process.argv.indexOf('--seeds'),count=index<0?100:Number(process.argv[index+1]);
assert(Number.isInteger(count)&&count>0&&count<=10000);
const outIndex=process.argv.indexOf('--output'),directory=resolve(outIndex<0?root+'target/runtime-campaigns':process.argv[outIndex+1]);
await mkdir(directory,{recursive:true});
const fixture=JSON.parse(await readFile(root+'fixtures/core/runtime-begin.json','utf8'));
const kinds=['normal','revoked-before-dispatch','expired-before-dispatch','reservation-ack-lost','invalid-output','late-output','cancel-in-flight','cleanup-failure-recovery','wrong-request-identity','cloud-refused'];
function invariants(result){
 const {state,view}=result,l=state.ledger;
 assert(l.reserved+l.committed+l.unknown<=l.limit,'aggregate attempt bound');
 assert(l.logicalCalls<=l.limit,'logical call bound');
 assert(l.observedLocal+l.observedCloud<=l.limit,'observed dispatch bound');
 assert.equal(l.reserved,state.reservations.reduce((n,r)=>n+r.reserved,0));
 assert.equal(l.unknown,state.reservations.reduce((n,r)=>n+r.unknown,0));
 for(const r of state.reservations)assert.equal(r.reserved+r.unknown+r.observedLocal+r.observedCloud+r.verifiedUnused,r.maximum,'reservation conservation');
 if(!['completed','partial'].includes(view.status))assert.equal(view.artifact,null,'no uncommitted view content');
 if(view.canCancel)assert(!['completed','cancelled','expired','failed','invalidated','cleanup_failed','privacy_violation'].includes(view.status));
}
async function scenario(seed,core){
 const kind=kinds[(seed-1)%kinds.length],spec=structuredClone(fixture.spec),configuration=structuredClone(fixture.configuration);
 spec.runId='runtime-seed-'+seed;spec.inputRef='synthetic-input-'+seed;spec.inputText='Synthetic evidence lifecycle case '+seed+'. There are no selected sources.';
 if(kind==='cloud-refused')spec.scope.cloudAi=false;
 let now=1000,saved=null,runtime,sdkCalls=0,commits=0,cleanupCalls=0,entered,release;
 const enteredPromise=new Promise(resolve=>{entered=resolve;});
 const claims=new Set(),outcomes=[],history=[];
 const checked=request=>{const result=core(request);if(result.ok){invariants(result.result);history.push(result.result.view);}return result;};
 const journal={loadOutcome:async(id,kind)=>structuredClone(outcomes.find(row=>(row.effect?.id??row.id)===id&&(row.effect?.kind??row.kind)===kind)?.event??null),load:async()=>structuredClone(saved),commit:async(expected,next)=>{if((saved?.state.revision??0)!==expected)return false;saved=structuredClone(next);return true;},claim:async(id,expected)=>{if(saved?.state.revision!==expected||saved.state.pending?.id!==id||claims.has(id))return false;claims.add(id);return true;},recordOutcome:async(effect,event)=>outcomes.push({id:effect.id,kind:effect.kind,event})};
 const ports={authority:async()=>({ownerId:spec.ownerId,scopeDigest:spec.scope.digest,epoch:kind==='revoked-before-dispatch'&&runtime?.state.pending?.kind==='invoke_sdk'?2:1,
  sourceRevision:1,cloudAi:spec.scope.cloudAi,sync:false,share:false,deleted:false,observedAtMs:now,leaseGeneration:1,serverSequence:1,sourceVersions:[]}),
 execute:async(effect)=>{
  now+=10;
  switch(effect.kind){
   case 'measure_input':return syntheticTokenMeasurement(effect,now);
   case 'refresh_authority':return {type:'authority_refreshed',effectId:effect.id};
   case 'reserve_attempts':if(kind==='reservation-ack-lost')throw new Error('ACK_LOST');if(kind==='expired-before-dispatch')now=47000;return {type:'reservation_committed',effectId:effect.id,receiptId:'synthetic-'+effect.id};
   case 'invoke_sdk':{
    sdkCalls++;entered();
    if(['cancel-in-flight','cleanup-failure-recovery'].includes(kind))await new Promise(resolve=>{release=resolve;});
    if(kind==='late-output')now=47000;
    const request=structuredClone(effect.request);if(kind==='wrong-request-identity')request.leaseGeneration++;
    return {type:'sdk_returned',effectId:effect.id,request,provenance:'in_cloud',observedLocal:0,observedCloud:1,verifiedUnused:0,finishReason:'stop',
     rawOutput:kind==='invalid-output'?'not valid JSON':JSON.stringify(effect.task==='plan'?{type:'plan',steps:[]}:{type:'explain',claim:{placeId:null,visited:false,sources:[]}}),
     observation:{sdkVersion:'13.3.0',modelId:'gemini-3.5-flash-lite',startedAtMs:effect.request.dispatchedAtMs,finishedAtMs:now,traceId:effect.id,usage:null}};
   }
   case 'commit_artifact':commits++;return {type:'host_completed',effectId:effect.id,success:true,receiptId:'synthetic-commit',records:[]};
   case 'cancel_operation':case 'release_reservation':cleanupCalls++;return {type:'cleanup_finished',effectId:effect.id,success:!(kind==='cleanup-failure-recovery'&&cleanupCalls===1)};
   default:throw new Error('UNEXPECTED_EFFECT');
  }
 }};
 runtime=createMemoedRuntime({core:checked,ports,journal,clock:()=>now});await runtime.start(spec,configuration);
 let error=null;
 if(['cancel-in-flight','cleanup-failure-recovery'].includes(kind)){
  const running=runtime.run();await enteredPromise;await runtime.cancel();
  if(kind==='cleanup-failure-recovery'){
   assert.equal(runtime.view.status,'cleanup_failed');assert.equal(runtime.view.canRetryCleanup,true);
   await runtime.send({type:'retry_cleanup'});await runtime.step();
  }
  release();await running;
 }else try{await runtime.run();}catch(e){error=e.message;}
 const expected={normal:'completed','revoked-before-dispatch':'invalidated','expired-before-dispatch':'expired','reservation-ack-lost':'failed','invalid-output':'failed','late-output':'expired','cancel-in-flight':'cancelled','cleanup-failure-recovery':'cancelled','wrong-request-identity':'in_flight','cloud-refused':'deferred'}[kind];
 assert.equal(runtime.view.status,expected,kind);
 if(kind==='wrong-request-identity')assert.equal(error,'invalid_state');else assert.equal(error,null);
 if(['revoked-before-dispatch','expired-before-dispatch','reservation-ack-lost','cloud-refused'].includes(kind))assert.equal(sdkCalls,0,'no unauthorized dispatch');
 if(kind!=='normal')assert.equal(commits,0,'no invalid publication');else{assert.equal(commits,1);assert.equal(sdkCalls,2);assert.equal(runtime.view.artifact.answer.visited,false);}
 assert(sdkCalls<=2,'no model retry');
 if(kind==='reservation-ack-lost'){assert.equal(runtime.state.reason,'host_reservation_unknown');assert.equal(runtime.state.ledger.unknown,1);}
 return {seed,kind,status:runtime.view.status,sdkCalls,commits,cleanupCalls,error,ledger:runtime.state.ledger,historySha256:createHash('sha256').update(JSON.stringify(history)).digest('hex'),outcomesSha256:createHash('sha256').update(JSON.stringify(outcomes)).digest('hex')};
}
const results=[],startedAt=new Date().toISOString();let failures=0;
for(let seed=1;seed<=count;seed++){
 try{const cli=await scenario(seed,coreCli),wasmResult=await scenario(seed,coreWasm);assert.deepEqual(wasmResult,cli,'CLI/WASM full lifecycle parity');results.push({...cli,parity:true});}
 catch(e){failures++;results.push({seed,kind:kinds[(seed-1)%kinds.length],status:'FAIL',error:e.message});console.error('seed',seed,e.message);}
}
const raw=results.map(r=>JSON.stringify(r)).join('\n')+'\n';await writeFile(directory+'/results.jsonl',raw);
const sha=v=>createHash('sha256').update(v).digest('hex');
const sourceHashes={};for(const file of ['Cargo.lock','adapters/web/runtime.mjs','scripts/core/synthetic_token_measurement.mjs','target/debug/'+(process.platform==='win32'?'memoed-cli.exe':'memoed-cli'),'adapters/web/pkg/memoed_wasm_bg.wasm'])sourceHashes[file]=sha(await readFile(root+file));
const summary={sourceHead:execFileSync('git',['rev-parse','HEAD'],{cwd:root}).toString().trim(),trackedDiffSha256:await trackedDiffDigest(root),sourceHashes,runnerSha256:sha(await readFile(fileURLToPath(import.meta.url))),startedAt,finishedAt:new Date().toISOString(),seeds:count,uniqueSyntheticInputs:count,executions:count*2,transports:['actual CLI','actual WASM'],providerCalls:0,authority:'synthetic',failures,resultsSha256:sha(raw),cases:Object.fromEntries(kinds.map(k=>[k,results.filter(r=>r.kind===k).length]))};
await writeFile(directory+'/summary.json',JSON.stringify(summary,null,2)+'\n');console.log(JSON.stringify(summary));if(failures)process.exitCode=1;
