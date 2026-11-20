/** Shared synthetic fixtures for the PR-C2 companion tests (return channel,
 * restart and companion-local run): actual Rust Core through the CLI, a
 * stubbed official SDK (`firebase/ai` 13.3.0 objects with stubbed models), a
 * stubbed Chrome `LanguageModel`, the in-process IndexedDB subset and Node's
 * own Web Locks/WebCrypto. No provider, model, network or credential is used;
 * nothing here is live inference or real-host evidence. */
import assert from 'node:assert/strict';
import * as firebaseAi from 'firebase/ai';
import {execFileSync} from 'node:child_process';import {readFileSync} from 'node:fs';import {fileURLToPath} from 'node:url';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {memoryIndexedDB} from '../../../scripts/core/sdk-smoke/memory-indexeddb.mjs';
import {syntheticTokenMeasurement} from '../../../scripts/core/synthetic_token_measurement.mjs';
import {TRANSPORT_ID,createCompanionSession,createHmacCapabilityAuthenticator,createLocalCapabilityVerifier,openCompanionStore} from '../src/sdk-session.ts';
import {CHANNEL_ID,createReturnChannel} from '../src/return-channel.ts';

globalThis.indexedDB??=memoryIndexedDB();
export {firebaseAi,TRANSPORT_ID,CHANNEL_ID};
const cli=fileURLToPath(new URL('../../../target/debug/'+(process.platform==='win32'?'memoed-cli.exe':'memoed-cli'),import.meta.url));
export const core=request=>JSON.parse(execFileSync(cli,{input:JSON.stringify(request),timeout:5000,maxBuffer:1<<24}));
/** The CLI speaks the same bytes protocol as the wasm `process_bytes`. */
export const process_bytes=input=>execFileSync(cli,{input,timeout:5000,maxBuffer:1<<24});
export const fixture=JSON.parse(readFileSync(new URL('../../../fixtures/core/runtime-begin.json',import.meta.url),'utf8'));
export const NOW=1200,OWNER='synthetic-owner',COMPANION='https://companion.memoed.test';
export const REQUESTER='chrome-extension://abcdefghijklmnopabcdefghijklmnop',WINDOWS='https://windows-runtime.memoed.test';
export const REQUESTERS=Object.freeze({[REQUESTER]:'chrome_extension',[WINDOWS]:'windows_runtime'});
export const sender=Object.freeze({origin:REQUESTER,context:'chrome_extension'});
export const environment=Object.freeze({top:'window',self:'window',isSecureContext:true,location:{origin:COMPANION},
 navigator:{userAgentData:{brands:[{brand:'Chromium',version:'157'},{brand:'Google Chrome',version:'157'}]},userActivation:{isActive:false,hasBeenActive:true}}});

/** Core run whose effects name the companion transport (actual Rust policy). */
export function companionInput({local=false,runId}={}) {
 const input=structuredClone(fixture);
 input.configuration.transportId=TRANSPORT_ID;input.configuration.host.companionApi=true;
 if(runId)input.spec.runId=runId;
 if(local){
  input.spec.locale='ko';input.spec.scope.cloudAi=false;input.configuration.mode='only_on_device';input.configuration.localAllowed=true;
  Object.assign(input.configuration.host,{localApi:true,localReady:true,userActivation:true,noCloudGuardVerified:true});
  input.configuration.modelProfile.localModel='chrome-managed';
  input.configuration.bounds=[{...input.configuration.bounds[0],mode:'only_on_device'}];
 }
 return input;
}
export function advance(h,event,now=NOW){
 const response=core({schemaVersion:1,operation:'runtime_advance',state:h.result.state,expectedRevision:h.result.state.revision,nowMs:now,authority:{...h.authority,observedAtMs:now},event});
 if(response.ok)h.result=response.result;return response;
}
/** A bound effect as the requester holds it: `measure` or `invoke`. */
export function flight(input=companionInput(),stage='measure'){
 const begun=core(input);assert.equal(begun.ok,true,JSON.stringify(begun.error));
 const h={result:begun.result,authority:{ownerId:OWNER,scopeDigest:'synthetic-scope-1',epoch:1,sourceRevision:1,cloudAi:input.spec.scope.cloudAi,sync:false,share:false,deleted:false,observedAtMs:1100,leaseGeneration:1,serverSequence:1,sourceVersions:[]}};
 assert.equal(advance(h,{type:'authority_refreshed',effectId:h.result.effect.id},1100).ok,true);
 if(stage==='invoke'){
  assert.equal(advance(h,syntheticTokenMeasurement(h.result.effect,1100),1100).ok,true);
  assert.equal(advance(h,{type:'reservation_committed',effectId:h.result.effect.id,receiptId:'synthetic-receipt'},1100).ok,true);
 }
 assert.equal(h.result.effect.kind,stage==='invoke'?'invoke_sdk':'measure_input');
 return h;
}

