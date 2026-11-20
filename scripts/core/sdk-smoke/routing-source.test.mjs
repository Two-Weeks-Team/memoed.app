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
// The browser build's ChromeAdapter: the caller's createOptions (the Core
// locale, adapters/web/firebase-port.mjs) are what availability is asked for.
const browserPath = require.resolve('@firebase/ai').replace(/index\.node\.cjs\.js$/, 'esm/index.esm.js');
const browserSource = readFileSync(browserPath, 'utf8');
const adapterStart = browserSource.indexOf('class ChromeAdapterImpl {');
const adapterEnd = browserSource.indexOf('\n}\n', adapterStart) + 2;
assert.ok(adapterStart > 0 && adapterEnd > adapterStart, 'Pinned ChromeAdapter boundary missing; audit new SDK before adopting');
const ChromeAdapter = vm.runInNewContext(`(${browserSource.substring(adapterStart, adapterEnd)})`, {
 AIError, AIErrorCode:{API_NOT_ENABLED:'api-not-enabled',ERROR:'error'}, InferenceMode:modes,
 Availability:{UNAVAILABLE:'unavailable',DOWNLOADABLE:'downloadable',DOWNLOADING:'downloading',AVAILABLE:'available'},
 logger:{debug(){}}, defaultExpectedInputs:[{type:'text',languages:['en']}], defaultExpectedOutputs:[{type:'text',languages:['en']}]
});
test('ONLY_ON_DEVICE asks availability for exactly the caller locale and refuses an unavailable one before any session',async()=>{
 for (const locale of ['ko','en']) {
  const asked=[];let created=0;
  const createOptions={expectedInputs:[{type:'text',languages:[locale]}],expectedOutputs:[{type:'text',languages:[locale]}]};
  const provider={availability:async o=>{asked.push(o);return 'unavailable';},create:async()=>{created++;}};
  const adapter=new ChromeAdapter(provider,modes.ONLY_ON_DEVICE,{createOptions});
  await assert.rejects(adapter.isAvailable({}),e=>e.code==='api-not-enabled');
  assert.deepEqual(asked,[createOptions]);assert.equal(created,0);
 }
});
test('downloadable passes ONLY_ON_DEVICE isAvailable (the port must re-check) but not PREFER isAvailable',async()=>{
 for (const state of ['downloadable','downloading']) {
  let created=0;const provider={availability:async()=>state,create:async()=>{created++;}};
  assert.equal(await new ChromeAdapter(provider,modes.ONLY_ON_DEVICE,{createOptions:{}}).isAvailable({contents:[]}),true);
  for (const mode of [modes.PREFER_ON_DEVICE,modes.PREFER_IN_CLOUD])
   assert.equal(await new ChromeAdapter(provider,mode,{createOptions:{}}).isAvailable({contents:[]}),false);
  assert.equal(created,0);
 }
});
test('the pinned GenerativeModel keeps the ChromeAdapter getGenerativeModel built, if any',()=>{
 assert.match(browserSource,/this\.chromeAdapter = chromeAdapter;/);
 assert.match(browserSource,/const chromeAdapter = ai\.chromeAdapterFactory\?\.\(hybridParams\.mode,/);
 // The node build registers no factory, so it never builds an adapter.
 assert.equal(/chromeAdapterFactory\(mode, window, params\)/.test(source),false);
});
