import {syntheticTokenMeasurement} from '../synthetic_token_measurement.mjs';
import test from 'node:test';import assert from 'node:assert/strict';import * as firebaseAi from 'firebase/ai';
import {execFileSync} from 'node:child_process';import {readFileSync} from 'node:fs';import {fileURLToPath} from 'node:url';
const {createFirebaseSdkPort}=await import(process.env.MEMOED_PORT_TEST_MODULE??new URL('../../../adapters/web/firebase-port.mjs',import.meta.url));
const fixture=JSON.parse(readFileSync(new URL('../../../fixtures/core/runtime-begin.json',import.meta.url),'utf8'));
const core=request=>JSON.parse(execFileSync(fileURLToPath(new URL('../../../target/debug/'+(process.platform==='win32'?'memoed-cli.exe':'memoed-cli'),import.meta.url)),{input:JSON.stringify(request)}));
function transition(h,event,now=1100){const result=core({schemaVersion:1,operation:'runtime_advance',state:h.result.state,expectedRevision:h.result.state.revision,nowMs:now,authority:{...h.authority,observedAtMs:now},event});assert.equal(result.ok,true);h.result=result.result;return h;}
function flight(input=fixture,measurementOnly=false){const started=core(input);const authority={ownerId:'synthetic-owner',scopeDigest:'synthetic-scope-1',epoch:1,sourceRevision:1,cloudAi:input.spec.scope.cloudAi,sync:false,share:false,deleted:false,observedAtMs:1100,leaseGeneration:1,serverSequence:1,sourceVersions:[]};
 const h={result:started.result,authority};transition(h,{type:'authority_refreshed',effectId:h.result.effect.id});
 if(measurementOnly)return h;
 transition(h,syntheticTokenMeasurement(h.result.effect,1100));transition(h,{type:'reservation_committed',effectId:h.result.effect.id,receiptId:'r-1'});return h;}

function effect(){return flight().result.effect;}

test('measurement failure diagnostics keep only fixed stage, allowed SDK identifiers and numeric status',async()=>{
 const e=flight(fixture,true).result.effect,seen=[];
 const error=Object.assign(new Error('SECRET token prompt body'),{name:'FirebaseError',code:'appCheck/fetch-status-error',customData:{httpStatus:403,token:'SECRET'}});
 let generations=0;
 const sdk={...firebaseAi,getGenerativeModel:()=>({countTokens:async()=>{throw error;},generateContent:()=>{generations++;}})};
 const result=await createFirebaseSdkPort({firebaseAi:sdk,createAi:()=>({}),sdkVersion:'13.3.0',clock:()=>1200,onFailure:d=>seen.push(d)})(e);
 assert.deepEqual(result,{type:'input_measurement_failed',effectId:e.id,error:'unknown'});
 assert.deepEqual(seen,[{stage:'count_tokens',name:'FirebaseError',code:'appCheck/fetch-status-error',httpStatus:403}]);
 assert.equal(generations,0);assert.equal(JSON.stringify(seen).includes('SECRET'),false);
});
test('unrecognized error identifiers and nonnumeric status never enter failure diagnostics',async()=>{
 const e=flight(fixture,true).result.effect,seen=[];
 const error=Object.assign(new Error('SECRET'),{name:'SECRET owner',code:'SECRET token',customData:{httpStatus:'403 SECRET'}});
 const result=await createFirebaseSdkPort({firebaseAi,createAi:()=>{throw error;},sdkVersion:'13.3.0',clock:()=>1200,onFailure:d=>seen.push(d)})(e);
 assert.deepEqual(result,{type:'input_measurement_failed',effectId:e.id,error:'unknown'});
 assert.deepEqual(seen,[{stage:'create_ai',name:null,code:null,httpStatus:null}]);
});
for(const [inner,statusText] of [['fetch-status-error','HTTP status: 403.'],['initial-throttle','403 error. Attempts allowed again after SECRET'],['throttled','403 error. Attempts allowed again after SECRET']])
test(`the pinned AIError wrapper retains only the App Check ${inner} identifier and status`,async()=>{
 const e=flight(fixture,true).result.effect,seen=[];
 const error=new firebaseAi.AIError(firebaseAi.AIErrorCode.ERROR,`Error fetching from https://synthetic.invalid/SECRET: AppCheck: ${statusText} (appCheck/${inner}). SECRET prompt token`);
 const sdk={...firebaseAi,getGenerativeModel:()=>({countTokens:async()=>{throw error;}})};
 const result=await createFirebaseSdkPort({firebaseAi:sdk,createAi:()=>({}),sdkVersion:'13.3.0',clock:()=>1200,onFailure:d=>seen.push(d)})(e);
 assert.equal(result.error,'unknown');
 assert.deepEqual(seen,[{stage:'count_tokens',name:'FirebaseError',code:'error',causeCode:'appCheck/'+inner,httpStatus:403}]);
 assert.equal(JSON.stringify(seen).includes('SECRET'),false);
});
for(const observer of [()=>{throw new Error('OBSERVER');},async()=>{throw new Error('OBSERVER');}])
test('a failed diagnostic callback cannot replace the original SDK outcome',async()=>{
 const e=flight(fixture,true).result.effect;
 const result=await createFirebaseSdkPort({firebaseAi,createAi:()=>{throw new TypeError('ORIGINAL');},sdkVersion:'13.3.0',clock:()=>1200,onFailure:observer})(e);
 assert.deepEqual(result,{type:'input_measurement_failed',effectId:e.id,error:'unknown'});
 await new Promise(resolve=>setImmediate(resolve));
});
/** A Chrome LanguageModel stand-in: the port re-asks availability right before
 * ONLY_ON_DEVICE generation. Returns the observed availability options. */
