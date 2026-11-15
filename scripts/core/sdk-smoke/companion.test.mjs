import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {once} from 'node:events';
import {serveFirebaseCompanion} from '../../../adapters/web/sdk-companion.mjs';
const effect=(id='effect-1')=>({id,kind:'invoke_sdk',inputVerified:true,request:{surface:'firebase_web',sdkVersion:'13.3.0',transportId:'node-sdk-stdio-v1',mode:'only_in_cloud',media:null}});
async function harness(execute,limits={}) {
 const input=new PassThrough(),output=new PassThrough();let tail='';const frames=[];
 output.on('data',chunk=>{tail+=chunk;let i;while((i=tail.indexOf('\n'))!==-1){frames.push(JSON.parse(tail.slice(0,i)));tail=tail.slice(i+1);}});
 const run=serveFirebaseCompanion({input,output,execute,...limits});
 for(let i=0;i<10&&frames.length===0;i++)await new Promise(resolve=>setImmediate(resolve));
 return {input,output,frames,run,send:v=>input.write(JSON.stringify(v)+'\n'),wait:async count=>{for(let i=0;i<100&&frames.length<count;i++)await new Promise(resolve=>setImmediate(resolve));assert.equal(frames.length,count);}};
}
test('the explicit Node SDK bridge forwards one bound effect and exact SDK event without implementing a workflow',async()=>{
 let actual;
 const event={type:'sdk_failed',effectId:'effect-1',error:'unsupported',noDispatchVerified:true};
 const h=await harness(async e=>{actual=e;return event;});
 assert.deepEqual(h.frames[0],{type:'ready',protocol:'memoed-sdk-stdio@1',surface:'firebase_web',sdkVersion:'13.3.0',localApi:false,transportId:'node-sdk-stdio-v1'});
 h.send({type:'execute',effect:effect()});await h.wait(2);
 assert.deepEqual(actual,effect());assert.deepEqual(h.frames[1],{type:'outcome',event});
 h.send({type:'execute',effect:effect()});await h.wait(3);
 assert.equal(h.frames[2].code,'EFFECT_ALREADY_SEEN');h.input.end();await h.run;
});
test('cancellation reaches the active SDK while the input reader remains responsive',async()=>{
 let entered;const ready=new Promise(resolve=>{entered=resolve;});let aborted=false;
 const h=await harness(async(e,{signal})=>{entered();await once(signal,'abort');aborted=true;return {type:'sdk_failed',effectId:e.id,error:'deadline',noDispatchVerified:false};});
 h.send({type:'execute',effect:effect()});await ready;
 h.send({type:'execute',effect:effect('overlap')});await h.wait(2);assert.equal(h.frames[1].code,'SDK_BUSY');
 h.send({type:'cancel',effectId:'effect-1'});await h.wait(3);assert(aborted);assert.equal(h.frames[2].event.error,'deadline');
 h.input.end();await h.run;
});
test('unregistered SDK identities, local-only or media requests never reach a companion SDK',async()=>{
 let calls=0;const h=await harness(async()=>{calls++;throw new Error('MUST_NOT_RUN');});
 const cases=[{...effect(),kind:'commit_artifact'}, {...effect(),request:{...effect().request,sdkVersion:'future'}},
 {...effect(),request:{...effect().request,mode:'only_on_device'}}, {...effect(),request:{...effect().request,mode:'prefer_on_device'}},
 {...effect(),request:{...effect().request,media:{frames:[{}]}}}];
 for(let i=0;i<cases.length;i++){h.send({type:'execute',effect:cases[i]});await h.wait(i+2);assert.equal(h.frames[i+1].code,'UNSUPPORTED_EFFECT');}
 assert.equal(calls,0);h.input.end();await h.run;
});
test('EOF aborts the owned in-flight request and protocol errors never echo input data',async()=>{
 let entered;const ready=new Promise(resolve=>{entered=resolve;});let aborted=false;
 const h=await harness(async(e,{signal})=>{entered();await once(signal,'abort');aborted=true;return {type:'sdk_failed',effectId:e.id,error:'deadline',noDispatchVerified:false};});
 h.send({type:'execute',effect:effect()});await ready;h.input.end();await h.run;assert(aborted);
 const malformed=await harness(async()=>{throw new Error('MUST_NOT_RUN');},{maximumFrameBytes:128});
 malformed.input.end('{"private":"'+ 's'.repeat(200)+'"}\n');await malformed.run;
 assert.equal(malformed.frames[1].code,'FRAME_TOO_LARGE');assert(!JSON.stringify(malformed.frames).includes('sss'));
});
test('Core effect IDs retain the full legal run ID and revision suffix',async()=>{
 const id='r'.repeat(128)+':12345678901234567890';
 const h=await harness(async e=>({type:'sdk_failed',effectId:e.id,error:'unsupported',noDispatchVerified:true}));
 h.send({type:'execute',effect:effect(id)});await h.wait(2);
 assert.equal(h.frames[1].type,'outcome');assert.equal(h.frames[1].event.effectId,id);h.input.end();await h.run;
});
