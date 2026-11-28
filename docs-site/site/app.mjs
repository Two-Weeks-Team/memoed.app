import init,{process_bytes} from './memoed_wasm.js';
import {createMemoedCore} from './memoed.mjs';
import {createMemoedRuntime} from './runtime.mjs';
const $=s=>document.querySelector(s),pretty=v=>JSON.stringify(v,null,2);
const tabs=[...document.querySelectorAll('[role=tab]')];
function selectTab(tab){
 for(const t of tabs){const active=t===tab;t.setAttribute('aria-selected',String(active));t.tabIndex=active?0:-1;$('#'+t.getAttribute('aria-controls')).hidden=!active;}
}
for(const [index,tab] of tabs.entries()){
 tab.tabIndex=index===0?0:-1;tab.addEventListener('click',()=>selectTab(tab));
 tab.addEventListener('keydown',e=>{let target;if(e.key==='ArrowRight')target=tabs[(index+1)%tabs.length];if(e.key==='ArrowLeft')target=tabs[(index+tabs.length-1)%tabs.length];if(e.key==='Home')target=tabs[0];if(e.key==='End')target=tabs.at(-1);if(target){e.preventDefault();selectTab(target);target.focus();}});
}
const navLinks=[...document.querySelectorAll('nav a')];
$('#nav-search').addEventListener('input',e=>{let matches=0;const query=e.target.value.trim().toLowerCase();for(const link of navLinks){const section=$(link.hash);link.hidden=!!query&&!section.textContent.toLowerCase().includes(query);if(!link.hidden)matches++;}$('#nav-empty').hidden=matches!==0;});
const observer=new IntersectionObserver(entries=>{for(const entry of entries)if(entry.isIntersecting){for(const a of navLinks){if(a.hash==='#'+entry.target.id)a.setAttribute('aria-current','location');else a.removeAttribute('aria-current');}}},{rootMargin:'-15% 0px -60% 0px'});
for(const section of document.querySelectorAll('main section'))observer.observe(section);
// This synthetic walkthrough makes no SDK call. The separate opt-in local SDK
// example is credential-free; CSP limits all connections to this origin.
let core,fixture,runtime,epoch=0,running=false,syntheticClock=1000;
function render(view){$('#flow-status').textContent=view.status;$('#flow-output').textContent=pretty(view);$('#cancel-flow').disabled=!view.canCancel;}
function trace(text){const li=document.createElement('li');li.textContent=text;$('#effect-trace').append(li);}
function reset(){epoch++;runtime=null;running=false;syntheticClock=1000;$('#effect-trace').replaceChildren();trace('Ready · synthetic ports');$('#flow-output').textContent='{}';$('#flow-status').textContent=core?'Ready':'Loading WASM…';$('#run-flow').disabled=!core;$('#run-prepare').disabled=!core;$('#cancel-flow').disabled=true;}
function createDemo(){
 let saved=null;const claims=new Set(),outcomes=[];
 const journal={loadOutcome:async(id,kind)=>structuredClone(outcomes.find(row=>(row.effect?.id??row.id)===id&&(row.effect?.kind??row.kind)===kind)?.event??null),load:async()=>structuredClone(saved),commit:async(expected,result)=>{if((saved?.state.revision??0)!==expected)return false;saved=structuredClone(result);return true;},claim:async(id,expected)=>{if(saved?.state.revision!==expected||saved.state.pending?.id!==id||claims.has(id))return false;claims.add(id);return true;},recordOutcome:async(effect,event)=>{outcomes.push({effect,event});}};
 const authority=async()=>({ownerId:fixture.spec.ownerId,scopeDigest:fixture.spec.scope.digest,epoch:1,sourceRevision:1,cloudAi:true,sync:false,share:false,deleted:false,observedAtMs:syntheticClock,leaseGeneration:1,serverSequence:1,sourceVersions:fixture.spec.scope.sourceVersions});
 const ports={authority,execute:async(effect,{signal})=>{
  trace(effect.kind+(effect.task?' · '+effect.task:''));syntheticClock+=10;
  switch(effect.kind){
   case 'measure_input':{const r=effect.request;return {type:'input_measured',effectId:effect.id,measurements:[{method:'firebase_cloud_count_tokens',payloadSha256:r.payload.sha256,mediaSha256:null,sdkVersion:r.sdkVersion,modelId:r.modelProfile.cloudModel,modelConfigDigest:r.modelProfile.configDigest,totalTokens:1,startedAtMs:syntheticClock,finishedAtMs:syntheticClock,completeEnvelope:true,responseSha256:'a'.repeat(64)}]};}
   case 'refresh_authority':return {type:'authority_refreshed',effectId:effect.id};
   case 'reserve_attempts':return {type:'reservation_committed',effectId:effect.id,receiptId:'synthetic-'+effect.id};
   case 'invoke_sdk':{
    await new Promise((resolve,reject)=>{const timer=setTimeout(resolve,600);signal.addEventListener('abort',()=>{clearTimeout(timer);reject(new DOMException('Cancelled','AbortError'));},{once:true});});
    const packet=effect.context.explainPacket;
    // Explicit synthetic provider candidates, not an alternate workflow engine.
    // Rust supplies the checked packet and owns all classification/validation.
    const rawOutput=effect.task==='plan'?pretty({type:'plan',steps:[{tool:'get_evidence',sources:fixture.spec.scope.sources}]}):pretty({type:'explain',claim:{placeId:'gangmun',visited:true,sources:[fixture.spec.scope.sources[0]]},cards:packet.cards.filter(c=>c.focus).map(c=>({cardId:c.id,body:c.allowedBody,evidenceIds:[c.evidence.id]}))});
    return {type:'sdk_returned',effectId:effect.id,request:effect.request,provenance:'in_cloud',observedLocal:0,observedCloud:1,verifiedUnused:0,finishReason:'stop',rawOutput,
     observation:{sdkVersion:'13.3.0',modelId:'gemini-3.5-flash-lite',startedAtMs:effect.request.dispatchedAtMs,finishedAtMs:syntheticClock,traceId:effect.id,usage:null}};
   }
   case 'read_tool':return {type:'host_completed',effectId:effect.id,success:true,receiptId:'synthetic-read',records:fixture.spec.records.filter(r=>effect.command.sources.some(s=>s.originalId===r.original.id))};
   case 'commit_artifact':return {type:'host_completed',effectId:effect.id,success:true,receiptId:'synthetic-commit',records:[]};
   case 'cancel_operation':case 'release_reservation':return {type:'cleanup_finished',effectId:effect.id,success:true};
   default:throw new Error('UNEXPECTED_SYNTHETIC_EFFECT');
  }
 }};
 const generation=epoch;
 return createMemoedRuntime({core,ports,journal,clock:()=>syntheticClock,onView:view=>{if(generation===epoch)render(view);}});
}
$('#run-flow').disabled=true;
async function runFlow(kind){
 if(!core||running)return;
 reset();const generation=epoch;running=true;$('#run-flow').disabled=true;$('#run-prepare').disabled=true;runtime=createDemo();
 try{await runtime.start({...structuredClone(fixture.spec),kind},structuredClone(fixture.configuration));await runtime.run();if(generation===epoch)render(runtime.view);}
 catch(e){if(generation===epoch){$('#flow-status').textContent='Error: '+e.message;trace('Error · '+e.message);}}
 finally{if(generation===epoch){running=false;$('#cancel-flow').disabled=true;$('#run-flow').disabled=false;$('#run-prepare').disabled=false;}}
}
$('#run-flow').addEventListener('click',()=>runFlow('text_goal'));
$('#run-prepare').addEventListener('click',()=>runFlow('prepare'));
$('#cancel-flow').addEventListener('click',async()=>{if(!runtime||!running)return;$('#cancel-flow').disabled=true;try{await runtime.cancel();render(runtime.view);}catch(e){$('#flow-status').textContent='Error: '+e.message;}});
$('#reset-flow').addEventListener('click',async()=>{const previous=runtime;if(previous&&running)try{await previous.cancel();}catch{}reset();});
$('#run-json').addEventListener('click',()=>{try{const value=JSON.parse($('#json-input').value);const response=core(value);$('#json-output').textContent=pretty(response);$('#json-status').textContent=response.ok?'Core accepted':'Core error: '+response.error.code;}catch(e){$('#json-output').textContent=pretty({error:e.message});$('#json-status').textContent='Invalid request';}});
$('#copy-json').addEventListener('click',async()=>{try{await navigator.clipboard.writeText($('#json-input').value);$('#json-status').textContent='Request copied';}catch{$('#json-input').focus();$('#json-input').select();$('#json-status').textContent='Select and copy the request';}});
$('#example-select').addEventListener('change',event=>{
 const request=event.target.selectedOptions[0].request;
 if(request){$('#json-input').value=pretty(request);$('#json-output').textContent='{}';$('#json-status').textContent='Example loaded · run to execute Rust';}
});
try{
 const [manifest,example,sourceExamples]=await Promise.all([fetch('/manifest.json').then(r=>{if(!r.ok)throw new Error('Manifest unavailable');return r.json();}),fetch('/example.json').then(r=>r.json()),fetch('/source-examples.json').then(r=>{if(!r.ok)throw new Error('Source examples unavailable');return r.json();})]);
 fixture=example;$('#json-input').value=pretty(example);
 for(const item of [{id:'runtime-begin',request:example},...sourceExamples]){
  const option=document.createElement('option');option.value=item.id;option.textContent=item.id;option.request=item.request;$('#example-select').append(option);
 }
 $('#release').textContent='Source '+manifest.sourceHead.slice(0,12)+' · Rust '+manifest.toolchains.rust+' · ABI/schema '+manifest.schemaVersion;
 const p=document.createElement('p');p.textContent='Source: '+manifest.sourceHead+' · Rust tree: '+manifest.rustTreeSha256+' · Built: '+manifest.builtAt;
 const a=document.createElement('a');a.href='https://github.com/Two-Weeks-Team/memoed.app/tree/'+manifest.sourceHead;a.textContent='Inspect exact source ↗';
 $('#source-status').replaceChildren(p,a);
 await init();core=createMemoedCore({process_bytes});reset();
}catch(e){$('#flow-status').textContent='Load failed: '+e.message;$('#release').textContent='Source manifest failed to load';$('#run-json').disabled=true;$('#copy-json').disabled=true;}
