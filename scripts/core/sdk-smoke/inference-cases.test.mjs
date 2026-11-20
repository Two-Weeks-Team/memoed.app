// PR-A2: the shared A1 inference cases (fixtures/product/dev/inference-cases.json)
// through the actual Web SDK port and the actual Rust Core. Only the official
// SDK object (firebase/ai getGenerativeModel) and Chrome's LanguageModel are
// stubbed; synthetic data only. This is NOT live/model/device/network evidence.
import test from 'node:test';import assert from 'node:assert/strict';import * as firebaseAi from 'firebase/ai';
import {execFileSync} from 'node:child_process';import {createHash} from 'node:crypto';import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';import {fileURLToPath} from 'node:url';
const port=await import(new URL('../../../adapters/web/firebase-port.mjs',import.meta.url));
const {createFirebaseSdkPort,inferenceReceipt,ROUTE_ORIGINS,TASK_SCHEMA_IDS}=port;
const root=new URL('../../../',import.meta.url);
const doc=JSON.parse(readFileSync(new URL('fixtures/product/dev/inference-cases.json',root),'utf8'));
const fixture=JSON.parse(readFileSync(new URL('fixtures/core/runtime-begin.json',root),'utf8'));
const cli=fileURLToPath(new URL('target/debug/'+(process.platform==='win32'?'memoed-cli.exe':'memoed-cli'),root));
const core=request=>JSON.parse(execFileSync(cli,{input:JSON.stringify(request)}));
const sha256=value=>createHash('sha256').update(value).digest('hex');
const ordered=v=>Array.isArray(v)?v.map(ordered):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,ordered(v[k])])):v;
const CONTEXT='context-first-voice',TARGET='memo-first-note',SOURCE_REVISION=7,BASE_REVISION=3,START_MS=10_000,DEADLINE_MS=100_000;
const mediaBytes=id=>new TextEncoder().encode('memoed-synthetic-media:'+id);

// Cases whose SDK side the Web port cannot produce: the official Web SDK
// surfaces a refusal as a returned SAFETY finish (refusal-finish-safety-en),
// never as an `sdk_failed` "safety"; a cancel is a requester event, no port I/O.
const portable=c=>c.steps.every(s=>s.sdkFailed===undefined&&s.cancel!==true);
const webCases=doc.cases.filter(portable);

// Mirrors crates/memoed-core/tests/inference_cases.rs; media digests are real.
function typedBody(c,id){
 const body=c.recordBodies?.[id];if(typeof body!=='string')return null;
 const content={purpose:'own_record',schemaVersion:1,contentRevision:1,originalSha256:sha256(body),body,method:'original_text',methodVersion:'utf8-v1',
  anchor:{kind:'text',startByte:0,endByte:Buffer.byteLength(body)}};
 const manifest=core({schemaVersion:1,operation:'content_manifest',sourceKind:'note',content});assert.equal(manifest.ok,true);
 return {content,digest:manifest.result.contentDigest};
}
function spec(c){
 const ids=c.sourceIds;
 const s={runId:'run-'+c.id,ownerId:'owner-synthetic',kind:c.workflow,locale:c.locale,lease:{generation:1,expiresAtMs:120_000},
  scope:{digest:'scope-inference-cases',epoch:2,sourceRevision:SOURCE_REVISION,cloudAi:true,sync:false,share:false,serverSequence:5,
   sourceVersions:ids.map(id=>({sourceId:id,contentRevision:1,rowRevision:1,contentDigest:typedBody(c,id)?.digest??'digest-'+id,tombstoneGeneration:0})),
   sources:ids.map(id=>({originalId:id,revision:1}))},
  nowMs:START_MS,deadlineMs:DEADLINE_MS,stopAtMs:200_000,inputRef:CONTEXT,
  records:ids.map(id=>{const place=c.recordPlaces?.[id];const body=typedBody(c,id);
   return {original:{id,kind:id==='first-voice'?'audio':'note',capturedAt:'2026-11-14T00:00:00Z'},revision:1,deleted:false,
    interpretation:place?{placeId:place,sdk:'synthetic-sdk',model:'synthetic-model',observedAt:'2026-11-14T00:00:00Z'}:null,correction:null,visit:null,
    ...(body?{content:body.content}:{})};})};
 if(c.workflow==='capture'){
  s.media={contextRef:CONTEXT,clockDomain:'synthetic-monotonic',acquisitionStartMs:0,acquisitionEndMs:9000,
   audioSegments:c.audio!==false?[{id:'first-voice-seg-1',sha256:sha256(mediaBytes('first-voice-seg-1')),mimeType:'audio/wav',startMs:0,endMs:3000,serializedBytes:96_000}]:[],
   frames:c.frames===true?[{id:'first-voice-frame-1',sha256:sha256(mediaBytes('first-voice-frame-1')),mimeType:'image/png',acquiredStartMs:100,acquiredEndMs:110,serializedBytes:2048}]:[]};
  s.memoTargets=[{targetRef:TARGET,baseRevision:BASE_REVISION}];
 }else if(c.workflow==='text_goal'){s.inputRef='query-first-note';s.inputText='Find my saved notebook references.';}
 return s;
}
const configuration=c=>({host:{platform:'chrome',surface:'firebase_web',sdkVersion:'13.3.0',localApi:false,localReady:false,secureContext:true,userActivation:false,
  noCloudGuardVerified:false,cloudApi:true,appCheckReady:true},mode:'only_in_cloud',localAllowed:false,transportId:'web-fetch-single',
 modelProfile:{id:'synthetic-a1-profile',cloudModel:'gemini-3.5-flash-lite',localModel:null,configDigest:'synthetic-a1-v1',evidenceId:'synthetic-a1-contract',
  inputTokenLimit:8192,outputTokenLimit:1024,modalities:c.profileModalities??['text','audio','image'],features:[],languages:c.profileLanguages??['ko','en']},
 bounds:[{mode:'only_in_cloud',maximum:1,cloudMaximum:1,evidenceId:'synthetic-a1-dispatch',configDigest:'synthetic-a1-v1'}]});
