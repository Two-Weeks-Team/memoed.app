/** Chrome hybrid Goal (D-21, chrome-hybrid-contract.md): actual Rust Core
 * through the CLI, the pinned Firebase port with a stubbed firebase/ai model,
 * a stubbed Chrome LanguageModel and the synthetic web authority double
 * (cloud-fixture.mjs). Synthetic only: no provider, model, server or network.
 * Not live inference, server or real-host evidence. */
import assert from 'node:assert/strict';
import test from 'node:test';
import {core,documents,environment,process_bytes,rows,sdkStub} from './companion-fixture.mjs';
import {APP_ID,OWNER,POLICIES,SESSION,WORKSPACE,credentials,webAuthorityDouble} from './cloud-fixture.mjs';
import {createDeviceKeyPair,createWebAuthority,deviceKey,enrollWebDevice,signDeviceReceipt} from '../src/cloud/web-authority.ts';
import {CLOUD_MODEL,HYBRID_PROFILE,hybridConfiguration,hybridMode,runCloudGoal} from '../src/cloud/cloud-goal-run.ts';
import {runHybridGoal} from '../src/cloud/hybrid-goal-run.ts';
import {runChromeGoal} from '../src/chrome-goal-run.ts';
import {canonicalJson,sha256Hex} from '../src/sdk-session.ts';

const makeGoal=(question='parking')=>({id:crypto.randomUUID(),deadline:Date.now()+45_000,question,excerpt:'Check the parking sign before dawn.',locale:'en'});
const plan=goal=>JSON.stringify({type:'plan',steps:[{tool:'get_evidence',sources:[{originalId:'reading:'+goal.id,revision:1}]}]});
const trace=()=>({runId:null,permits:0,claims:0,dispatches:0,sentAtMs:null,verified:0,settled:null,provenance:null,model:null,error:null});
const ANSWER=['Reference with no confirmed visit: Check the parking sign before dawn.'];

/** A stubbed SDK that records the InferenceMode of every model the port builds. */
function sdk(options){
 const stub=sdkStub(options),modes=[],build=stub.firebaseAi.getGenerativeModel;
 stub.firebaseAi={...stub.firebaseAi,getGenerativeModel:(ai,params)=>{modes.push(params.mode);return build(ai,params);}};
 return {...stub,modes,get total(){return stub.total;}};
}
/** The page's local model: `availability` per locale, or no LanguageModel at all. */
function localModel(availability={en:'available'}){
 const counts={availability:0,create:0,localMeasure:0,fetch:0};
 const provider=availability&&Object.assign(async()=>{},{
  availability:async options=>{counts.availability++;return availability[options.expectedInputs[0].languages[0]]??'unavailable';},
  create:async()=>{counts.create++;throw new Error('MUST_NOT_CREATE');}});
 const env={...environment,navigator:{...environment.navigator,userActivation:{isActive:true,hasBeenActive:true}},LanguageModel:provider||undefined};
 return {counts,env,
  port:{measureLocalInput:async()=>{counts.localMeasure++;return {totalTokens:10,contextWindow:4096};},measureLocalOutput:async()=>({totalTokens:5})},
  /** Installs the page globals the pinned port reads; fetch is forbidden (the SDK is stubbed). */
  async with(run){
   const saved=Object.fromEntries(['LanguageModel','fetch'].map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));
   if(provider)globalThis.LanguageModel=provider;else delete globalThis.LanguageModel;
   globalThis.fetch=async()=>{counts.fetch++;throw new Error('NETWORK_FORBIDDEN');};
   try{return await run();}
   finally{for(const [name,descriptor] of Object.entries(saved))if(descriptor)Object.defineProperty(globalThis,name,descriptor);else delete globalThis[name];}
  }};
}
async function setup({consent={value:true},deny}={}){
 const server=webAuthorityDouble({deny});
 const key=await deviceKey(await createDeviceKeyPair());
 const enrolled=await enrollWebDevice({ownerId:OWNER,workspaceId:WORKSPACE,sessionId:SESSION,firebaseAppId:APP_ID,key,credentials:await credentials(),send:server.send});
 const registration={ownerId:OWNER,workspaceId:WORKSPACE,sessionId:SESSION,requesterId:enrolled.requesterId,generation:1,firebaseAppId:APP_ID,
  authorityOrigin:'https://api.memoed.test',publicKey:key.publicKey,policies:POLICIES};
 const authority=createWebAuthority({ownerId:OWNER,workspaceId:WORKSPACE,sessionId:SESSION,key,credentials,
  requireCurrent:()=>{if(!consent.value)throw Object.assign(new Error('consent_withdrawn'),{code:'consent_withdrawn'});},send:server.send});
 return {server,authority,consent,
  host:(stub,local,extra={})=>({process_bytes,firebaseAi:stub.firebaseAi,createAi:stub.createAi,sdkVersion:'13.3.0',authority,registration,
   signReceipt:values=>signDeviceReceipt(key,values),consented:()=>consent.value,environment:local.env,port:local.port,...extra})};
}
const operations=server=>server.log.filter(r=>r.operation!=='issue_device_challenge').map(r=>r.operation);
/** The server grants, permits and claims before the SDK call and verifies both outcomes after it. */
function assertAuthority(s,t){
 assert.ok(t.permits>=1);assert.equal(t.claims,2);assert.equal(t.verified,2);assert.equal(s.server.receipts,2);assert.equal(t.settled,true);
 const ops=operations(s.server);
 assert.deepEqual(ops.slice(2,6),['question_scope_ready','register_scope','acquire_lease','snapshot']);
 assert.ok(ops.indexOf('claim_measurement')<ops.indexOf('question_verify_measurement'));
 assert.ok(ops.indexOf('reserve')<ops.indexOf('claim_dispatch'));
 assert.ok(ops.indexOf('claim_dispatch')<ops.indexOf('question_verify_invocation'));
}

