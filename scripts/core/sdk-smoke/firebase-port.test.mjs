import test from 'node:test';import assert from 'node:assert/strict';import * as firebaseAi from 'firebase/ai';
import {execFileSync} from 'node:child_process';import {readFileSync} from 'node:fs';import {fileURLToPath} from 'node:url';
import {createFirebaseSdkPort} from '../../../adapters/web/firebase-port.mjs';
const fixture=JSON.parse(readFileSync(new URL('../../../fixtures/core/runtime-begin.json',import.meta.url),'utf8'));
const core=request=>JSON.parse(execFileSync(fileURLToPath(new URL('../../../target/debug/'+(process.platform==='win32'?'memoed-cli.exe':'memoed-cli'),import.meta.url)),{input:JSON.stringify(request)}));
function effect(){let r=core(fixture);const authority={ownerId:'synthetic-owner',scopeDigest:'synthetic-scope-1',epoch:1,sourceRevision:1,cloudAi:true,sync:false,share:false,deleted:false,observedAtMs:1100,leaseGeneration:1,serverSequence:1,sourceVersions:[]};
 for(const type of ['authority_refreshed','reservation_committed']){r=core({schemaVersion:1,operation:'runtime_advance',state:r.result.state,expectedRevision:r.result.state.revision,nowMs:1100,authority,event:{type,effectId:r.result.effect.id,...(type==='reservation_committed'?{receiptId:'r-1'}:{})}});}return r.result.effect;}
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