function authority(state,now,held){
 const scope=state.spec.scope;
 return {ownerId:state.spec.ownerId,scopeDigest:scope.digest,epoch:scope.epoch,sourceRevision:scope.sourceRevision,cloudAi:scope.cloudAi,sync:scope.sync,
  share:scope.share,deleted:false,observedAtMs:now,leaseGeneration:1,serverSequence:scope.serverSequence,sourceVersions:scope.sourceVersions,
  ...(Array.isArray(state.spec.memoTargets)?{memoTargets:[{targetRef:TARGET,revision:BASE_REVISION}]}:{}),...held};
}
const FINISH={stop:'STOP',max_tokens:'MAX_TOKENS',safety:'SAFETY'};
/** Official SDK stand-in for the cloud route: counts every AI-destination call. */
function cloudSdk(next){
 const calls={initialized:0,constructed:0,counted:0,generated:0,modes:[]};
 const firebase={...firebaseAi,getGenerativeModel:(_ai,params)=>{
  calls.constructed++;calls.modes.push(params.mode);
  return {countTokens:async()=>{calls.counted++;return {totalTokens:64};},
   generateContent:async()=>{calls.generated++;const step=next();
    return {response:{inferenceSource:firebaseAi.InferenceSource.IN_CLOUD,modelVersion:'gemini-3.5-flash-lite-001',
     candidates:[{finishReason:FINISH[step.finishReason??'stop']}],text:()=>JSON.stringify(step.output)}};}};
 }};
 return {firebase,calls,createAi:()=>{calls.initialized++;return {};}};
}

function drive(c){
 const steps=c.steps;let r=core({schemaVersion:1,operation:'runtime_begin',spec:spec(c),configuration:configuration(c)});
 assert.equal(r.ok,true,JSON.stringify(r));
 let next=0,now=START_MS,prepared=false;const kinds=[],invokes=[],commits=[],executed=[],held={};
 const sdk=cloudSdk(()=>steps[next-1]);
 const execute=createFirebaseSdkPort({firebaseAi:sdk.firebase,createAi:sdk.createAi,sdkVersion:'13.3.0',clock:()=>now,
  resolveMedia:async handle=>({bytes:mediaBytes(handle.id),mimeType:handle.mimeType})});
 return (async()=>{
  for(let i=0;i<64;i++){
   const e=r.result.effect;if(!e)break;kinds.push(e.kind);now+=10;let event;
   const state=r.result.state;
   if(e.kind==='refresh_authority'){Object.assign(held,steps[next]?.editBeforeCall??{});event={type:'authority_refreshed',effectId:e.id};}
   else if(e.kind==='measure_input'){event=await execute(structuredClone(e));executed.push({effect:e,event});}
   else if(e.kind==='reserve_attempts')event={type:'reservation_committed',effectId:e.id,receiptId:'receipt-'+now};
   else if(e.kind==='invoke_sdk'){
    invokes.push(e);const step=steps[next++];assert.ok(step,`${c.id}: unexpected SDK call`);assert.equal(step.task,e.task,c.id);
    Object.assign(held,step.authority??{});
    event=await execute(structuredClone(e));executed.push({effect:e,event});
    if(step.afterDeadline===true)now=state.spec.deadlineMs+1;// a late return
   }else if(e.kind==='read_tool'){
    const wanted=e.command.sources.map(s=>s.originalId);
    event={type:'host_completed',effectId:e.id,success:true,receiptId:'read-'+now,records:state.spec.records.filter(x=>wanted.includes(x.original.id))};
   }else if(e.kind==='commit_artifact'){
    commits.push(e.artifact);Object.assign(held,c.commitAuthority??{});
    if(c.prepareBeforeCommit===true&&!prepared){
     prepared=true;r=core({schemaVersion:1,operation:'runtime_prepare_effect',state,expectedRevision:state.revision,nowMs:now,authority:authority(state,now,held)});
     assert.equal(r.ok,true,JSON.stringify(r));continue;
    }
    event={type:'host_completed',effectId:e.id,success:true,receiptId:'commit-'+now,records:[]};
   }else assert.fail(`${c.id}: effect ${e.kind} is outside the inference case driver`);
   r=core({schemaVersion:1,operation:'runtime_advance',state,expectedRevision:state.revision,nowMs:now,authority:authority(state,now,held),event});
   assert.equal(r.ok,true,`${c.id}: ${JSON.stringify(r)}`);
  }
  assert.equal(next,steps.length,`${c.id}: an SDK step was never reached`);
  return {result:r.result,kinds,invokes,commits,executed,calls:sdk.calls};
 })();
}

