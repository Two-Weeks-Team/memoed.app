/** PR-C2 companion-local CloudAI=false run: only createMemoedCore and
 * createMemoedRuntime over the C1 store, ONLY_ON_DEVICE, and zero generation
 * and zero cloud traffic whenever any condition is unclear. Synthetic only
 * (see companion-fixture.mjs); not live inference or real-host evidence. */
import test from 'node:test';import assert from 'node:assert/strict';
import {documents,localHarness,localInput,rows} from './companion-fixture.mjs';
import {startCompanionLocalRun} from '../src/local-run.ts';

test('control: every condition observed, local generation only and no cloud traffic',async()=>{
 const h=localHarness(),docs=documents(),store=await docs.open();
 const result=await h.with(()=>startCompanionLocalRun({...h.options({store}),...localInput()}));
 assert.equal(result.status,'ran',JSON.stringify(result));
 assert.ok(result.generationCalls>=1);assert.equal(h.stub.calls.generateContent,result.generationCalls);
 assert.equal(h.stub.calls.countTokens,0);assert.equal(h.counts.fetch,0);
 assert.equal(result.view.ledger.observedLocal,result.generationCalls);assert.equal(result.view.ledger.observedCloud,0);
 // The run state lives in the C1 store, sealed, and its outcomes are claimed.
 assert.equal(rows(docs,'runs').size,1);assert.ok(rows(docs,'claims').size>=result.generationCalls);
 assert.equal(rows(docs,'claims').size,rows(docs,'outcomes').size);
 assert.equal(JSON.stringify([...rows(docs,'runs').values()]).includes('synthetic beach'),false);
 store.close();
});

/** Each unclear condition alone, observed before Core begins: refused with
 * that reason, no run state, no claim, no SDK object, zero generation and
 * zero cloud traffic. */
const refusals=[
 ['not_local_only','PREFER_ON_DEVICE is not a local-only run',{input:i=>{i.configuration.mode='prefer_on_device';i.configuration.bounds[0].mode='prefer_on_device';}}],
 ['not_local_only','PREFER_ON_DEVICE requested with a local-only bound',{input:i=>{i.configuration.mode='prefer_on_device';}}],
 ['not_local_only','PREFER_IN_CLOUD after a refusal is not a fallback',{input:i=>{i.configuration.mode='prefer_in_cloud';i.configuration.bounds[0].mode='prefer_in_cloud';}}],
 ['not_local_only','CloudAI=true',{input:i=>{i.spec.scope.cloudAi=true;}}],
 ['not_local_only','a cloud dispatch bound',{input:i=>{i.configuration.bounds[0].cloudMaximum=1;}}],
 ['not_local_only','local route not allowed',{input:i=>{i.configuration.localAllowed=false;}}],
 ['owner','another owner',{input:i=>{i.spec.ownerId='synthetic-other-owner';}}],
 ['language','a locale the model profile does not list',{input:i=>{i.spec.locale='en';i.configuration.modelProfile.languages=['ko'];}}],
 ['language','no run locale',{input:i=>{delete i.spec.locale;}}],
 ['support','insecure context',{harness:{env:{isSecureContext:false}}}],
 ['support','not a top-level document',{harness:{env:{top:'parent'}}}],
 ['support','not branded Chrome',{harness:{env:{navigator:{userAgentData:{brands:[{brand:'Microsoft Edge',version:'157'}]},userActivation:{isActive:true,hasBeenActive:true}}}}}],
 ['support','no local API',{harness:{env:{LanguageModel:undefined}}}],
 ['support','another SDK version',{sdkVersion:'13.4.0'}],
 ['availability','unavailable for the run locale',{harness:{availability:{ko:'unavailable',en:'available'}}}],
 ['availability','availability() fails',{harness:{availability:{}},provider:p=>{p.availability=async()=>{throw new Error('synthetic');};}}],
 ['readiness','downloadable (a download would start)',{harness:{availability:{ko:'downloadable'}}}],
 ['readiness','downloading',{harness:{availability:{ko:'downloading'}}}],
 ['user_activation','no user activation API',{harness:{activation:null}}],
 ['user_activation','never activated',{harness:{activation:{isActive:false,hasBeenActive:false}}}],
 ['input','empty text',{input:i=>{i.spec.inputText='  ';}}],
 ['input','audio input',{input:i=>{i.spec.audioChunks=1;}}],
 ['input','image input',{input:i=>{i.spec.includeVision=true;}}],
 ['input','media handles',{input:i=>{i.spec.media={audioSegments:[],frames:[]};}}],
 ['no_cloud_guard','the no-cloud guard does not hold',{harness:{guard:()=>false}}],
 ['no_cloud_guard','the no-cloud guard cannot be read',{harness:{guard:()=>{throw new Error('synthetic');}}}],
];
for(const [reason,label,{input=()=>{},harness={},provider,sdkVersion}] of refusals)test(`refused before Core: ${reason} (${label})`,async()=>{
 const h=localHarness(harness),docs=documents(),store=await docs.open();
 provider?.(h.provider);
 const result=await h.with(()=>startCompanionLocalRun({...h.options({store}),...(sdkVersion?{sdkVersion}:{}),...localInput(input)}));
 assert.deepEqual(result,{status:'refused',reason,generationCalls:0});
 h.assertNoGeneration(result,label);
 assert.equal(h.stub.calls.createAi,0,'no SDK object');assert.equal(h.counts.localMeasure,0,'no local measurement');
 assert.equal(rows(docs,'runs').size,0,'Core never began');assert.equal(rows(docs,'claims').size,0);
 store.close();
});

