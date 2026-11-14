import test from 'node:test';import assert from 'node:assert/strict';import * as firebaseAi from 'firebase/ai';
import {execFileSync} from 'node:child_process';import {readFileSync} from 'node:fs';import {fileURLToPath} from 'node:url';
const {createFirebaseSdkPort}=await import(process.env.MEMOED_PORT_TEST_MODULE??new URL('../../../adapters/web/firebase-port.mjs',import.meta.url));
const fixture=JSON.parse(readFileSync(new URL('../../../fixtures/core/runtime-begin.json',import.meta.url),'utf8'));
const core=request=>JSON.parse(execFileSync(fileURLToPath(new URL('../../../target/debug/'+(process.platform==='win32'?'memoed-cli.exe':'memoed-cli'),import.meta.url)),{input:JSON.stringify(request)}));
function flight(input=fixture){let r=core(input);const authority={ownerId:'synthetic-owner',scopeDigest:'synthetic-scope-1',epoch:1,sourceRevision:1,cloudAi:input.spec.scope.cloudAi,sync:false,share:false,deleted:false,observedAtMs:1100,leaseGeneration:1,serverSequence:1,sourceVersions:[]};
 for(const type of ['authority_refreshed','reservation_committed']){r=core({schemaVersion:1,operation:'runtime_advance',state:r.result.state,expectedRevision:r.result.state.revision,nowMs:1100,authority,event:{type,effectId:r.result.effect.id,...(type==='reservation_committed'?{receiptId:'r-1'}:{})}});}return {result:r.result,authority};}
function effect(){return flight().result.effect;}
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

function measuredPort(h,{tokens=100}={}) {
 let counted=0,generated=0,params,tokenRequest;
 const model={countTokens:async request=>{counted++;tokenRequest=request;return {totalTokens:tokens};},
  generateContent:async()=>{generated++;return {response:{inferenceSource:firebaseAi.InferenceSource.IN_CLOUD,candidates:[{finishReason:'STOP'}],text:()=>'{"type":"plan","steps":[]}'}};}};
 const sdk={...firebaseAi,getGenerativeModel:(ai,p)=>{params=p;return model;}};
 const authorizeInput=async measurements=>core({schemaVersion:1,operation:'runtime_input_admission',state:h.result.state,expectedRevision:h.result.state.revision,nowMs:1200,authority:{...h.authority,observedAtMs:1200},measurements}).result;
 const invoke=createFirebaseSdkPort({firebaseAi:sdk,createAi:()=>({}),sdkVersion:'13.3.0',clock:()=>1200,authorizeInput});
 return {invoke,counters:()=>({counted,generated,params,tokenRequest})};
}
test('the actual Core denies an oversized counted request before paid generation',async()=>{
 const h=flight(),p=measuredPort(h,{tokens:99999});const event=await p.invoke(h.result.effect);
 assert.equal(event.type,'sdk_failed');assert.equal(event.error,'input_rejected');assert.equal(event.noDispatchVerified,true);
 assert.equal(p.counters().counted,1);assert.equal(p.counters().generated,0);
});
test('token counting includes the exact prompt/schema configuration and generation follows Core admission',async()=>{
 const h=flight(),p=measuredPort(h);const event=await p.invoke(h.result.effect);const c=p.counters();
 assert.equal(event.type,'sdk_returned');assert.equal(c.counted,1);assert.equal(c.generated,1);
 assert.equal(c.tokenRequest.contents[0].parts[0].text,h.result.effect.request.payload.content.prompt);
 assert.deepEqual(c.tokenRequest.generationConfig.responseJsonSchema,h.result.effect.request.payload.content.schema);
 assert.deepEqual(c.params.onDeviceParams.promptOptions.responseConstraint,h.result.effect.request.payload.content.schema);
 assert(c.params.onDeviceParams.promptOptions.signal instanceof AbortSignal);assert(c.params.onDeviceParams.createOptions.signal instanceof AbortSignal);
 assert.equal(c.params.promptOptions,undefined);
});
test('missing Core input admission is fail-closed even if the count API succeeds',async()=>{
 const e=effect();let generated=0;
 const sdk={...firebaseAi,getGenerativeModel:()=>({countTokens:async()=>({totalTokens:1}),generateContent:async()=>{generated++;throw new Error('MUST_NOT_GENERATE');}})};
 const invoke=createFirebaseSdkPort({firebaseAi:sdk,createAi:()=>({}),sdkVersion:'13.3.0',clock:()=>1200});
 const event=await invoke(e);assert.equal(event.error,'input_rejected');assert.equal(generated,0);
});