test('the shared fixture splits into Web-port cases and two named non-port cases',()=>{
 assert.equal(doc.cases.length,74);
 assert.deepEqual(doc.cases.filter(c=>!portable(c)).map(c=>c.id),['refusal-sdk-safety-ko','cancel-in-flight-en']);
 for(const locale of ['ko','en'])for(const kind of ['success','counter_example','known_limitation'])
  assert.ok(webCases.some(c=>c.locale===locale&&c.kind===kind),`${kind}/${locale}`);
});

for(const c of webCases)test(`inference case ${c.id} through the Web port`,async()=>{
 const o=await drive(c),state=o.result.state,view=o.result.view,x=c.expected;
 assert.equal(state.status,x.status,JSON.stringify(state.reason));assert.equal(state.reason,x.reason);
 if(c.errorClass===null)assert.equal(state.inferenceError??null,null);
 else{assert.equal(state.inferenceError.class,c.errorClass);assert.equal(state.inferenceError.grounding??null,c.grounding);}
 if(x.effectKinds)assert.deepEqual(o.kinds,x.effectKinds);
 for(const counter of ['logicalCalls','committed','unknown'])if(x[counter]!==undefined)assert.equal(state.ledger[counter],x[counter],counter);
 const artifact=state.artifact;
 if(x.transcripts!==undefined)assert.equal(artifact.transcripts.length,x.transcripts);
 if(x.drafts!==undefined)assert.equal(artifact.drafts.length,x.drafts);
 if(x.proposalDrafts!==undefined)assert.equal(artifact.memoProposal?.drafts?.length??0,x.proposalDrafts);
 if(x.proposedPlaceId!==undefined)assert.equal(artifact.proposedPlaceId,x.proposedPlaceId);
 assert.equal(view.artifact!==null&&view.artifact!==undefined,x.published===true);
 if(x.commitProposal===true){const last=o.commits.at(-1);assert.ok(last.memoProposal);assert.deepEqual(last.drafts,[]);}
 // One official SDK object per port effect; one cloud count per measurement
 // and one generation per invocation; the cloud route never builds a local session.
 const measures=o.kinds.filter(k=>k==='measure_input').length;
 assert.equal(o.calls.counted,measures);assert.equal(o.calls.generated,o.invokes.length);
 assert.equal(o.calls.initialized,o.executed.length);assert.ok(o.calls.modes.every(m=>m===firebaseAi.InferenceMode.ONLY_IN_CLOUD));
 // The Core events are forwarded unchanged; each gets a pinned receipt.
 for(const {effect,event} of o.executed){
  const q=effect.request,schemaId=TASK_SCHEMA_IDS[q.task];
  assert.equal(q.schemaId,schemaId);assert.equal(q.locale,c.locale);assert.equal(q.payload.content.locale,c.locale);
  if(event.type==='sdk_returned')assert.deepEqual(event.request,q);
  const receipt=await inferenceReceipt(effect,event,{ownerId:state.spec.ownerId,requestedMode:'only_in_cloud'});
  assert.equal(receipt.schemaId,schemaId);assert.equal(receipt.locale,c.locale);assert.equal(receipt.sourceRevision,SOURCE_REVISION);
  assert.deepEqual(receipt.baseRevisions,q.task==='memo'?[{targetRef:TARGET,baseRevision:BASE_REVISION}]:[]);
  assert.equal(receipt.routeOrigin,'core_cloud_only');assert.equal(receipt.requestedMode,'only_in_cloud');assert.equal(receipt.selectedMode,'only_in_cloud');
  assert.equal(receipt.mediaSha256,q.media?sha256(JSON.stringify(ordered(q.media))):null);
  if(effect.kind==='invoke_sdk'){assert.equal(receipt.fallbackObserved,false);assert.equal(receipt.observation.rawSha256,sha256(event.rawOutput));}
  else assert.equal('fallbackObserved' in receipt,false);
  const text=JSON.stringify(receipt);
  assert.equal(text.includes(q.payload.content.prompt),false);
  if(event.rawOutput)assert.equal(text.includes(event.rawOutput),false);
 }
});