/** Conditions read again during the run, at the step each one guards. */
async function midRun(flip,at){
 const h=localHarness(),docs=documents(),store=await docs.open();
 const options=h.options({store}),host=options.hostEffect;
 options.hostEffect=async(effect,context)=>{if(effect.kind===at)flip(h.state);return host(effect,context);};
 const result=await h.with(()=>startCompanionLocalRun({...options,...localInput()}));
 store.close();return {h,result};
}
test('activation lost before the local measurement: no measurement and no generation',async()=>{
 const {h,result}=await midRun(state=>{state.activation={isActive:false,hasBeenActive:false};},'refresh_authority');
 assert.equal(result.status,'ran');h.assertNoGeneration(result,'activation before measurement');
 assert.equal(h.counts.localMeasure,0,'the measurement gate reads activation again');
 assert.equal(result.view.ledger.observedLocal,0);
});
test('activation lost after the measurement: the local guard refuses generation',async()=>{
 const {h,result}=await midRun(state=>{state.activation={isActive:false,hasBeenActive:false};},'reserve_attempts');
 assert.equal(result.status,'ran');h.assertNoGeneration(result,'activation before generation');
 assert.equal(h.counts.localMeasure,1);assert.equal(h.stub.calls.createAi,0,'refused before any SDK object');
});
test('readiness lost after the measurement (a download would start): no generation',async()=>{
 const {h,result}=await midRun(state=>{state.availability.ko='downloadable';},'reserve_attempts');
 assert.equal(result.status,'ran');h.assertNoGeneration(result,'readiness before generation');
});
test('the no-cloud guard lost during the run: no generation',async()=>{
 const {h,result}=await midRun(state=>{state.guard=()=>false;},'reserve_attempts');
 assert.equal(result.status,'ran');h.assertNoGeneration(result,'guard before generation');
});
test('an input larger than the local model admits: Core admits no generation',async()=>{
 const h=localHarness({measureTokens:5000}),docs=documents(),store=await docs.open();
 const result=await h.with(()=>startCompanionLocalRun({...h.options({store}),...localInput()}));
 assert.equal(result.status,'ran');h.assertNoGeneration(result,'input too large');
 assert.equal(h.counts.localMeasure,1);assert.equal(result.view.ledger.reserved+result.view.ledger.committed,0);
 store.close();
});
