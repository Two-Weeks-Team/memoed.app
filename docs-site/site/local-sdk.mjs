import {initializeApp,deleteApp,SDK_VERSION} from 'firebase/app';
import * as firebaseAi from 'firebase/ai';
import init,{process_bytes} from './memoed_wasm.js';
import {createMemoedCore} from '../../adapters/web/memoed.mjs';
import {createMemoedRuntime} from '../../adapters/web/runtime.mjs';
import {createFirebaseSdkPort,measureChromeInput,measureChromeOutput} from '../../adapters/web/firebase-port.mjs';

/** One credential-free SDK call on the visitor's already-available local model.
 * Synthetic Store/authority. Product decisions and prompts remain in real Rust.
 */
export async function runCredentialFreeLocalExample(core,original,{onView=()=>{},onRuntime=()=>{}}={}) {
 const report={sdkVersion:SDK_VERSION,status:'unavailable',generationCalls:0,inputMeasurements:[],outputMeasurements:[],remoteFetchAttempts:0,credentialFree:true,authorityAndStore:'synthetic memory only'};
 if(SDK_VERSION!=='13.3.0'||!globalThis.isSecureContext||!globalThis.navigator?.userAgentData?.brands?.some(b=>b.brand==='Google Chrome'&&Number(b.version)>=157)||typeof globalThis.LanguageModel!=='function')return report;
 const activation=navigator.userActivation.isActive;
 report.availability=await LanguageModel.availability({expectedInputs:[{type:'text',languages:['en']}],expectedOutputs:[{type:'text',languages:['en']}]});
 if(report.availability!=='available')return report;
 if(!activation){report.reason='user_activation_required';return report;}
 const fixture=structuredClone(original),now=Date.now(),deadline=now+180000;
 Object.assign(fixture.spec,{nowMs:now,deadlineMs:deadline,stopAtMs:deadline,inputText:'Read all three selected synthetic sources and compare their evidence with citations.'});
 fixture.spec.lease.expiresAtMs=deadline+60000;fixture.spec.scope.cloudAi=false;
 fixture.configuration.mode='only_on_device';fixture.configuration.localAllowed=true;
 fixture.configuration.host={platform:'chrome',surface:'firebase_web',sdkVersion:'13.3.0',localApi:true,localReady:true,secureContext:true,userActivation:activation,noCloudGuardVerified:true,cloudApi:false,appCheckReady:false};
 Object.assign(fixture.configuration.modelProfile,{localModel:'chrome-managed',thinkingLevel:null});
 fixture.configuration.bounds=[{mode:'only_on_device',maximum:1,cloudMaximum:0,evidenceId:'credential-free-local-example',configDigest:fixture.configuration.modelProfile.configDigest}];
 const originalFetch=globalThis.fetch;let app;
 try{
  globalThis.fetch=async(input,options)=>{const url=new URL(typeof input==='string'?input:input.url,location.href);
   if(url.origin!==location.origin){report.remoteFetchAttempts++;throw new Error('REMOTE_FETCH_FORBIDDEN');}
   return originalFetch(input,options);
  };
  const sdk=createFirebaseSdkPort({firebaseAi,sdkVersion:'13.3.0',createAi:async()=>{
   app??=initializeApp({apiKey:'synthetic-local-only-no-key',projectId:'synthetic-local-only',appId:'1:1:web:synthetic-local-only'},'memoed-local-example-'+crypto.randomUUID());
   return firebaseAi.getAI(app,{backend:new firebaseAi.GoogleAIBackend()});
  },localGuard:async()=>report.remoteFetchAttempts===0&&await LanguageModel.availability({expectedInputs:[{type:'text',languages:['en']}],expectedOutputs:[{type:'text',languages:['en']}]})==='available',
   measureLocalInput:async(r,c)=>{if(report.inputMeasurements.length)throw new Error('LOCAL_MEASUREMENT_LIMIT');const value=await measureChromeInput(r,c);report.inputMeasurements.push(value);return value;},
   measureLocalOutput:async(r,raw,c)=>{if(report.outputMeasurements.length)throw new Error('LOCAL_MEASUREMENT_LIMIT');const value=await measureChromeOutput(r,raw,c);report.outputMeasurements.push(value);return value;},
   onDispatch:async()=>{if(report.generationCalls>=1)throw new Error('LOCAL_EXAMPLE_ONE_CALL_LIMIT');report.generationCalls++;}});
  let saved=null;const claims=new Set(),outcomes=[];
  const journal={load:async()=>structuredClone(saved),loadOutcome:async(id,kind)=>structuredClone(outcomes.find(o=>o.effect.id===id&&o.effect.kind===kind)?.event??null),
   commit:async(expected,next)=>{if((saved?.state.revision??0)!==expected)return false;saved=structuredClone(next);return true;},
   claim:async(id,expected)=>{if(saved?.state.revision!==expected||saved.state.pending?.id!==id||claims.has(id))return false;claims.add(id);return true;},recordOutcome:async(effect,event)=>{outcomes.push({effect:structuredClone(effect),event:structuredClone(event)});}};
  const scope=fixture.spec.scope;
  const ports={authority:async()=>({ownerId:fixture.spec.ownerId,scopeDigest:scope.digest,epoch:scope.epoch,sourceRevision:scope.sourceRevision,cloudAi:false,sync:false,share:false,deleted:false,observedAtMs:Date.now(),leaseGeneration:fixture.spec.lease.generation,serverSequence:scope.serverSequence,sourceVersions:scope.sourceVersions}),execute:async(e,c)=>{
   switch(e.kind){
    case 'refresh_authority':return {type:'authority_refreshed',effectId:e.id};
    case 'measure_input':case 'invoke_sdk':return sdk(e,c);
    case 'reserve_attempts':return {type:'reservation_committed',effectId:e.id,receiptId:'synthetic-reservation'};
    case 'read_tool':return {type:'host_completed',effectId:e.id,success:true,receiptId:'synthetic-read',records:fixture.spec.records.filter(r=>e.command.sources.some(s=>s.originalId===r.original.id&&s.revision===r.revision))};
    case 'commit_artifact':return {type:'host_completed',effectId:e.id,success:true,receiptId:'synthetic-commit',records:[]};
    case 'cancel_operation':case 'release_reservation':return {type:'cleanup_finished',effectId:e.id,success:true};
    default:throw new Error('UNSUPPORTED_EXAMPLE_EFFECT');
   }
  }};
  const runtime=createMemoedRuntime({core,ports,journal,onView});onRuntime(runtime);await runtime.start(fixture.spec,fixture.configuration);await runtime.run();
  report.status=runtime.view.status;report.view=runtime.view;report.state=runtime.state;report.outcomes=outcomes;
 }catch(error){report.status='failed';report.error=error.code??error.name??'unknown';}
 finally{try{if(app)await deleteApp(app);}finally{globalThis.fetch=originalFetch;}}
 return report;
}
if(typeof document!=='undefined'){
 const button=document.querySelector('#run-local-sdk'),output=document.querySelector('#local-sdk-output'),cancel=document.querySelector('#cancel-local-sdk');let used=false,active=null;
 cancel?.addEventListener('click',async()=>{cancel.disabled=true;if(active)try{await active.cancel();}catch{}});
 if(button)button.addEventListener('click',async()=>{
  if(used)return;used=true;button.disabled=true;output.textContent='Checking an already-available local model…';
  try{await init();const fixture=await(await fetch('/example.json')).json();
   const report=await runCredentialFreeLocalExample(createMemoedCore({process_bytes}),fixture,{onRuntime:runtime=>{active=runtime;},onView:view=>{if(cancel)cancel.disabled=!view.canCancel;output.textContent=JSON.stringify(view,null,2);}});
   globalThis.memoedLocalExample=report;output.textContent=JSON.stringify(report,null,2);
  }catch(error){output.textContent=JSON.stringify({status:'failed',error:error.code??error.name??'unknown'});}
  finally{if(cancel)cancel.disabled=true;active=null;}
 });
}