// --- locale: Chrome LanguageModel availability by expected language -------
function chromeHost(availability){
 const seen=[],fetches=[];let prompts=0,creates=0,downloads=0;
 const saved={secure:Object.getOwnPropertyDescriptor(globalThis,'isSecureContext'),navigator:Object.getOwnPropertyDescriptor(globalThis,'navigator'),
  model:Object.getOwnPropertyDescriptor(globalThis,'LanguageModel'),fetch:Object.getOwnPropertyDescriptor(globalThis,'fetch')};
 const lang=options=>{const i=options.expectedInputs?.[0]?.languages,o=options.expectedOutputs?.[0]?.languages;seen.push([i,o]);return i?.length===1&&o?.length===1&&i[0]===o[0]?i[0]:null;};
 const LanguageModel=async()=>{};
 LanguageModel.availability=async options=>availability[lang(options)]??'unavailable';
 // Chrome may start a model download when create() meets a downloadable model.
 LanguageModel.create=async options=>{creates++;const state=availability[lang(options)]??'unavailable';
  if(state==='downloadable'||state==='downloading')downloads++;else assert.equal(state,'available');
  return {contextUsage:0,contextWindow:9216,measureContextUsage:async()=>12,destroy(){},prompt:async()=>{prompts++;return '';}};};
 Object.defineProperty(globalThis,'isSecureContext',{value:true,configurable:true});
 Object.defineProperty(globalThis,'navigator',{value:{userAgentData:{brands:[{brand:'Google Chrome',version:'157'}]}},configurable:true});
 Object.defineProperty(globalThis,'LanguageModel',{value:LanguageModel,configurable:true,writable:true});
 Object.defineProperty(globalThis,'fetch',{value:async(...args)=>{fetches.push(args);throw new Error('NETWORK_FORBIDDEN');},configurable:true,writable:true});
 const restore=()=>{for(const [name,key] of [['isSecureContext','secure'],['navigator','navigator'],['LanguageModel','model'],['fetch','fetch']]){
  if(saved[key])Object.defineProperty(globalThis,name,saved[key]);else delete globalThis[name];}};
 return {seen,fetches,prompts:()=>prompts,creates:()=>creates,downloads:()=>downloads,restore};
}
/** The pinned SDK's ONLY_ON_DEVICE path (routing-source.test.mjs pins the
 * source): GenerativeModel.chromeAdapter is set; isAvailable asks
 * LanguageModel.availability(onDeviceParams.createOptions), throws AIError
 * api-not-enabled for "unavailable", and lets "downloadable"/"downloading"
 * through; createSession then calls LanguageModel.create and the session prompts. */
function localSdk(next,calls){
 return {...firebaseAi,getGenerativeModel:(_ai,params)=>{
  calls.constructed++;calls.createOptions.push(params.onDeviceParams.createOptions);
  return {chromeAdapter:{mode:params.mode},countTokens:async()=>{calls.counted++;throw new Error('MUST_NOT_COUNT_CLOUD');},
   generateContent:async()=>{
    const options=params.onDeviceParams.createOptions;
    if(await globalThis.LanguageModel.availability(options)==='unavailable')
     throw new firebaseAi.AIError(firebaseAi.AIErrorCode.API_NOT_ENABLED,'Local LanguageModel API not available in this environment.');
    const session=await globalThis.LanguageModel.create(options);await session.prompt([],params.onDeviceParams.promptOptions);
    calls.generated++;return {response:{inferenceSource:firebaseAi.InferenceSource.ON_DEVICE,text:()=>JSON.stringify(next().output)}};}};
 }};
}
function localSpec(c){
 const s=spec(c);s.scope.cloudAi=false;return s;
}
const localConfiguration=c=>{const k=configuration(c);
 k.mode='only_on_device';k.localAllowed=true;Object.assign(k.host,{localApi:true,localReady:true,userActivation:true,noCloudGuardVerified:true});
 k.modelProfile.localModel='chrome-managed';k.bounds=[{...k.bounds[0],mode:'only_on_device',cloudMaximum:0}];return k;};