test('hybridMode: PREFER only with cloud consent, ONLY_ON_DEVICE otherwise',()=>{
 assert.equal(hybridMode(true),'prefer_on_device');
 for(const value of [false,undefined,null,'true',1])assert.equal(hybridMode(value),'only_on_device');
 const configuration=hybridConfiguration('13.3.0',{localApi:true,localReady:true,secureContext:true});
 assert.equal(configuration.mode,'prefer_on_device');assert.equal(configuration.modelProfile.id,HYBRID_PROFILE);
 assert.equal(configuration.modelProfile.cloudModel,CLOUD_MODEL);assert.equal(configuration.modelProfile.localModel,'chrome-managed');
 assert.deepEqual(configuration.bounds.map(b=>[b.mode,b.maximum,b.cloudMaximum]),[['prefer_on_device',1,1]]);
});

test('Core route decision for the hybrid configuration: OfficialHybrid for a ready model or an absent API, CloudOnly otherwise',()=>{
 const decide=local=>{
  const c=hybridConfiguration('13.3.0',local),b=c.bounds[0];
  const response=core({schemaVersion:1,operation:'runtime_policy',policy:{host:c.host,mode:c.mode,cloudAllowed:true,localAllowed:c.localAllowed,
   task:'plan',features:[],transportId:c.transportId,modelProfile:c.modelProfile,
   input:{inputTokenUpperBound:1024,outputTokens:256,imageCount:0,audioMs:0,videoMs:0,documentCount:0,serializedBytes:8192},
   dispatchBound:{maximum:b.maximum,cloudMaximum:b.cloudMaximum,evidenceId:b.evidenceId,binding:{platform:'chrome',surface:'firebase_web',sdkVersion:'13.3.0',
    mode:b.mode,task:'plan',features:[],transportId:c.transportId,modelProfileId:c.modelProfile.id,modelConfigDigest:b.configDigest}},
   remainingGoalAttempts:2,remainingStageAttempts:1}});
  assert.equal(response.ok,true,JSON.stringify(response));
  return [response.result.route,response.result.mode,response.result.reservedCloudAttempts];
 };
 assert.deepEqual(decide({localApi:true,localReady:true,secureContext:true}),['official_hybrid','prefer_on_device',1]);
 // sdk_cloud_fallback (policy.rs): no API in the realm, PREFER is still handed to the SDK, which then has no on-device adapter.
 assert.deepEqual(decide({localApi:false,localReady:false,secureContext:true}),['official_hybrid','prefer_on_device',1]);
 // An API whose model is not ready: Core narrows to the explicit cloud-only mode before any SDK call.
 assert.deepEqual(decide({localApi:true,localReady:false,secureContext:true}),['cloud_only','only_in_cloud',1]);
});