// Requester side of the local capability (independent canonical form).
export const key=await crypto.subtle.generateKey({name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
export const otherKey=await crypto.subtle.generateKey({name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
const ordered=v=>Array.isArray(v)?v.map(ordered):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,ordered(v[k])])):v;
export const canonical=v=>JSON.stringify(ordered(v));
export const sha=text=>createHash('sha256').update(text).digest('hex');
async function sign(fields,signingKey=key){
 const mac=await crypto.subtle.sign('HMAC',signingKey,new TextEncoder().encode(canonical(fields)));
 return {...fields,signature:Buffer.from(mac).toString('base64url')};
}
export function capabilityFields(effect,overrides={}){
 const r=effect.request;
 return {version:1,ownerId:OWNER,runId:r.runId,effectId:effect.id,kind:effect.kind,scopeDigest:r.scopeDigest,sourceRevision:r.sourceRevision,
  epoch:r.epoch,nonce:randomBytes(18).toString('base64url'),expiresAtMs:r.deadlineMs,origin:REQUESTER,context:'chrome_extension',surface:'firebase_web',
  sdkVersion:'13.3.0',transportId:TRANSPORT_ID,payloadSha256:r.payload.sha256,effectSha256:sha(canonical(effect)),deadlineMs:r.deadlineMs,requestedMode:r.mode,...overrides};
}
export const bound=async(effect,overrides,signingKey)=>({effect,capability:await sign(capabilityFields(effect,overrides),signingKey)});

/** Stubbed official SDK model. `gate(signal)` holds an SDK call open. */
export function sdkStub({text='{"type":"plan","steps":[]}',gate=null,onIo=()=>{},chromeAdapter,source='IN_CLOUD'}={}){
 const calls={createAi:0,countTokens:0,generateContent:0,signals:[]};let entered;const started=new Promise(resolve=>{entered=resolve;});
 const io=async(name,signal)=>{calls[name]++;onIo(name);if(name!=='createAi'){calls.signals.push(signal);entered();if(gate)await gate(signal);}};
 const model={chromeAdapter,countTokens:async(_request,options)=>{await io('countTokens',options?.signal);return {totalTokens:100};},
  generateContent:async(_parts,options)=>{await io('generateContent',options?.signal);
   return {response:{inferenceSource:firebaseAi.InferenceSource[source],candidates:[{finishReason:'STOP'}],modelVersion:'gemini-3.5-flash-lite',text:()=>text}};}};
 return {calls,started,firebaseAi:{...firebaseAi,getGenerativeModel:()=>model},createAi:async()=>{await io('createAi');return {};},
  get total(){return calls.createAi+calls.countTokens+calls.generateContent;}};
}
/** Holds SDK calls until release(); an abort rejects them. */
export function holdOpen(){
 let release;const opened=new Promise(resolve=>{release=resolve;});
 return {release:()=>release(),gate:signal=>new Promise((resolve,reject)=>{opened.then(resolve);signal?.addEventListener('abort',()=>reject(signal.reason),{once:true});})};
}
/** One origin's companion store: every open() is another document of it. */
export function documents(){const database='memoed-companion-test-'+randomUUID();return {database,open:()=>openCompanionStore({database,ownerId:OWNER})};}
export const rows=(docs,store)=>globalThis.indexedDB.databases.get(docs.database)?.stores.get(store)?.rows??new Map();
export const rowKey=id=>JSON.stringify([OWNER,id]);
export const lockName=(docs,id)=>'memoed-companion-claim:'+JSON.stringify([docs.database,OWNER,id]);
export const lockHeld=async name=>(await navigator.locks.query()).held.some(lock=>lock.name===name);
export const verifier=()=>createLocalCapabilityVerifier({ownerId:OWNER,allowedOrigins:Object.keys(REQUESTERS),authenticate:createHmacCapabilityAuthenticator(key)});
export async function companion(docs,stub=sdkStub(),{now=()=>NOW,env=environment,port={},sdkVersion='13.3.0',store}={}){
 store??=await docs.open();
 const session=await createCompanionSession({ownerId:OWNER,firebaseAi:stub.firebaseAi,createAi:stub.createAi,sdkVersion,store,clock:now,environment:env,port,verifier:verifier()});
 return {store,session,stub};
}
export const unknownOf=effect=>effect.kind==='measure_input'?{type:'input_measurement_failed',effectId:effect.id,error:'unknown'}
 :{type:'sdk_failed',effectId:effect.id,error:'unknown',noDispatchVerified:false};
export const until=async(condition,label)=>{for(let i=0;i<200&&!await condition();i++)await new Promise(resolve=>setTimeout(resolve,5));assert.ok(await condition(),label);};

/** A requester window: what it posts and what it receives. */
export function requesterWindow(origin=REQUESTER){
 const received=[];let waiters=[];
 const win={origin,received,postMessage(message,options){received.push({message:structuredClone(message),targetOrigin:options?.targetOrigin});for(const w of waiters.splice(0))w();},
  /** The next reply for requestId (or any, once count replies exist). */
  async reply(requestId){
   for(let i=0;i<250;i++){const found=received.find(r=>r.message.requestId===requestId);if(found)return found;await new Promise(resolve=>{waiters.push(resolve);setTimeout(resolve,20);});}
   throw new Error('NO_REPLY '+requestId);
  }};
 return win;
}
/** A companion document's window: dispatches message events to listeners. */
export function documentWindow(){
 const listeners=new Set();
 return {listeners,addEventListener(type,l){if(type==='message')listeners.add(l);},removeEventListener(type,l){if(type==='message')listeners.delete(l);},
  dispatch(event){for(const l of [...listeners])l(event);}};
}
/** A companion document: its store, session and return channel. */
export async function companionDocument(docs,{stub=sdkStub(),opener,expectedSource=()=>opener,now=()=>NOW,env=environment,port={},requesters=REQUESTERS,store}={}){
 const c=await companion(docs,stub,{now,env,port,store}),win=documentWindow(),drops=[];
 const channel=createReturnChannel({session:c.session,store:c.store,target:win,requesters,expectedSource,self:win,clock:now,onDrop:reason=>drops.push(reason)});
 return {...c,win,channel,drops,
  /** Ends this document: its channel and store close, then the session detaches. */
  end(){channel.close();c.store.close();c.session.dispose();}};
}
let sequence=0;
/** Posts one body from `source` (attested origin) into a document. */
export function post(doc,source,body,{origin=source.origin,ports}={}){
 doc.win.dispatch({origin,source,data:structuredClone(body),...(ports?{ports}:{})});
}
export const execute=(message,requestId='request-'+(++sequence).toString().padStart(4,'0'))=>({channel:CHANNEL_ID,type:'execute',requestId,message});
export const cancel=(message,requestId='request-'+(++sequence).toString().padStart(4,'0'))=>({channel:CHANNEL_ID,type:'cancel',requestId,message});
/** Sends `body` and waits for its reply. */
export async function ask(doc,source,body,options){post(doc,source,body,options);return (await source.reply(body.requestId)).message;}

// ------------------------------------------------ companion-local run (C2)

/** A CloudAI=false, ONLY_ON_DEVICE text Goal on the direct Chrome route. */
export function localInput(edit=()=>{}){
 const input=structuredClone(fixture);
 input.spec.locale='ko';input.spec.scope.cloudAi=false;
 Object.assign(input.configuration,{mode:'only_on_device',localAllowed:true});
 input.configuration.modelProfile.localModel='chrome-managed';
 input.configuration.bounds=[{...input.configuration.bounds[0],mode:'only_on_device',cloudMaximum:0}];
 edit(input);return input;
}
/** Everything a local run touches, with counters for every SDK, local-model
 * and network entry point. */
export function localHarness({availability={ko:'available',en:'available'},activation={isActive:true,hasBeenActive:true},env={},guard=()=>true,measureTokens=10,gate}={}){
 const counts={fetch:0,create:0,localMeasure:0,availability:0};
 const state={availability:{...availability},activation:activation&&{...activation},guard,now:1100};
 const provider=Object.assign(async()=>{},{
  availability:async options=>{counts.availability++;return state.availability[options.expectedInputs[0].languages[0]]??'unavailable';},
  create:async()=>{counts.create++;throw new Error('MUST_NOT_CREATE');}});
 const stub=sdkStub({source:'ON_DEVICE',chromeAdapter:{mode:firebaseAi.InferenceMode.ONLY_ON_DEVICE},gate});
 const navigator={userAgentData:environment.navigator.userAgentData,get userActivation(){return state.activation??undefined;}};
 const environmentOf={...environment,navigator,LanguageModel:provider,...env};
 const options=({store,clock=()=>state.now})=>({ownerId:OWNER,process_bytes,store,firebaseAi:stub.firebaseAi,createAi:stub.createAi,sdkVersion:'13.3.0',
  environment:environmentOf,clock,noCloudGuard:()=>state.guard(),
  authority:async()=>({ownerId:OWNER,scopeDigest:'synthetic-scope-1',epoch:1,sourceRevision:1,cloudAi:false,sync:false,share:false,deleted:false,observedAtMs:state.now,leaseGeneration:1,serverSequence:1,sourceVersions:[]}),
  hostEffect:async effect=>{
   switch(effect.kind){
    case 'refresh_authority':return {type:'authority_refreshed',effectId:effect.id};
    case 'reserve_attempts':return {type:'reservation_committed',effectId:effect.id,receiptId:'synthetic-reservation'};
    case 'read_tool':return {type:'host_completed',effectId:effect.id,success:true,receiptId:'synthetic-read',records:[]};
    case 'commit_artifact':return {type:'host_completed',effectId:effect.id,success:true,receiptId:'synthetic-commit',records:[]};
    case 'cancel_operation':case 'release_reservation':return {type:'cleanup_finished',effectId:effect.id,success:true};
    default:throw new Error('UNEXPECTED_EFFECT '+effect.kind);
   }
  },
  port:{measureLocalInput:async()=>{counts.localMeasure++;return {totalTokens:measureTokens,contextWindow:4096};},measureLocalOutput:async()=>({totalTokens:5})}});
 return {counts,state,stub,provider,options,
  /** Installs the page globals the pinned port reads (LanguageModel, fetch). */
  async with(run){
   const saved=Object.fromEntries(['LanguageModel','fetch'].map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));
   globalThis.LanguageModel=provider;globalThis.fetch=async()=>{counts.fetch++;throw new Error('NETWORK_FORBIDDEN');};
   try{return await run();}
   finally{for(const [name,descriptor] of Object.entries(saved))if(descriptor)Object.defineProperty(globalThis,name,descriptor);else delete globalThis[name];}
  },
  /** Zero generation and zero cloud traffic of any kind. */
  assertNoGeneration(result,label){
   assert.equal(result.generationCalls,0,label);
   assert.equal(stub.calls.generateContent,0,label+': generateContent');assert.equal(stub.calls.countTokens,0,label+': countTokens');
   assert.equal(counts.fetch,0,label+': fetch');assert.equal(counts.create,0,label+': LanguageModel.create');
  }};
}