async function driveLocal(c,{changeAfterMeasure}={}){
 let r=core({schemaVersion:1,operation:'runtime_begin',spec:localSpec(c),configuration:localConfiguration(c)});assert.equal(r.ok,true,JSON.stringify(r));
 const calls={initialized:0,constructed:0,counted:0,generated:0,createOptions:[]},events=[];let next=0,now=START_MS;
 const execute=createFirebaseSdkPort({firebaseAi:localSdk(()=>c.steps[next-1],calls),createAi:()=>{calls.initialized++;return {};},sdkVersion:'13.3.0',
  clock:()=>now,localGuard:async()=>true});
 for(let i=0;i<64;i++){
  const e=r.result.effect;if(!e)break;now+=10;let event;const state=r.result.state;
  // Like the Rust case driver: a reservation release is the host's, not the port's.
  if(e.kind==='release_reservation'||e.kind==='cancel_operation')break;
  if(e.kind==='refresh_authority')event={type:'authority_refreshed',effectId:e.id};
  else if(e.kind==='measure_input'){event=await execute(structuredClone(e));events.push({effect:e,event});changeAfterMeasure?.();}
  else if(e.kind==='reserve_attempts')event={type:'reservation_committed',effectId:e.id,receiptId:'local-'+now};
  else if(e.kind==='invoke_sdk'){next++;event=await execute(structuredClone(e));events.push({effect:e,event});}
  else if(e.kind==='read_tool'){const wanted=e.command.sources.map(s=>s.originalId);
   event={type:'host_completed',effectId:e.id,success:true,receiptId:'read-'+now,records:state.spec.records.filter(x=>wanted.includes(x.original.id))};}
  else if(e.kind==='commit_artifact')event={type:'host_completed',effectId:e.id,success:true,receiptId:'commit-'+now,records:[]};
  else assert.fail(e.kind);
  r=core({schemaVersion:1,operation:'runtime_advance',state,expectedRevision:state.revision,nowMs:now,authority:authority(state,now,{cloudAi:false}),event});
  assert.equal(r.ok,true,JSON.stringify(r));
 }
 return {state:r.result.state,effect:r.result.effect,calls,events};
}
const textCase=locale=>doc.cases.find(c=>c.id===`text-plan-explain-${locale}-success`);
for(const locale of ['ko','en'])for(const ko of ['available','unavailable'])for(const en of ['available','unavailable'])
 test(`CloudAI=false ONLY_ON_DEVICE ${locale} run with ko ${ko} and en ${en}`,async()=>{
  const host=chromeHost({ko,en});
  try{
   const {state,calls,events}=await driveLocal(textCase(locale));
   // Availability, measurement and generation ask only for the run locale.
   assert.ok(host.seen.length>0);assert.ok(host.seen.every(([i,o])=>i?.[0]===locale&&o?.[0]===locale&&i.length===1&&o.length===1),JSON.stringify(host.seen));
   assert.ok(calls.createOptions.every(o=>o.expectedInputs[0].languages[0]===locale&&o.expectedOutputs[0].languages[0]===locale));
   // AI-destination payload 0: no cloud count, no network, no cloud dispatch.
   assert.equal(calls.counted,0);assert.equal(host.fetches.length,0);
   assert.ok(state.traces.every(t=>t.observedCloud===0));
   if((locale==='ko'?ko:en)==='available'){
    assert.equal(state.status,'completed');assert.equal(calls.generated,2);assert.equal(state.ledger.logicalCalls,2);
    for(const {effect,event} of events.filter(x=>x.effect.kind==='invoke_sdk')){
     assert.equal(event.provenance,'on_device');
     const receipt=await inferenceReceipt(effect,event,{ownerId:state.spec.ownerId,requestedMode:'only_on_device'});
     assert.equal(receipt.routeOrigin,'core_local_only');assert.equal(receipt.fallbackObserved,false);assert.equal(receipt.locale,locale);
    }
   }else{
    // Unconfirmed language: generation 0 with no English substitution, no SDK
    // object, no reservation and no cloud relay.
    assert.equal(calls.generated,0);assert.equal(calls.initialized,0);assert.equal(calls.constructed,0);assert.equal(host.prompts(),0);
    assert.equal(state.ledger.logicalCalls,0);assert.equal(state.reservations.length,0);
    assert.notEqual(state.status,'completed');
    const failed=events.filter(x=>x.event.type==='input_measurement_failed');
    assert.ok(failed.length>=1);assert.ok(failed.every(x=>x.event.error==='unsupported'&&x.event.localUnavailable===true));
    assert.equal(events.some(x=>x.effect.kind==='invoke_sdk'),false);
   }
  }finally{host.restore();}
 });
test('ko becoming unavailable after measurement fails the ONLY_ON_DEVICE generation closed',async()=>{
 const availability={ko:'available',en:'available'},host=chromeHost(availability);
 try{
  const {state,calls,events,effect}=await driveLocal(textCase('ko'),{changeAfterMeasure:()=>{availability.ko='unavailable';}});
  const invoked=events.filter(x=>x.effect.kind==='invoke_sdk');
  // The real SDK AIError (bare 'api-not-enabled', raised by ChromeAdapter.isAvailable
  // before any session) is a verified local refusal: no UNKNOWN attempt.
  assert.equal(invoked.length,1);assert.equal(invoked[0].event.type,'sdk_failed');assert.equal(invoked[0].event.error,'unsupported');
  assert.equal(invoked[0].event.noDispatchVerified,true);assert.equal(state.ledger.unknown,0);
  // The host releases the reservation as verified unused (not UNKNOWN consumption).
  assert.equal(state.status,'failed');assert.equal(state.reason,'sdk_unsupported');
  assert.equal(effect.kind,'release_reservation');assert.equal(effect.disposition,'verified_unused');
  assert.equal(calls.generated,0);assert.equal(calls.counted,0);assert.equal(host.fetches.length,0);assert.equal(host.prompts(),0);
  assert.deepEqual(calls.createOptions.map(o=>o.expectedInputs[0].languages),[['ko']]);
  assert.ok(state.traces.every(t=>t.observedCloud===0));
  const receipt=await inferenceReceipt(invoked[0].effect,invoked[0].event,{ownerId:state.spec.ownerId,requestedMode:'only_on_device'});
  assert.equal(receipt.routeOrigin,'core_local_only');assert.equal(receipt.fallbackObserved,false);assert.equal(receipt.provenance,'unknown');
 }finally{host.restore();}
});