async function withLanguageModel(availability,run){
 const descriptor=Object.getOwnPropertyDescriptor(globalThis,'LanguageModel'),asked=[];
 globalThis.LanguageModel=Object.assign(async()=>{},{availability:async o=>{asked.push(o);return typeof availability==='function'?availability(o):availability;}});
 try{return await run(asked);}finally{if(descriptor)Object.defineProperty(globalThis,'LanguageModel',descriptor);else delete globalThis.LanguageModel;}
}
test('bad payload hash never initializes AI or dispatches the actual official SDK',async()=>{
 const e=effect();e.request.payload.content.prompt+=' tampered';let initialized=0;
 const invoke=createFirebaseSdkPort({firebaseAi,createAi:()=>{initialized++;throw new Error('MUST_NOT_INITIALIZE');},sdkVersion:'13.3.0',clock:()=>1200});
 const result=await invoke(e);assert.equal(result.error,'invalid_response');assert.equal(result.noDispatchVerified,true);assert.equal(initialized,0);
});
test('ONLY_ON_DEVICE host guard runs before SDK object creation even though the SDK can fall through',async()=>{
 const e=effect();e.request.mode='only_on_device';let initialized=0;
 const invoke=createFirebaseSdkPort({firebaseAi,createAi:()=>{initialized++;throw new Error('MUST_NOT_INITIALIZE');},sdkVersion:'13.3.0',clock:()=>1200,localGuard:async()=>false});
 const result=await invoke(e);assert.equal(result.error,'unsupported');assert.equal(result.noDispatchVerified,true);assert.equal(initialized,0);
});
test('expired request cannot create an SDK object',async()=>{
 const e=effect();let initialized=0;
 const invoke=createFirebaseSdkPort({firebaseAi,createAi:()=>{initialized++;},sdkVersion:'13.3.0',clock:()=>e.request.deadlineMs});
 assert.equal((await invoke(e)).error,'deadline');assert.equal(initialized,0);
});

for(const measuring of [true,false])test(`internal ${measuring?'measurement':'generation'} timeout reports deadline with an unaborted outer signal`,async()=>{
 const e=flight(fixture,measuring).result.effect;e.request.deadlineMs=1220;
 const outer=new AbortController();let calls=0;
 const untilAborted=signal=>new Promise((resolve,reject)=>{
  calls++;signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
 });
 const sdk={...firebaseAi,getGenerativeModel:(_ai,params)=>({
  countTokens:(_request,options)=>untilAborted(options.signal),
  generateContent:()=>untilAborted(params.onDeviceParams.promptOptions.signal)
 })};
 const execute=createFirebaseSdkPort({firebaseAi:sdk,createAi:()=>({}),sdkVersion:'13.3.0',clock:()=>1200});
 // AbortSignal.timeout alone does not keep a Node process alive.
 const keepAlive=setTimeout(()=>{},1000);
 try{
  const event=await execute(e,{signal:outer.signal});
  assert.equal(event.type,measuring?'input_measurement_failed':'sdk_failed');
  assert.equal(event.error,'deadline');assert.equal(outer.signal.aborted,false);assert.equal(calls,1);
  if(!measuring)assert.equal(event.noDispatchVerified,false);
 }finally{clearTimeout(keepAlive);}
});