test('no consent: the request runs ONLY_ON_DEVICE locally, with no PREFER object and no server call',async()=>{
 const s=await setup({consent:{value:false}}),before=s.server.log.length,local=localModel();
 // The cloud-page SDK must stay untouched; the local run gets its own ONLY_ON_DEVICE SDK.
 const cloudStub=sdk({text:'{}',source:'IN_CLOUD'});
 const localStubs=[];
 for(const [guard,expected] of [[true,'answered'],[false,'deferred:no_cloud_guard']]){
  const goal=makeGoal();
  const localStub=sdk({text:plan(goal),source:'ON_DEVICE',chromeAdapter:{mode:cloudStub.firebaseAi.InferenceMode.ONLY_ON_DEVICE}});
  localStubs.push(localStub);
  const localHost={process_bytes,firebaseAi:localStub.firebaseAi,createAi:localStub.createAi,sdkVersion:'13.3.0',environment:local.env,port:local.port,
   noCloudGuard:()=>guard};
  const result=await local.with(()=>runHybridGoal(goal,new AbortController().signal,
   s.host(cloudStub,local,{runLocal:(g,signal)=>runChromeGoal(g,signal,localHost)}),trace()));
  assert.equal(result.status==='answered'?'answered':result.status+':'+result.reason,expected,'guard '+guard);
  if(guard)assert.deepEqual(result.lines,ANSWER);
 }
 // The guarded local run answered on the device; every model it built was ONLY_ON_DEVICE, with no countTokens.
 assert.equal(localStubs[0].calls.generateContent,1);assert.equal(localStubs[0].calls.countTokens,0);
 assert.deepEqual([...new Set(localStubs[0].modes)],[cloudStub.firebaseAi.InferenceMode.ONLY_ON_DEVICE]);
 // Without the page's no-cloud guard the local run is refused before any SDK object.
 assert.equal(localStubs[1].total,0);
 assert.equal(cloudStub.total,0);assert.equal(cloudStub.modes.length,0);
 assert.equal(s.server.log.length,before,'no authority request');assert.equal(local.counts.fetch,0);
});

test('consent and a ready local model: PREFER_ON_DEVICE, answered on the device, provenance recorded from inferenceSource',async()=>{
 const s=await setup(),goal=makeGoal(),local=localModel(),stub=sdk({text:plan(goal),source:'ON_DEVICE'}),t=trace();
 const docs=documents(),store=await docs.open();
 const result=await local.with(()=>runHybridGoal(goal,new AbortController().signal,s.host(stub,local,{store,runLocal:()=>assert.fail('no local delegation')}),t));
 assert.deepEqual(result,{status:'answered',lines:ANSWER});
 // Every model the port built (measurement and generation) is the official PREFER mode; one generation, no app re-call.
 assert.deepEqual([...new Set(stub.modes)],[stub.firebaseAi.InferenceMode.PREFER_ON_DEVICE]);
 assert.equal(stub.calls.generateContent,1);assert.equal(t.dispatches,1);
 // Core's PREFER measurement: Chrome's local tokenizer and the SDK countTokens (cloud under PREFER, see contract §2.4).
 assert.equal(local.counts.localMeasure,1);assert.equal(stub.calls.countTokens,1);
 assert.equal(t.cloudMeasured,true);
 assert.equal(t.requestedMode,'prefer_on_device');assert.equal(t.selectedMode,'prefer_on_device');
 assert.equal(t.provenance,'on_device');assert.equal(t.fallbackObserved,false);assert.equal(t.localAvailability,'available');
 assert.equal(t.answerStatus,'grounded_evidence');assert.equal(t.answerReason,null);
 const published=await store.loadRun(goal.id);
 assert.equal(published.view.artifact.answer.status,'grounded_evidence');
 assert.equal(published.state.artifact.answer.visited,false);assert.equal(published.state.artifact.answer.placeId,null);
 assertAuthority(s,t);
 // The Core journal (sealed Companion store) keeps the SDK's provenance with the generation outcome.
 const events=[];
 for(const [rowKey] of rows(docs,'outcomes')){
  const id=JSON.parse(rowKey)[1];
  for(const kind of ['measure_input','invoke_sdk']){
   const outcome=await store.outcome(id,await sha256Hex(canonicalJson({ownerId:OWNER,route:'companion_cloud',runId:goal.id,effectId:id,kind})));
   if(outcome)events.push(JSON.parse(outcome.eventJson));
  }
 }
 const returned=events.filter(e=>e.type==='sdk_returned');
 assert.equal(returned.length,1);assert.equal(returned[0].provenance,'on_device');
 store.close();assert.equal(local.counts.fetch,0);
});