for(const late of ['downloadable','downloading'])test(`ONLY_ON_DEVICE re-checks availability: available at measure, ${late} at invoke`,async()=>{
 const availability={ko:'available',en:'available'},host=chromeHost(availability);let measuredCreates=0;
 try{
  const {state,calls,events,effect}=await driveLocal(textCase('ko'),{changeAfterMeasure:()=>{availability.ko=late;measuredCreates=host.creates();}});
  const invoked=events.filter(x=>x.effect.kind==='invoke_sdk');
  assert.equal(invoked.length,1);assert.equal(invoked[0].event.error,'unsupported');assert.equal(invoked[0].event.noDispatchVerified,true);
  // No session, no prompt and no download after the measurement; no cloud.
  assert.equal(host.creates(),measuredCreates);assert.equal(host.downloads(),0);assert.equal(host.prompts(),0);
  assert.equal(calls.generated,0);assert.equal(calls.counted,0);assert.equal(host.fetches.length,0);
  assert.equal(state.ledger.unknown,0);assert.equal(effect.kind,'release_reservation');assert.equal(effect.disposition,'verified_unused');
 }finally{host.restore();}
});

// --- routeOrigin / requestedMode / selectedMode / fallbackObserved per mode --
function begin(mode,{cloudAi=true,localApi=true,localReady=true,boundMode=mode}={}){
 const input=structuredClone(fixture);input.spec.locale='ko';input.spec.scope.cloudAi=cloudAi;
 input.configuration.mode=mode;input.configuration.localAllowed=mode!=='only_in_cloud';
 Object.assign(input.configuration.host,{localApi,localReady,userActivation:true,noCloudGuardVerified:true});
 input.configuration.modelProfile.localModel='chrome-managed';input.configuration.modelProfile.thinkingLevel=null;
 input.configuration.bounds=[{...input.configuration.bounds[0],mode:boundMode,maximum:boundMode==='prefer_in_cloud'?2:1,cloudMaximum:cloudAi?(boundMode==='prefer_in_cloud'?2:1):0}];
 const r=core(input);assert.equal(r.ok,true,JSON.stringify(r));
 const authority={ownerId:'synthetic-owner',scopeDigest:'synthetic-scope-1',epoch:1,sourceRevision:1,cloudAi,sync:false,share:false,deleted:false,
  observedAtMs:1100,leaseGeneration:1,serverSequence:1,sourceVersions:[]};
 const h={result:r.result,authority,advance(event){const s=h.result.state;
  const n=core({schemaVersion:1,operation:'runtime_advance',state:s,expectedRevision:s.revision,nowMs:1200,authority:{...authority,observedAtMs:1200},event});
  assert.equal(n.ok,true,JSON.stringify(n));h.result=n.result;}};
 h.advance({type:'authority_refreshed',effectId:h.result.effect.id});return h;
}
const plan='{"type":"plan","steps":[]}';
function hybridSdk(source){
 // A browser-build model: the factory builds a ChromeAdapter when a provider exists.
 return {...firebaseAi,getGenerativeModel:(_ai,p)=>({chromeAdapter:{mode:p.mode},countTokens:async()=>({totalTokens:12}),
  generateContent:async()=>({response:{inferenceSource:source,candidates:[{finishReason:'STOP'}],text:()=>plan}})})};
}
async function flightReceipts(h,requestedMode,source){
 const descriptor=Object.getOwnPropertyDescriptor(globalThis,'LanguageModel');
 // A ready Chrome provider, except for the absent-API route that has none.
 if(h.result.effect.request.localApiUnavailable===true)delete globalThis.LanguageModel;
 else globalThis.LanguageModel=Object.assign(async()=>{},{availability:async()=> 'available'});
 try{return await flightReceiptsWithProvider(h,requestedMode,source);}
 finally{if(descriptor)Object.defineProperty(globalThis,'LanguageModel',descriptor);else delete globalThis.LanguageModel;}
}
async function flightReceiptsWithProvider(h,requestedMode,source){
 const execute=createFirebaseSdkPort({firebaseAi:hybridSdk(source),createAi:()=>({}),sdkVersion:'13.3.0',clock:()=>1200,localGuard:async()=>true,
  measureLocalInput:async()=>({totalTokens:12}),measureLocalOutput:async()=>({totalTokens:8})});
 const measureEffect=h.result.effect;assert.equal(measureEffect.kind,'measure_input');
 const measured=await execute(measureEffect);assert.equal(measured.type,'input_measured');h.advance(measured);
 h.advance({type:'reservation_committed',effectId:h.result.effect.id,receiptId:'route-receipt'});
 const invokeEffect=h.result.effect;assert.equal(invokeEffect.kind,'invoke_sdk');
 const returned=await execute(invokeEffect);assert.equal(returned.type,'sdk_returned');
 const binding={ownerId:'synthetic-owner',requestedMode};
 return {measure:await inferenceReceipt(measureEffect,measured,binding),invoke:await inferenceReceipt(invokeEffect,returned,binding),invokeEffect,returned,binding};
}
const {ON_DEVICE,IN_CLOUD}=firebaseAi.InferenceSource;
for(const [name,mode,options,source,selected,origin,fallback] of [
 ['ONLY_ON_DEVICE stays local','only_on_device',{cloudAi:false},ON_DEVICE,'only_on_device','core_local_only',false],
 ['ONLY_IN_CLOUD stays cloud','only_in_cloud',{},IN_CLOUD,'only_in_cloud','core_cloud_only',false],
 ['PREFER_ON_DEVICE served locally is hybrid without fallback','prefer_on_device',{},ON_DEVICE,'prefer_on_device','sdk_hybrid',false],
 ['PREFER_ON_DEVICE served in cloud is an observed SDK fallback','prefer_on_device',{},IN_CLOUD,'prefer_on_device','sdk_hybrid',true],
 ['PREFER_IN_CLOUD served in cloud is hybrid without fallback','prefer_in_cloud',{},IN_CLOUD,'prefer_in_cloud','sdk_hybrid',false],
 ['PREFER_IN_CLOUD served locally is an observed SDK fallback','prefer_in_cloud',{},ON_DEVICE,'prefer_in_cloud','sdk_hybrid',true],
 ['PREFER_ON_DEVICE with an unknown source leaves fallback UNKNOWN','prefer_on_device',{},'unknown-source','prefer_on_device','sdk_hybrid',null],
 // The dispatch bound of a narrowed LocalOnly route is the local one (policy.rs).
 ['Core narrows PREFER without cloud consent to LocalOnly','prefer_in_cloud',{cloudAi:false,boundMode:'only_on_device'},ON_DEVICE,'only_on_device','core_local_only',false],
 ['Core narrows an unready PREFER to the CloudOnly subset','prefer_on_device',{localReady:false},IN_CLOUD,'only_in_cloud','core_cloud_only',false],
 ['an absent local API keeps official PREFER as hybrid','prefer_on_device',{localApi:false,localReady:false},IN_CLOUD,'prefer_on_device','sdk_hybrid',true],
])test(`receipt route: ${name}`,async()=>{
 const h=begin(mode,options),{measure,invoke}=await flightReceipts(h,mode,source);
 for(const receipt of [measure,invoke]){
  assert.equal(receipt.requestedMode,mode);assert.equal(receipt.selectedMode,selected);assert.equal(receipt.mode,selected);
  assert.equal(receipt.routeOrigin,origin);assert.equal(receipt.routeOrigin,ROUTE_ORIGINS[selected]);
 }
 assert.equal('fallbackObserved' in measure,false);assert.equal(invoke.fallbackObserved,fallback);
});
test('a receipt refuses cloud observation on LocalOnly and local provenance on CloudOnly',async()=>{
 const local=begin('only_on_device',{cloudAi:false}),l=await flightReceipts(local,'only_on_device',ON_DEVICE);
 await assert.rejects(inferenceReceipt(l.invokeEffect,{...l.returned,observedCloud:1},l.binding),{code:'privacy_violation'});
 await assert.rejects(inferenceReceipt(l.invokeEffect,{...l.returned,provenance:'in_cloud'},l.binding),{code:'privacy_violation'});
 const cloud=begin('only_in_cloud'),k=await flightReceipts(cloud,'only_in_cloud',IN_CLOUD);
 await assert.rejects(inferenceReceipt(k.invokeEffect,{...k.returned,provenance:'on_device',observedLocal:1,observedCloud:0},k.binding),{code:'receipt_route_violation'});
 // A requested mode Core could not have narrowed to this selection is refused.
 await assert.rejects(inferenceReceipt(k.invokeEffect,k.returned,{...k.binding,requestedMode:'only_on_device'}),{code:'receipt_binding_invalid'});
 await assert.rejects(inferenceReceipt(k.invokeEffect,k.returned,{requestedMode:'only_in_cloud'}),{code:'receipt_binding_invalid'});
 await assert.rejects(inferenceReceipt(k.invokeEffect,{...k.returned,effectId:'other'},k.binding),{code:'receipt_event_mismatch'});
 await assert.rejects(inferenceReceipt(k.invokeEffect,{...k.returned,observation:{...k.returned.observation,rawSha256:'0'.repeat(64)}},k.binding),{code:'receipt_raw_hash_mismatch'});
});