function measuredPort(h,{tokens=100}={}) {
 let counted=0,generated=0,params,tokenRequest;
 const model={countTokens:async request=>{counted++;tokenRequest=request;return {totalTokens:tokens};},
  generateContent:async()=>{generated++;return {response:{inferenceSource:firebaseAi.InferenceSource.IN_CLOUD,candidates:[{finishReason:'STOP'}],text:()=>'{"type":"plan","steps":[]}'}};}};
 const sdk={...firebaseAi,getGenerativeModel:(ai,p)=>{params=p;return model;}};
 const invoke=createFirebaseSdkPort({firebaseAi:sdk,createAi:()=>({}),sdkVersion:'13.3.0',clock:()=>1200});
 return {invoke,counters:()=>({counted,generated,params,tokenRequest})};
}
test('Core preflight narrows an unready PREFER route to one cloud measurement and dispatch',async()=>{
 for(const preferred of ['prefer_on_device','prefer_in_cloud']){
  const input=structuredClone(fixture);input.configuration.mode=preferred;input.configuration.localAllowed=true;
  Object.assign(input.configuration.host,{localApi:true,localReady:false,userActivation:true,noCloudGuardVerified:true});
  input.configuration.modelProfile.localModel='chrome-managed';
  input.configuration.bounds=[{...input.configuration.bounds[0],mode:preferred,maximum:preferred==='prefer_in_cloud'?2:1}];
  const h=flight(input,true);let localCalls=0,counted=0,generated=0;const modes=[];
  const sdk={...firebaseAi,getGenerativeModel:(_ai,params)=>{
   modes.push(params.mode);return {countTokens:async()=>{counted++;return {totalTokens:100};},
    generateContent:async()=>{generated++;return {response:{inferenceSource:firebaseAi.InferenceSource.IN_CLOUD,candidates:[{finishReason:'STOP'}],text:()=>'{"type":"plan","steps":[]}'}};}};
  }};
  const execute=createFirebaseSdkPort({firebaseAi:sdk,createAi:()=>({}),sdkVersion:'13.3.0',clock:()=>1200,
   measureLocalInput:async()=>{localCalls++;throw new Error('LOCAL_MEASUREMENT_NOT_READY');}});
  assert.equal(h.result.effect.request.mode,'only_in_cloud');
  const measured=await execute(h.result.effect);assert.equal(measured.type,'input_measured');
  assert.deepEqual(measured.measurements.map(m=>m.method),['firebase_cloud_count_tokens']);transition(h,measured,1200);
  assert.equal(h.result.effect.kind,'reserve_attempts');
  transition(h,{type:'reservation_committed',effectId:h.result.effect.id,receiptId:'cloud-subset'},1200);
  const returned=await execute(h.result.effect);assert.equal(returned.type,'sdk_returned');transition(h,returned,1200);
  assert.deepEqual(modes,[firebaseAi.InferenceMode.ONLY_IN_CLOUD,firebaseAi.InferenceMode.ONLY_IN_CLOUD]);
  assert.equal(localCalls,0);assert.equal(counted,1);assert.equal(generated,1);assert.equal(h.result.state.ledger.logicalCalls,1);
 }
});
test('a local measurement readiness race rechecks authority before Core selects the cloud subset',async()=>{
 for(const preferred of ['prefer_on_device','prefer_in_cloud']){
  const input=structuredClone(fixture);input.configuration.mode=preferred;input.configuration.localAllowed=true;
  Object.assign(input.configuration.host,{localApi:true,localReady:true,userActivation:true,noCloudGuardVerified:true});
  input.configuration.modelProfile.localModel='chrome-managed';input.configuration.modelProfile.thinkingLevel=null;
  input.configuration.bounds=[{...input.configuration.bounds[0],mode:preferred,maximum:preferred==='prefer_in_cloud'?2:1}];
  const h=flight(input,true);let localCalls=0,counted=0,generated=0;
  const sdk={...firebaseAi,getGenerativeModel:()=>({countTokens:async()=>{counted++;return {totalTokens:100};},
   generateContent:async()=>{generated++;return {response:{inferenceSource:firebaseAi.InferenceSource.IN_CLOUD,candidates:[{finishReason:'STOP'}],text:()=>'{"type":"plan","steps":[]}'}};}})};
  const execute=createFirebaseSdkPort({firebaseAi:sdk,createAi:()=>({}),sdkVersion:'13.3.0',clock:()=>1200,
   measureLocalInput:async()=>{localCalls++;throw new Error('LOCAL_MEASUREMENT_NOT_READY');}});
  const failed=await execute(h.result.effect);assert.equal(failed.type,'input_measurement_failed');assert.equal(failed.localUnavailable,true);
  const oldId=h.result.effect.id;transition(h,failed,1200);assert.equal(h.result.effect.kind,'refresh_authority');
  assert.equal(counted,0);assert.equal(generated,0);assert.equal(h.result.state.reservations.length,0);
  const revoked=structuredClone(h);revoked.authority.cloudAi=false;
  transition(revoked,{type:'authority_refreshed',effectId:revoked.result.effect.id},1200);
  assert.equal(revoked.result.effect,null);assert.equal(revoked.result.state.ledger.logicalCalls,0);
  const expired=structuredClone(h);
  transition(expired,{type:'authority_refreshed',effectId:expired.result.effect.id},input.spec.deadlineMs);
  assert.equal(expired.result.effect,null);assert.equal(expired.result.state.ledger.logicalCalls,0);
  transition(h,{type:'authority_refreshed',effectId:h.result.effect.id},1200);
  assert.equal(h.result.effect.kind,'measure_input');assert.notEqual(h.result.effect.id,oldId);assert.equal(h.result.effect.request.mode,'only_in_cloud');
  transition(h,await execute(h.result.effect),1200);assert.equal(h.result.effect.kind,'reserve_attempts');
  transition(h,{type:'reservation_committed',effectId:h.result.effect.id,receiptId:'readiness-race-cloud'},1200);
  transition(h,await execute(h.result.effect),1200);
  assert.equal(localCalls,1);assert.equal(counted,1);assert.equal(generated,1);assert.equal(h.result.state.ledger.logicalCalls,1);
 }
});
test('an absent Web API preserves official PREFER through cloud measurement and the bound SDK request',async()=>{
 assert.equal(globalThis.LanguageModel,undefined);
 for(const platform of ['chrome','windows']){
  const input=structuredClone(fixture);input.configuration.mode='prefer_on_device';input.configuration.localAllowed=true;
  Object.assign(input.configuration.host,{platform,localApi:false,localReady:false,companionApi:platform==='windows',secureContext:platform==='chrome'});
  input.configuration.modelProfile.localModel='chrome-managed';
  if(platform==='windows')input.configuration.transportId='node-sdk-stdio-v1';
  input.configuration.bounds=[{...input.configuration.bounds[0],mode:'prefer_on_device'}];
  const h=flight(input,true),p=measuredPort(h);
  assert.equal(h.result.effect.request.mode,'prefer_on_device');assert.equal(h.result.effect.request.localApiUnavailable,true);
  transition(h,await p.invoke(h.result.effect),1200);assert.equal(h.result.effect.kind,'reserve_attempts');
  assert.equal(h.result.effect.intent.localApiUnavailable,true);
  transition(h,{type:'reservation_committed',effectId:h.result.effect.id,receiptId:'api-absent'},1200);
  assert.equal(h.result.effect.request.localApiUnavailable,true);
  transition(h,await p.invoke(h.result.effect),1200);
  assert.equal(p.counters().counted,1);assert.equal(p.counters().generated,1);
  assert.equal(p.counters().params.mode,firebaseAi.InferenceMode.PREFER_ON_DEVICE);
 }
});
test('the absent-API SDK guard rejects a provider that appears before or during AI initialization',async()=>{
 const descriptor=Object.getOwnPropertyDescriptor(globalThis,'LanguageModel');
 try{
  for(const duringInitialization of [false,true]){
   delete globalThis.LanguageModel;let initialized=0,modelCreated=0;
   const e=flight(fixture,true).result.effect;e.request.mode='prefer_on_device';e.request.localApiUnavailable=true;
   if(!duringInitialization)globalThis.LanguageModel={availability:async()=> 'available'};
   const sdk={...firebaseAi,getGenerativeModel:()=>{modelCreated++;throw new Error('UNMEASURED_LOCAL_PROVIDER');}};
   const invoke=createFirebaseSdkPort({firebaseAi:sdk,sdkVersion:'13.3.0',clock:()=>1200,createAi:async()=>{initialized++;globalThis.LanguageModel={availability:async()=> 'available'};return {};}});
   const event=await invoke(e);assert.equal(event.error,'unsupported');assert.equal(modelCreated,0);assert.equal(initialized,duringInitialization?1:0);
  }
 }finally{if(descriptor)Object.defineProperty(globalThis,'LanguageModel',descriptor);else delete globalThis.LanguageModel;}
});
test('an unsupported cloud count is not reported as local unavailability or automatically repeated',async()=>{
 const input=structuredClone(fixture);input.configuration.mode='prefer_on_device';input.configuration.localAllowed=true;
 Object.assign(input.configuration.host,{localApi:true,localReady:true,userActivation:true,noCloudGuardVerified:true});
 input.configuration.modelProfile.localModel='chrome-managed';input.configuration.bounds=[{...input.configuration.bounds[0],mode:'prefer_on_device'}];
 const h=flight(input,true);let counted=0;
 const sdk={...firebaseAi,getGenerativeModel:()=>({countTokens:async()=>{counted++;throw Object.assign(new Error('CLOUD_UNSUPPORTED'),{code:'ai/unsupported'});}})};
 const execute=createFirebaseSdkPort({firebaseAi:sdk,createAi:()=>({}),sdkVersion:'13.3.0',clock:()=>1200,measureLocalInput:async()=>({totalTokens:100})});
 const failed=await execute(h.result.effect);assert.equal(failed.localUnavailable??false,false);transition(h,failed,1200);
 assert.equal(h.result.state.status,'failed');assert.equal(h.result.effect,null);assert.equal(counted,1);assert.equal(h.result.state.ledger.logicalCalls,0);
});
test('the actual Core denies oversized measured input before any reservation or generation',async()=>{
 const h=flight(fixture,true),p=measuredPort(h,{tokens:99999});const event=await p.invoke(h.result.effect);
 assert.equal(event.type,'input_measured');transition(h,event,1200);
 assert.equal(h.result.state.reason,'input_token_limit_exceeded');assert.equal(h.result.state.reservations.length,0);
 assert.equal(p.counters().counted,1);assert.equal(p.counters().generated,0);
});
test('token measurement and generation are separate effects selected by actual Rust admission',async()=>{
 const h=flight(fixture,true),p=measuredPort(h);const measuredEffect=structuredClone(h.result.effect);
 const measured=await p.invoke(measuredEffect);assert.equal(measured.type,'input_measured');assert.equal(p.counters().generated,0);
 transition(h,measured,1200);assert.equal(h.result.effect.kind,'reserve_attempts');
 transition(h,{type:'reservation_committed',effectId:h.result.effect.id,receiptId:'r-1'},1200);
 const event=await p.invoke(h.result.effect);const c=p.counters();
 assert.equal(event.type,'sdk_returned');assert.equal(c.counted,1);assert.equal(c.generated,1);
 assert.equal(c.tokenRequest.contents[0].parts[0].text,measuredEffect.request.payload.content.prompt);
 assert.deepEqual(c.tokenRequest.generationConfig.responseJsonSchema,measuredEffect.request.payload.content.schema);
 assert.deepEqual(c.params.onDeviceParams.promptOptions.responseConstraint,h.result.effect.request.payload.content.schema);
 assert(c.params.onDeviceParams.promptOptions.signal instanceof AbortSignal);assert(c.params.onDeviceParams.createOptions.signal instanceof AbortSignal);
 assert.equal(c.params.promptOptions,undefined);
});
test('an SDK invocation without the Rust input-verified effect flag cannot initialize or generate',async()=>{
 const e=effect();delete e.inputVerified;let initialized=0,generated=0;
 const sdk={...firebaseAi,getGenerativeModel:()=>({generateContent:async()=>{generated++;throw new Error('MUST_NOT_GENERATE');}})};
 const invoke=createFirebaseSdkPort({firebaseAi:sdk,createAi:()=>{initialized++;return {};},sdkVersion:'13.3.0',clock:()=>1200});
 const event=await invoke(e);assert.equal(event.error,'input_rejected');assert.equal(generated,0);assert.equal(initialized,0);
});
test('local output uses an independently bound tokenizer observation and retains unmeasured responses',async()=>{await withLanguageModel('available',async()=>{
 for(const available of [true,false]){
  const input=structuredClone(fixture);input.spec.scope.cloudAi=false;
  input.configuration.mode='only_on_device';input.configuration.localAllowed=true;
  Object.assign(input.configuration.host,{localApi:true,localReady:true,userActivation:true,noCloudGuardVerified:true});
  input.configuration.modelProfile.localModel='chrome-managed';input.configuration.modelProfile.thinkingLevel=null;
  input.configuration.bounds=[{...input.configuration.bounds[0],mode:'only_on_device',cloudMaximum:0}];
  const h=flight(input),raw='{"type":"plan","steps":[]}'+ ' '.repeat(700);let measured=0,generated=0;
  const sdk={...firebaseAi,getGenerativeModel:(_ai,p)=>({chromeAdapter:{mode:p.mode},generateContent:async()=>{generated++;return {response:{inferenceSource:firebaseAi.InferenceSource.ON_DEVICE,text:()=>raw}};}})};
  const execute=createFirebaseSdkPort({firebaseAi:sdk,createAi:()=>({}),sdkVersion:'13.3.0',clock:()=>1200,localGuard:async()=>true,
   measureLocalOutput:async(request,text)=>{assert.equal(text,raw);assert.equal(request.payload.sha256,h.result.effect.request.payload.sha256);measured++;if(!available)throw new Error('MEASURE_UNAVAILABLE');return {totalTokens:8,contextWindow:9216};}});
  const event=await execute(h.result.effect);assert.equal(event.type,'sdk_returned');assert.equal(event.rawOutput,raw);
  transition(h,event,1200);assert.equal(measured,1);assert.equal(generated,1);assert.equal(h.result.state.ledger.committed,1);
  if(available){assert.equal(h.result.effect.kind,'refresh_authority');assert.equal(event.observation.outputTokenUpperBound.totalTokens,8);}
  else{assert.equal(h.result.state.reason,'local_output_tokens_unverified');assert.equal(event.observation.outputTokenUpperBound,null);}
 }
});
});

