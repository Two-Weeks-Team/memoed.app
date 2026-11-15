import test from 'node:test';import assert from 'node:assert/strict';
import {runCredentialFreeLocalExample} from './dist/local-sdk.mjs';
test('an unsupported actual host runs no Core task, SDK model or network request',async()=>{
 let coreCalls=0,fetches=0;const fetch=globalThis.fetch;
 globalThis.fetch=async()=>{fetches++;throw new Error('MUST_NOT_FETCH');};
 try{const result=await runCredentialFreeLocalExample(()=>{coreCalls++;throw new Error('MUST_NOT_RUN');},null);
  assert.equal(result.status,'unavailable');assert.equal(result.generationCalls,0);assert.equal(coreCalls,0);assert.equal(fetches,0);
 }finally{globalThis.fetch=fetch;}
});
test('unit fault injection: a downloadable local model is reported without download or inference',async()=>{
 const names=['navigator','isSecureContext','LanguageModel'];const previous=names.map(n=>Object.getOwnPropertyDescriptor(globalThis,n));let creates=0;
 try{
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{userAgentData:{brands:[{brand:'Google Chrome',version:'157'}]},userActivation:{isActive:true}}});
  Object.defineProperty(globalThis,'isSecureContext',{configurable:true,value:true});
  Object.defineProperty(globalThis,'LanguageModel',{configurable:true,value:Object.assign(function(){},{availability:async()=> 'downloadable',create:async()=>{creates++;throw new Error('MUST_NOT_DOWNLOAD');}})});
  const result=await runCredentialFreeLocalExample(()=>{throw new Error('MUST_NOT_RUN_CORE');},null);
  assert.equal(result.status,'unavailable');assert.equal(result.availability,'downloadable');assert.equal(result.generationCalls,0);assert.equal(creates,0);
 }finally{names.forEach((n,i)=>{if(previous[i])Object.defineProperty(globalThis,n,previous[i]);else delete globalThis[n];});}
});