test('consent, PREFER, and the SDK answers in the cloud: fallback observed from inferenceSource, still one generation',async()=>{
 const s=await setup(),goal=makeGoal(),local=localModel(),stub=sdk({text:plan(goal),source:'IN_CLOUD'}),t=trace();
 const result=await local.with(()=>runHybridGoal(goal,new AbortController().signal,s.host(stub,local,{runLocal:()=>assert.fail('no local delegation')}),t));
 assert.deepEqual(result,{status:'answered',lines:ANSWER});
 assert.deepEqual([...new Set(stub.modes)],[stub.firebaseAi.InferenceMode.PREFER_ON_DEVICE]);
 assert.equal(stub.calls.generateContent,1,'the app never re-calls the cloud');
 assert.equal(t.provenance,'in_cloud');assert.equal(t.selectedMode,'prefer_on_device');assert.equal(t.fallbackObserved,true);
 assert.equal(t.model,CLOUD_MODEL);assertAuthority(s,t);
});

test('consent and no LanguageModel API: Core keeps PREFER and the SDK takes its own cloud branch',async()=>{
 const s=await setup(),goal=makeGoal(),local=localModel(null),stub=sdk({text:plan(goal),source:'IN_CLOUD'}),t=trace();
 const result=await local.with(()=>runHybridGoal(goal,new AbortController().signal,s.host(stub,local,{runLocal:()=>assert.fail('no local delegation')}),t));
 assert.deepEqual(result,{status:'answered',lines:ANSWER});
 assert.deepEqual([...new Set(stub.modes)],[stub.firebaseAi.InferenceMode.PREFER_ON_DEVICE]);
 assert.equal(local.counts.localMeasure,0,'no local measurement without an API');assert.equal(stub.calls.countTokens,1);
 assert.equal(t.localAvailability,'api_missing');assert.equal(t.selectedMode,'prefer_on_device');
 assert.equal(t.provenance,'in_cloud');assert.equal(t.fallbackObserved,true);assertAuthority(s,t);
});

for(const availability of ['downloadable','downloading','unavailable'])
test(`consent and a local model that is ${availability}: Core narrows to ONLY_IN_CLOUD before the SDK call (no SDK fallback claimed)`,async()=>{
 const s=await setup(),goal=makeGoal(),local=localModel({en:availability}),stub=sdk({text:plan(goal),source:'IN_CLOUD'}),t=trace();
 const result=await local.with(()=>runHybridGoal(goal,new AbortController().signal,s.host(stub,local,{runLocal:()=>assert.fail('no local delegation')}),t));
 assert.deepEqual(result,{status:'answered',lines:ANSWER});
 assert.deepEqual([...new Set(stub.modes)],[stub.firebaseAi.InferenceMode.ONLY_IN_CLOUD]);
 assert.equal(local.counts.localMeasure,0);assert.equal(local.counts.create,0,'no download started');
 assert.equal(t.requestedMode,'prefer_on_device');assert.equal(t.selectedMode,'only_in_cloud');
 assert.equal(t.provenance,'in_cloud');assert.equal(t.fallbackObserved,false);assert.equal(t.localAvailability,availability);
 assertAuthority(s,t);
});