test('local-only profiles with no cloud model measure without AI initialization and generate with a local-only SDK placeholder',async()=>{await withLanguageModel('available',async()=>{
 const input=structuredClone(fixture);input.configuration.mode='only_on_device';input.spec.scope.cloudAi=false;
 input.configuration.localAllowed=true;Object.assign(input.configuration.host,{localApi:true,localReady:true,userActivation:true,noCloudGuardVerified:true});
 input.configuration.modelProfile.cloudModel=null;input.configuration.modelProfile.localModel='chrome-managed';input.configuration.modelProfile.thinkingLevel=null;
 input.configuration.bounds=[{...input.configuration.bounds[0],mode:'only_on_device',cloudMaximum:0}];
 const h=flight(input,true);let initialized=0,constructed=0,localMeasurements=0,cloudCalls=0,generated=0;
 const sdk={...firebaseAi,getGenerativeModel:(_ai,params)=>{
  constructed++;assert.equal(params.mode,firebaseAi.InferenceMode.ONLY_ON_DEVICE);
  if(!params.inCloudParams.model)throw new Error('NO_MODEL');
  return {chromeAdapter:{mode:params.mode},countTokens:async()=>{cloudCalls++;throw new Error('MUST_NOT_COUNT_CLOUD');},generateContent:async()=>{generated++;return {response:{inferenceSource:firebaseAi.InferenceSource.ON_DEVICE,text:()=>'{"type":"plan","steps":[]}'}};}};
 }};
 const execute=createFirebaseSdkPort({firebaseAi:sdk,createAi:async()=>{initialized++;return {};},sdkVersion:'13.3.0',clock:()=>1200,localGuard:async()=>true,
  measureLocalInput:async()=>{localMeasurements++;return {totalTokens:12};},measureLocalOutput:async()=>({totalTokens:8})});
 const measured=await execute(h.result.effect);assert.equal(measured.type,'input_measured');
 assert.equal(localMeasurements,1);assert.equal(initialized,0);assert.equal(constructed,0);assert.equal(cloudCalls,0);
 transition(h,measured,1200);transition(h,{type:'reservation_committed',effectId:h.result.effect.id,receiptId:'local-only'},1200);
 const returned=await execute(h.result.effect);assert.equal(returned.type,'sdk_returned');assert.equal(returned.provenance,'on_device');
 assert.equal(initialized,1);assert.equal(constructed,1);assert.equal(generated,1);assert.equal(cloudCalls,0);
});
});

