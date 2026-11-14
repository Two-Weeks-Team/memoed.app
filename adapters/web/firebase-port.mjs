/** Official Firebase Web13.3 stateless SDK port. All task instructions, JSON
 * schemas, modes, limits and fallback decisions arrive from the Rust effect.
 * createAi is lazy so a failed local-only guard initializes no cloud object.
 */
const encoder=new TextEncoder();
function ordered(v){if(Array.isArray(v))return v.map(ordered);if(v&&typeof v==='object')return Object.fromEntries(Object.keys(v).sort().map(k=>[k,ordered(v[k])]));return v;}
async function digest(bytes){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');}
function base64(bytes){let s='';for(let i=0;i<bytes.length;i+=16384)s+=String.fromCharCode(...bytes.subarray(i,i+16384));return btoa(s);}
function classify(error,signal){
 const status=error?.customErrorData?.status??error?.customData?.status;
 if(signal?.aborted||error?.name==='AbortError')return 'deadline';
 if(status===429)return 'rate_limited';if(status===401||status===403)return 'permission_denied';
 if(error?.code==='ai/unsupported')return 'unsupported';
 if(error?.code==='ai/invalid-schema'||error?.code==='ai/request-error')return 'invalid_response';
 return 'unknown';
}
export function createFirebaseSdkPort({firebaseAi,createAi,sdkVersion,clock=Date.now,
 localGuard=async()=>false,resolveMedia=async()=>{throw new Error('MEDIA_PORT_MISSING');},observeResponse=async()=>({}),onDispatch=async()=>{}}) {
 return async function invoke(effect,{signal}={}) {
  const fail=(error,noDispatchVerified)=>({type:'sdk_failed',effectId:effect.id,error,noDispatchVerified});
  const r=effect.request;
  if(effect.kind!=='invoke_sdk'||r?.surface!=='firebase_web'||sdkVersion!=='13.3.0'||r.sdkVersion!==sdkVersion)return fail('unsupported',true);
  let invoked=false;
  try{
   if(clock()>=r.deadlineMs||signal?.aborted)return fail('deadline',true);
   const content=r.payload.content;
   if(await digest(encoder.encode(JSON.stringify(ordered(content))))!==r.payload.sha256)return fail('invalid_response',true);
   if(r.mode==='only_on_device'&&!await localGuard(r))return fail('unsupported',true);
   const parts=[{text:content.prompt}];
   const handles=[...(r.media?.audioSegments??[]),...(r.media?.frames??[])];
   for(const handle of handles){
    const media=await resolveMedia(handle,r);
    const bytes=media?.bytes;
    if(!(bytes instanceof Uint8Array)||media.mimeType!==handle.mimeType||await digest(bytes)!==handle.sha256)return fail('invalid_response',true);
    parts.push({inlineData:{mimeType:handle.mimeType,data:base64(bytes)}});
   }
   const config={maxOutputTokens:content.maxOutputTokens,responseMimeType:'application/json',responseJsonSchema:content.schema};
   if(content.thinkingLevel)config.thinkingConfig={thinkingLevel:content.thinkingLevel};
   const approximateWire=encoder.encode(JSON.stringify({contents:[{role:'user',parts}],generationConfig:config})).length;
   if(approximateWire>Math.min(10*1024*1024,r.envelope.serializedBytes))return fail('invalid_response',true);
   const left=r.deadlineMs-clock();if(left<=0)return fail('deadline',true);
   const bounded=AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(left)]);
   const mode=firebaseAi.InferenceMode[r.mode.toUpperCase()];if(!mode)return fail('unsupported',true);
   const model=firebaseAi.getGenerativeModel(await createAi(r),{
    mode,inCloudParams:{model:r.modelProfile.cloudModel,generationConfig:config},
    onDeviceParams:{createOptions:{expectedInputs:[{type:'text',languages:['en']}],expectedOutputs:[{type:'text',languages:['en']}],signal:bounded},promptOptions:{responseConstraint:content.schema,signal:bounded}}
   });
   const startedAtMs=clock();await onDispatch(effect);invoked=true;
   const result=await model.generateContent(parts,{signal:bounded});
   const finishedAtMs=clock();const response=result.response;
   const local=response.inferenceSource===firebaseAi.InferenceSource.ON_DEVICE;
   const cloud=response.inferenceSource===firebaseAi.InferenceSource.IN_CLOUD;
   const observed=await observeResponse(effect,response);
   const rawReason=response.candidates?.[0]?.finishReason;
   const finishReason=rawReason==='STOP'||(local&&rawReason===undefined)?'stop':rawReason==='MAX_TOKENS'?'max_tokens':rawReason==='SAFETY'||response.promptFeedback?.blockReason?'safety':'other';
   let rawOutput='';try{rawOutput=response.text();}catch{}
   const usage=response.usageMetadata;
   return {type:'sdk_returned',effectId:effect.id,request:r,provenance:local?'on_device':cloud?'in_cloud':'unknown',
    observedLocal:observed.localDispatches??(local?1:0),observedCloud:observed.cloudDispatches??(cloud?1:0),verifiedUnused:observed.verifiedUnused??0,finishReason,rawOutput,
    observation:{sdkVersion,modelId:local?r.modelProfile.localModel:r.modelProfile.cloudModel,returnedModelId:response.modelVersion??null,
     startedAtMs,finishedAtMs,traceId:observed.traceId??effect.id,
     rawSha256:observed.rawSha256??null,
     usage:usage?{inputTokens:usage.promptTokenCount??null,outputTokens:usage.candidatesTokenCount??null,thinkingTokens:usage.thoughtsTokenCount??null,cachedTokens:usage.cachedContentTokenCount??null}:null}};
  }catch(error){return fail(classify(error,signal),!invoked);}
 };
}