for(const failsCloud of [false,true])test(`a local measurement readiness race keeps only the later terminal diagnostic (cloud fails: ${failsCloud})`,async()=>{
 const s=await setup(),goal=makeGoal(),local=localModel(),stub=sdk({text:plan(goal),source:'IN_CLOUD'}),t=trace();
 local.port.measureLocalInput=async()=>{throw new Error('LOCAL_MEASUREMENT_UNAVAILABLE');};
 if(failsCloud)stub.firebaseAi.getGenerativeModel=()=>({countTokens:async()=>{throw new stub.firebaseAi.AIError(stub.firebaseAi.AIErrorCode.ERROR,'Error fetching from https://synthetic.invalid/SECRET: AppCheck: HTTP status: 403. (appCheck/fetch-status-error)');}});
 const result=await local.with(()=>runHybridGoal(goal,new AbortController().signal,s.host(stub,local),t));
 if(failsCloud){
  assert.deepEqual(result,{status:'deferred',reason:'no_cloud_answer'});
  assert.deepEqual(t.sdkFailure,{stage:'count_tokens',name:'FirebaseError',code:'error',causeCode:'appCheck/fetch-status-error',httpStatus:403});
  assert.equal(t.dispatches,0);assert.equal(t.permits,0);
 }else{assert.equal(result.status,'answered');assert.equal(t.sdkFailure,undefined);}
 assert.equal(JSON.stringify(t).includes('SECRET'),false);
});

test('consent withdrawn after the dispatch claim: no generateContent on either branch',async()=>{
 const s=await setup(),goal=makeGoal(),local=localModel(),stub=sdk({text:plan(goal),source:'ON_DEVICE'}),t=trace();
 const host=s.host(stub,local,{runLocal:()=>assert.fail('no local delegation')});
 const submit=s.authority.submit;
 host.authority={...s.authority,async submit(command){const r=await submit(command);if(command.operation==='claim_dispatch')s.consent.value=false;return r;}};
 assert.deepEqual(await local.with(()=>runHybridGoal(goal,new AbortController().signal,host,t)),{status:'cancelled',reason:'consent_withdrawn'});
 assert.equal(stub.calls.generateContent,0);assert.equal(t.dispatches,0);
 assert.equal(s.server.log.some(r=>r.operation==='question_verify_invocation'),false);
});

test('a denied grant stops the hybrid Goal before any local observation, measurement or SDK call',async()=>{
 const s=await setup({deny:new Set(['question_scope_ready'])}),goal=makeGoal(),local=localModel(),stub=sdk({text:plan(goal)});
 assert.deepEqual(await local.with(()=>runHybridGoal(goal,new AbortController().signal,s.host(stub,local,{runLocal:()=>assert.fail('no local delegation')}))),
  {status:'deferred',reason:'authority_denied'});
 assert.equal(stub.total,0);assert.equal(local.counts.availability,0);assert.equal(local.counts.localMeasure,0);
});

test('regression: the cloud-only route is unchanged (ONLY_IN_CLOUD only, no local observation)',async()=>{
 const s=await setup(),goal=makeGoal(),local=localModel(),stub=sdk({text:plan(goal),source:'IN_CLOUD'}),t=trace();
 const result=await local.with(()=>runCloudGoal(goal,new AbortController().signal,s.host(stub,local),t));
 assert.deepEqual(result,{status:'answered',lines:ANSWER});
 assert.deepEqual([...new Set(stub.modes)],[stub.firebaseAi.InferenceMode.ONLY_IN_CLOUD]);
 assert.equal(local.counts.availability,0);assert.equal(local.counts.localMeasure,0);
 assert.equal(t.requestedMode,'only_in_cloud');assert.equal(t.selectedMode,'only_in_cloud');assert.equal(t.fallbackObserved,false);
 assert.equal(t.localAvailability,undefined);assertAuthority(s,t);
});

test('regression: a cloud-only answer that came from the device is not accepted',async()=>{
 const s=await setup(),goal=makeGoal(),local=localModel(),stub=sdk({text:plan(goal),source:'ON_DEVICE'}),t=trace();
 const result=await local.with(()=>runCloudGoal(goal,new AbortController().signal,s.host(stub,local),t));
 assert.notEqual(result.status,'answered');assert.equal(t.provenance,'on_device');
});