function localFlight(locale,measurementOnly=true){
 const input=structuredClone(fixture);input.spec.locale=locale;input.spec.scope.cloudAi=false;
 input.configuration.mode='only_on_device';input.configuration.localAllowed=true;
 Object.assign(input.configuration.host,{localApi:true,localReady:true,userActivation:true,noCloudGuardVerified:true});
 input.configuration.modelProfile.localModel='chrome-managed';input.configuration.modelProfile.thinkingLevel=null;
 input.configuration.bounds=[{...input.configuration.bounds[0],mode:'only_on_device',cloudMaximum:0}];
 return flight(input,measurementOnly);
}
test('local availability, measurement and generation options carry only the Core-bound locale',async()=>{
 const {measureChromeInput}=await import(process.env.MEMOED_PORT_TEST_MODULE??new URL('../../../adapters/web/firebase-port.mjs',import.meta.url));
 const saved=['isSecureContext','navigator','LanguageModel'].map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]);
 try{
  for(const locale of ['ko','en']){
   const seen=[];
   Object.defineProperty(globalThis,'isSecureContext',{value:true,configurable:true});
   Object.defineProperty(globalThis,'navigator',{value:{userAgentData:{brands:[{brand:'Google Chrome',version:'157'}]}},configurable:true});
   globalThis.LanguageModel=Object.assign(async()=>{},{availability:async o=>{seen.push(o);return 'available';},
    create:async o=>{seen.push(o);return {contextUsage:0,contextWindow:9216,measureContextUsage:async()=>5,destroy(){}};}});
   const h=localFlight(locale);assert.equal(h.result.effect.request.locale,locale);
   assert.equal((await measureChromeInput(h.result.effect.request)).totalTokens,5);
   const e=localFlight(locale,false).result.effect;let params;
   const sdk={...firebaseAi,getGenerativeModel:(_ai,p)=>{params=p;return {chromeAdapter:{mode:p.mode},generateContent:async()=>({response:{inferenceSource:firebaseAi.InferenceSource.ON_DEVICE,text:()=>'{"type":"plan","steps":[]}'}})};}};
   const execute=createFirebaseSdkPort({firebaseAi:sdk,createAi:()=>({}),sdkVersion:'13.3.0',clock:()=>1200,localGuard:async()=>true,measureLocalOutput:async()=>({totalTokens:3})});
   assert.equal((await execute(e)).type,'sdk_returned');seen.push(params.onDeviceParams.createOptions);
   assert.equal(seen.length,4);// measure availability+create, invoke re-check, SDK createOptions
   for(const o of seen)assert.deepEqual([o.expectedInputs,o.expectedOutputs],[[{type:'text',languages:[locale]}],[{type:'text',languages:[locale]}]]);
  }
 }finally{for(const [k,d] of saved)if(d)Object.defineProperty(globalThis,k,d);else delete globalThis[k];}
});
test('an A1 schema identity that disagrees with the hashed payload or lacks a local locale never initializes the SDK',async()=>{
 const run=async(mutate,expected,{local=false}={})=>{
  const e=local?localFlight('ko',false).result.effect:effect();mutate(e.request);let initialized=0;
  const invoke=createFirebaseSdkPort({firebaseAi,createAi:()=>{initialized++;throw new Error('MUST_NOT_INITIALIZE');},sdkVersion:'13.3.0',clock:()=>1200,localGuard:async()=>true});
  const event=await invoke(e);assert.equal(event.error,expected);assert.equal(event.noDispatchVerified,true);assert.equal(initialized,0);
 };
 await run(r=>{r.schemaId='plan@2';},'unsupported');
 await run(r=>{r.task='explain';},'unsupported');
 await run(r=>{r.locale=r.locale==='ko'?'en':'ko';},'invalid_response');
 await run(r=>{r.locale='fr';},'invalid_response');
 // Identity locale stripped from a local request: no session, no English default.
 await run(r=>{delete r.locale;},'invalid_response',{local:true});
 // A restored request without any A1 field keeps its contract, but a local
 // session still needs a confirmed language: unsupported, not English.
 const {createHash}=await import('node:crypto');
 const ordered=v=>Array.isArray(v)?v.map(ordered):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,ordered(v[k])])):v;
 const rehash=r=>{r.payload.sha256=createHash('sha256').update(JSON.stringify(ordered(r.payload.content))).digest('hex');};
 const legacy=r=>{for(const k of ['schemaId','locale','sourceRevision'])delete r[k];for(const k of ['schemaId','locale','promptVersion','validatorVersion'])delete r.payload.content[k];rehash(r);};
 await run(legacy,'unsupported',{local:true});
 // Counter-examples whose payload hash is recomputed, so only the A1 check can refuse them.
 await run(r=>{r.payload.content.schemaId='explain@1';rehash(r);},'invalid_response');
 await run(r=>{r.payload.content.schema.properties.type.enum=['explain'];rehash(r);},'invalid_response');
 await run(r=>{r.payload.content.promptVersion='plan@1:ko:prompt@1';rehash(r);},'invalid_response');
 await run(r=>{delete r.sourceRevision;},'invalid_response');
 // Like Core request_contract_matches: legacy means every A1 field is absent.
 await run(r=>{legacy(r);r.sourceRevision=1;},'invalid_response');
 await run(r=>{legacy(r);r.payload.content.validatorVersion='plan@1:en:validator@1';rehash(r);},'invalid_response');
});