// --- receipt shape: the exact field list (inference-contract.md, receipt) --
const IDENTITY=['runId','effectId','stepIndex','reservationId','leaseGeneration','scopeDigest','epoch','sourceVersions','surface','sdkVersion','transportId','task','mode'];
const TRACE_REQUEST=['modelProfileId','modelConfigDigest','payloadSha256'];
const BOUND=['kind','schemaId','locale','sourceRevision','baseRevisions','requestedMode','selectedMode','routeOrigin','mediaSha256','requestIdempotencyKey'];
const TRACE=['provenance','observedLocal','observedCloud','verifiedUnused','finishReason','error','observation','fallbackObserved'];
test('receipt field lists are pinned for measure_input and invoke_sdk',async()=>{
 const {measure,invoke,invokeEffect,binding}=await flightReceipts(begin('only_in_cloud'),'only_in_cloud',IN_CLOUD);
 assert.deepEqual(Object.keys(measure).sort(),[...IDENTITY,...TRACE_REQUEST,...BOUND,'measurements','error'].sort());
 assert.deepEqual(Object.keys(invoke).sort(),[...IDENTITY,...TRACE_REQUEST,...BOUND,...TRACE].sort());
 assert.deepEqual(Object.keys(measure.measurements[0]).sort(),['method','payloadSha256','mediaSha256','sdkVersion','modelId','modelConfigDigest','totalTokens',
  'startedAtMs','finishedAtMs','completeEnvelope','responseSha256'].sort());
 assert.deepEqual(Object.keys(invoke.observation).sort(),['sdkVersion','modelId','returnedModelId','startedAtMs','finishedAtMs','usage','traceId','rawSha256',
  'outputTokenUpperBound'].sort());
 assert.equal(measure.reservationId,'unreserved');assert.notEqual(invoke.reservationId,'unreserved');
 // observation.rawSha256 is SHA-256 of the event's rawOutput UTF-8 bytes.
 assert.equal(invoke.observation.rawSha256,sha256(Buffer.from(plan,'utf8')));
 // requestIdempotencyKey binds owner, run, effect, kind, step, lease, reservation and payload.
 const q=invokeEffect.request;
 assert.equal(invoke.requestIdempotencyKey,sha256(JSON.stringify(ordered({ownerId:'synthetic-owner',runId:q.runId,effectId:q.effectId,kind:'invoke_sdk',
  stepIndex:q.stepIndex,leaseGeneration:q.leaseGeneration,reservationId:q.reservationId,payloadSha256:q.payload.sha256}))));
 assert.notEqual(invoke.requestIdempotencyKey,(await inferenceReceipt(invokeEffect,{type:'sdk_failed',effectId:invokeEffect.id,error:'network',noDispatchVerified:true},
  {...binding,ownerId:'other-owner'})).requestIdempotencyKey);
 // Failures carry no observation; counts are zero only for a verified non-dispatch.
 for(const [verified,counted] of [[true,0],[false,null]]){
  const failed=await inferenceReceipt(invokeEffect,{type:'sdk_failed',effectId:invokeEffect.id,error:'network',noDispatchVerified:verified},binding);
  assert.deepEqual(Object.keys(failed).sort(),Object.keys(invoke).sort());
  assert.deepEqual([failed.provenance,failed.observedLocal,failed.observedCloud,failed.verifiedUnused,failed.finishReason,failed.error,failed.observation,failed.fallbackObserved],
   ['unknown',counted,counted,null,null,'network',null,false]);
 }
});

