// Characterizes the exact pinned official SDK's surprising dispatch behavior.
// Only dispatch boundaries are replaced; this is NOT live/model/device evidence.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import vm from 'node:vm';
import {createRequire} from 'node:module';
const require = createRequire(import.meta.url);
const sdkPath = require.resolve('@firebase/ai');
const source = readFileSync(sdkPath, 'utf8');
const sourceHash = createHash('sha256').update(source).digest('hex');
const start = source.indexOf('async function callCloudOrDevice(');
const end = source.indexOf('\n}\n', start) + 2;
assert.ok(start > 0 && end > start, 'Pinned source boundary missing; audit new SDK before adopting');
class AIError extends Error { constructor(code) { super(code); this.code=code; } }
const modes = Object.fromEntries(['ONLY_ON_DEVICE','ONLY_IN_CLOUD','PREFER_ON_DEVICE','PREFER_IN_CLOUD'].map(k=>[k,k]));
const call = vm.runInNewContext(`(${source.substring(start,end)})`, {
 AIError, AIErrorCode:{UNSUPPORTED:'unsupported',ERROR:'error'}, InferenceMode:modes,
 InferenceSource:{ON_DEVICE:'on_device',IN_CLOUD:'in_cloud'},
 errorsCausingFallback:['fetch-error','error','api-not-enabled']
});
async function observe({mode, available=true, noAdapter=false, cloudError, localError}) {
 const trace=[];
 const adapter=noAdapter?undefined:{mode,isAvailable:async()=>available};
 try {
  const result = await call({},adapter,async()=>{trace.push('local');if(localError)throw new AIError(localError);return 'local-result';},async()=>{trace.push('cloud');if(cloudError)throw new AIError(cloudError);return 'cloud-result';});
  return {trace, provenance:result.inferenceSource, response:result.response};
 } catch (e) {return {trace,error:e.code};}
}
test('pinned source identity is reported with the executed contract',()=>{
 console.log(JSON.stringify({kind:'official-source-characterization',sourceSha256:sourceHash,sdk:'firebase13.3.0/ai3.1.0',liveInference:false}));
 assert.match(sourceHash,/^[a-f0-9]{64}$/);
});
test('PREFER_IN_CLOUD can spend two client dispatches on cloud then local',async()=>{
 assert.deepEqual(await observe({mode:modes.PREFER_IN_CLOUD,cloudError:'fetch-error'}),{trace:['cloud','local'],provenance:'on_device',response:'local-result'});
});
test('PREFER_ON_DEVICE readiness fallback dispatches only cloud; generation errors do not retry cloud',async()=>{
 assert.deepEqual((await observe({mode:modes.PREFER_ON_DEVICE,available:false})).trace,['cloud']);
 assert.deepEqual(await observe({mode:modes.PREFER_ON_DEVICE,localError:'error'}),{trace:['local'],error:'error'});
});
test('ONLY_ON_DEVICE without Chrome adapter reaches cloud before checking mode; Shell must guard',async()=>{
 assert.deepEqual((await observe({mode:modes.ONLY_ON_DEVICE,noAdapter:true})).trace,['cloud']);
 assert.deepEqual(await observe({mode:modes.ONLY_ON_DEVICE,available:false}),{trace:[],error:'unsupported'});
});
test('unrelated errors do not silently fail over from cloud to local',async()=>{
 assert.deepEqual(await observe({mode:modes.PREFER_IN_CLOUD,cloudError:'safety'}),{trace:['cloud'],error:'safety'});
});