// Real pinned-SDK errors: @firebase/ai 3.1.0 AIError keeps the bare AIErrorCode.
const {AIError,AIErrorCode}=firebaseAi;
const sdkError=(code,status)=>new AIError(code,'synthetic '+code,status===undefined?undefined:{status,statusText:'synthetic'});
async function failWith(error,{local=false,measuring=false}={}){
 const e=local?localFlight('en',measuring).result.effect:flight(fixture,measuring).result.effect;
 const thrower=async()=>{throw error;};
 // A local model carries the ChromeAdapter the pinned SDK builds for ONLY_ON_DEVICE.
 const sdk={...firebaseAi,getGenerativeModel:(_ai,p)=>({countTokens:thrower,generateContent:thrower,
  ...(local?{chromeAdapter:{mode:p.mode}}:{})})};
 const execute=createFirebaseSdkPort({firebaseAi:sdk,createAi:()=>({}),sdkVersion:'13.3.0',clock:()=>1200,localGuard:async()=>true,
  measureLocalInput:async()=>{throw error;}});
 return execute(e);
}
test('real SDK AIError codes and the port\'s own ai/ codes map to the same SdkFailure classes',async()=>{
 assert.equal(sdkError(AIErrorCode.UNSUPPORTED).code,'unsupported');
 for(const [error,expected] of [
  [sdkError(AIErrorCode.UNSUPPORTED),'unsupported'],[Object.assign(new Error('port'),{code:'ai/unsupported'}),'unsupported'],
  [sdkError(AIErrorCode.API_NOT_ENABLED),'unsupported'],[sdkError(AIErrorCode.API_NOT_ENABLED,403),'permission_denied'],
  [sdkError(AIErrorCode.INVALID_SCHEMA),'invalid_response'],[Object.assign(new Error('port'),{code:'ai/invalid-schema'}),'invalid_response'],
  [sdkError(AIErrorCode.REQUEST_ERROR),'invalid_response'],[Object.assign(new Error('port'),{code:'ai/request-error'}),'invalid_response'],
  [sdkError(AIErrorCode.FETCH_ERROR,429),'rate_limited'],[sdkError(AIErrorCode.FETCH_ERROR,401),'permission_denied'],
  [sdkError(AIErrorCode.FETCH_ERROR,500),'unknown'],[sdkError(AIErrorCode.ERROR),'unknown'],[sdkError(AIErrorCode.RESPONSE_ERROR),'unknown'],
  [sdkError(AIErrorCode.PARSE_FAILED),'unknown']]){
  const event=await failWith(error);
  assert.equal(event.type,'sdk_failed');assert.equal(event.error,expected,`${error.code} ${error.customErrorData?.status??''}`);
  // A cloud route cannot verify non-dispatch from a code: 'unsupported' can
  // also follow a cloud response (mapGenerateContentCandidates).
  assert.equal(event.noDispatchVerified,false);
  const measured=await failWith(error,{measuring:true});
  assert.equal(measured.type,'input_measurement_failed');assert.equal(measured.error,expected);
 }
});
test('a real SDK local refusal is unsupported with no UNKNOWN attempt',async()=>{
 const descriptor=Object.getOwnPropertyDescriptor(globalThis,'LanguageModel');
 // Available at the port's re-check; the SDK itself then refuses.
 globalThis.LanguageModel=Object.assign(async()=>{},{availability:async()=> 'available'});
 try{
  for(const code of [AIErrorCode.UNSUPPORTED,AIErrorCode.API_NOT_ENABLED]){
   const h=localFlight('en',false);const event=await failWith(sdkError(code),{local:true});
   assert.equal(event.error,'unsupported');assert.equal(event.noDispatchVerified,true);
   const e=h.result.effect;transition(h,{...event,effectId:e.id},1200);
   assert.equal(h.result.state.ledger.unknown,0);
  }
  // An HTTP status means a request reached a server: never a verified local refusal.
  for(const [code,status,expected] of [[AIErrorCode.UNSUPPORTED,400,'unsupported'],[AIErrorCode.API_NOT_ENABLED,403,'permission_denied']]){
   const event=await failWith(sdkError(code,status),{local:true});
   assert.equal(event.error,expected);assert.equal(event.noDispatchVerified,false,`${code} ${status}`);
  }
  // Same route, but an error class the SDK can raise after a prompt stays UNKNOWN.
  const h=localFlight('en',false);const event=await failWith(sdkError(AIErrorCode.ERROR),{local:true});
  assert.equal(event.error,'unknown');assert.equal(event.noDispatchVerified,false);
  transition(h,{...event,effectId:h.result.effect.id},1200);assert.equal(h.result.state.ledger.unknown,1);
 }finally{if(descriptor)Object.defineProperty(globalThis,'LanguageModel',descriptor);else delete globalThis.LanguageModel;}
});
// Review reproduction with the real pinned node-build SDK, which registers no
// chromeAdapterFactory and so builds no ChromeAdapter. A videoMetadata response
// makes the SDK throw 'unsupported' after a cloud fetch.
async function nodeBuildRun(effect,{localGuard=async()=>true}={}){
 const {initializeApp,deleteApp}=await import('firebase/app');
 const app=initializeApp({apiKey:'synthetic-key',projectId:'synthetic-project',appId:'1:1:web:synthetic'},'memoed-node-build-'+Date.now()+Math.random());
 const fetchDescriptor=Object.getOwnPropertyDescriptor(globalThis,'fetch');let fetches=0,built,sessions=0,prompts=0;
 globalThis.fetch=async()=>{fetches++;return new Response(JSON.stringify({candidates:[{index:0,finishReason:'STOP',
  content:{role:'model',parts:[{text:'{}',videoMetadata:{startOffset:'0s',endOffset:'1s'}}]}}]}),{status:200,headers:{'content-type':'application/json'}});};
 // A provider global that availability says is ready, but the SDK builds no adapter.
 globalThis.LanguageModel=Object.assign(async()=>{},{availability:async()=> 'available',
  create:async()=>{sessions++;return {prompt:async()=>{prompts++;return '';},destroy(){}};}});
 const sdk={...firebaseAi,getGenerativeModel:(...args)=>built=firebaseAi.getGenerativeModel(...args)};
 try{
  const event=await createFirebaseSdkPort({firebaseAi:sdk,sdkVersion:'13.3.0',clock:()=>1200,localGuard,
   createAi:()=>firebaseAi.getAI(app,{backend:new firebaseAi.GoogleAIBackend()})})(effect);
  return {event,fetches,sessions,prompts,adapter:built?.chromeAdapter};
 }finally{
  delete globalThis.LanguageModel;
  if(fetchDescriptor)Object.defineProperty(globalThis,'fetch',fetchDescriptor);else delete globalThis.fetch;
  await deleteApp(app);
 }
}
test('ONLY_ON_DEVICE without the SDK-built ChromeAdapter is refused before any cloud traffic',async()=>{
 const o=await nodeBuildRun(localFlight('en',false).result.effect);
 assert.equal(o.adapter,undefined);
 assert.deepEqual({fetches:o.fetches,sessions:o.sessions,prompts:o.prompts},{fetches:0,sessions:0,prompts:0});
 assert.equal(o.event.type,'sdk_failed');assert.equal(o.event.error,'unsupported');assert.equal(o.event.noDispatchVerified,true);
});
function preferOnDeviceFlight(){
 const input=structuredClone(fixture);input.configuration.mode='prefer_on_device';input.configuration.localAllowed=true;
 Object.assign(input.configuration.host,{localApi:true,localReady:true,userActivation:true,noCloudGuardVerified:true});
 input.configuration.modelProfile.localModel='chrome-managed';input.configuration.modelProfile.thinkingLevel=null;
 input.configuration.bounds=[{...input.configuration.bounds[0],mode:'prefer_on_device'}];
 return flight(input);
}
test('a cloud-allowed route never verifies non-dispatch from an unsupported thrown after a cloud response',async()=>{
 for(const e of [effect(),preferOnDeviceFlight().result.effect]){
  assert.ok(['only_in_cloud','prefer_on_device'].includes(e.request.mode));
  const o=await nodeBuildRun(e);
  assert.equal(o.adapter,undefined);assert.ok(o.fetches>=1,e.request.mode);
  assert.equal(o.event.type,'sdk_failed');assert.equal(o.event.error,'unsupported');assert.equal(o.event.noDispatchVerified,false,e.request.mode);
 }
});