// --- cross-language receipt goldens (Apple/Android fixtures) --------------
test('the Web receipt builder reproduces the receipts the Apple/Android port fixtures pin',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'memoed-receipts-'));
 try{
  execFileSync('python3',[fileURLToPath(new URL('scripts/core/prepare_sdk_port_fixtures.py',root)),'--output',dir],{stdio:'ignore'});
  const files=readdirSync(dir).filter(f=>f.endsWith('-receipts.json')).sort();
  assert.deepEqual(files,['android-receipts.json','macos-receipts.json']);
  for(const file of files){
   const goldens=JSON.parse(readFileSync(join(dir,file),'utf8'));
   assert.ok(goldens.length>=30,file);
   // Every route origin, fallbackObserved true/false/null and every refusal is covered.
   assert.deepEqual(new Set(goldens.flatMap(g=>g.receipt?[g.receipt.routeOrigin]:[])),new Set(['core_cloud_only','core_local_only','sdk_hybrid']));
   assert.deepEqual(new Set(goldens.flatMap(g=>g.receipt&&'fallbackObserved' in g.receipt&&g.receipt.routeOrigin==='sdk_hybrid'?[g.receipt.fallbackObserved]:[])),new Set([true,false,null]));
   assert.deepEqual(new Set(goldens.flatMap(g=>g.error?[g.error]:[])),new Set(['privacy_violation','receipt_route_violation','receipt_binding_invalid','receipt_raw_hash_mismatch']));
   assert.ok(goldens.some(g=>g.receipt&&g.receipt.requestedMode!==g.receipt.selectedMode));
   for(const g of goldens){
    const label=`${file}: ${g.effect.kind}/${g.event.type}/${g.effect.request.mode}/${g.binding.requestedMode}`;
    if(g.error)await assert.rejects(inferenceReceipt(g.effect,g.event,g.binding),{code:g.error},label);
    else assert.deepEqual(await inferenceReceipt(g.effect,g.event,g.binding),g.receipt,label);
   }
  }
 }finally{rmSync(dir,{recursive:true,force:true});}
});
