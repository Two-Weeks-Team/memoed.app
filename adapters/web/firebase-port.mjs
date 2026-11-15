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
 if(error?.code==='ai/unsupported'||/^LOCAL_(MEASUREMENT|MEDIA)/.test(error?.message??''))return 'unsupported';
 if(error?.code==='ai/invalid-schema'||error?.code==='ai/request-error')return 'invalid_response';
 return 'unknown';
}
const localCreateOptions=signal=>({expectedInputs:[{type:'text',languages:['en']}],expectedOutputs:[{type:'text',languages:['en']}],signal});
/** Official Chrome Prompt API only, same stateless messages/options as the
 * pinned Firebase adapter. No generation or remote token-count fallback. */
export async function measureChromeInput(request,{signal}={}) {
 if(!globalThis.isSecureContext||!globalThis.navigator?.userAgentData?.brands?.some(b=>b.brand==='Google Chrome'&&Number(b.version)>=157)||typeof globalThis.LanguageModel!=='function')throw new Error('LOCAL_MEASUREMENT_UNAVAILABLE');
 if(request.media?.audioSegments?.length||request.media?.frames?.length)throw new Error('LOCAL_MEDIA_MEASUREMENT_UNVERIFIED');
 const options=localCreateOptions(signal);
 if(await LanguageModel.availability(options)!=='available')throw new Error('LOCAL_MEASUREMENT_NOT_READY');
 const session=await LanguageModel.create(options);
 try{
  if(typeof session.measureContextUsage!=='function'||session.contextUsage!==0)throw new Error('LOCAL_MEASUREMENT_UNAVAILABLE');
  const totalTokens=await session.measureContextUsage([{role:'user',content:[{type:'text',value:request.payload.content.prompt}]}],{responseConstraint:request.payload.content.schema,signal});
  if(!Number.isSafeInteger(totalTokens)||totalTokens<0||totalTokens>session.contextWindow)throw new Error('LOCAL_INPUT_TOO_LARGE');
  return {totalTokens,contextWindow:session.contextWindow};
 }finally{session.destroy();}
}
/** Same managed tokenizer, returned text as a user message without a response
 * constraint. Role/context overhead makes this a conservative output bound;
 * it is not provider usage or a physical generation cap. */
export async function measureChromeOutput(request,rawOutput,{signal}={}) {
 return measureChromeInput({...request,media:null,payload:{content:{prompt:rawOutput,schema:undefined}}},{signal});
}
export function createFirebaseSdkPort({firebaseAi,createAi,sdkVersion,clock=Date.now,
 localGuard=async()=>false,measureLocalInput=measureChromeInput,measureLocalOutput=measureChromeOutput,resolveMedia=async()=>{throw new Error('MEDIA_PORT_MISSING');},observeResponse=async()=>({}),onDispatch=async()=>{}}) {
 return async function execute(effect,{signal}={}) {
  const measuring=effect.kind==='measure_input';
  let measuringLocal=false;
  const fail=(error,noDispatchVerified)=>measuring?{type:'input_measurement_failed',effectId:effect.id,error,...(measuringLocal&&error==='unsupported'?{localUnavailable:true}:{})}:{type:'sdk_failed',effectId:effect.id,error,noDispatchVerified};
  const r=effect.request;
  if(!['invoke_sdk','measure_input'].includes(effect.kind)||r?.surface!=='firebase_web'||sdkVersion!=='13.3.0'||r.sdkVersion!==sdkVersion)return fail('unsupported',true);
  let invoked=false,bounded=null;
  try{
   if(!measuring&&effect.inputVerified!==true)return fail('input_rejected',true);
   if(clock()>=r.deadlineMs||signal?.aborted)return fail('deadline',true);
   const apiAbsent=r.localApiUnavailable===true;
   const providerAbsent=()=> (typeof window==='undefined'?globalThis:window).LanguageModel===undefined;
   if(apiAbsent&&(r.mode!=='prefer_on_device'||!providerAbsent()))return fail('unsupported',true);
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
   bounded=AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(left)]);
   const mode=firebaseAi.InferenceMode[r.mode.toUpperCase()];if(!mode)return fail('unsupported',true);
   // A local tokenizer needs no Firebase object. The pinned hybrid SDK still
   // requires an inCloudParams model for ONLY_ON_DEVICE construction; use an
   // intentionally non-routable identifier if this local-only profile has none.
   // No cloud measurement or cloud mode can use that placeholder.
   let model;
   const sdkModel=async()=>{
    if(model)return model;
    const ai=await createAi(r);
    if(apiAbsent&&!providerAbsent())throw Object.assign(new Error('LOCAL_MEASUREMENT_UNAVAILABLE'),{code:'ai/unsupported'});
    return model=firebaseAi.getGenerativeModel(ai,{
     mode,inCloudParams:{model:r.modelProfile.cloudModel??(r.mode==='only_on_device'?'memoed-unused-local-only':null),generationConfig:config},
     onDeviceParams:{createOptions:localCreateOptions(bounded),promptOptions:{responseConstraint:content.schema,signal:bounded}}
    });
   };
   if(measuring){
   const measurements=[];
   const measurement=async(method,modelId,operation)=>{
    const startedAtMs=clock(),response=await operation(),finishedAtMs=clock();
    if(!Number.isSafeInteger(response.totalTokens)||response.totalTokens<0)throw new Error('INVALID_TOKEN_COUNT');
    measurements.push({method,modelId,sdkVersion,modelConfigDigest:r.modelProfile.configDigest,
     payloadSha256:r.payload.sha256,mediaSha256:r.media?await digest(encoder.encode(JSON.stringify(ordered(r.media)))):null,
     totalTokens:response.totalTokens,startedAtMs,finishedAtMs,completeEnvelope:true,
     responseSha256:await digest(encoder.encode(JSON.stringify(ordered(response))))});
   };
   // Local measurement never calls countTokens: the pinned hybrid SDK's
   // countTokens method reaches cloud for PREFER, even if generation is local.
   if(r.mode!=='only_in_cloud'&&!apiAbsent){
    measuringLocal=true;
    await measurement('chrome_prompt_measure_context',r.modelProfile.localModel,()=>measureLocalInput(r,{signal:bounded}));
    measuringLocal=false;
   }
   if(r.mode!=='only_on_device')await measurement('firebase_cloud_count_tokens',r.modelProfile.cloudModel,
    async()=>(await sdkModel()).countTokens({contents:[{role:'user',parts}],generationConfig:config},{signal:bounded}));
   return {type:'input_measured',effectId:effect.id,measurements};
   }
   if(clock()>=r.deadlineMs||bounded.aborted)return fail('deadline',true);
   const sdk=await sdkModel();
   if(clock()>=r.deadlineMs||bounded.aborted)return fail('deadline',true);
   const startedAtMs=clock();await onDispatch(effect);invoked=true;
   const result=await sdk.generateContent(parts,{signal:bounded});
   const finishedAtMs=clock();const response=result.response;
   const local=response.inferenceSource===firebaseAi.InferenceSource.ON_DEVICE;
   const cloud=response.inferenceSource===firebaseAi.InferenceSource.IN_CLOUD;
   const observed=await observeResponse(effect,response);
   const rawReason=response.candidates?.[0]?.finishReason;
   const finishReason=rawReason==='STOP'||(local&&rawReason===undefined)?'stop':rawReason==='MAX_TOKENS'?'max_tokens':rawReason==='SAFETY'||response.promptFeedback?.blockReason?'safety':'other';
   let rawOutput='';try{rawOutput=response.text();}catch{}
   let outputTokenUpperBound=null;
   if(local){
    try{
     const started=clock(),measurement=await measureLocalOutput(r,rawOutput,{signal:bounded}),finished=clock();
     if(Number.isSafeInteger(measurement.totalTokens)&&measurement.totalTokens>0)outputTokenUpperBound={method:'chrome_prompt_measure_output_upper',
      rawSha256:await digest(encoder.encode(rawOutput)),payloadSha256:r.payload.sha256,modelConfigDigest:r.modelProfile.configDigest,
      totalTokens:measurement.totalTokens,startedAtMs:started,finishedAtMs:finished,responseSha256:await digest(encoder.encode(JSON.stringify(ordered(measurement))))};
    }catch{} // Retain the completed SDK result; Core withholds unmeasured output.
   }
   const usage=response.usageMetadata;
   return {type:'sdk_returned',effectId:effect.id,request:r,provenance:local?'on_device':cloud?'in_cloud':'unknown',
    observedLocal:observed.localDispatches??(local?1:0),observedCloud:observed.cloudDispatches??(cloud?1:0),verifiedUnused:observed.verifiedUnused??0,finishReason,rawOutput,
    observation:{sdkVersion,modelId:local?r.modelProfile.localModel:r.modelProfile.cloudModel,returnedModelId:response.modelVersion??null,
     startedAtMs,finishedAtMs,traceId:observed.traceId??effect.id,
     rawSha256:observed.rawSha256??null,outputTokenUpperBound,
     usage:usage?{inputTokens:usage.promptTokenCount??null,outputTokens:usage.candidatesTokenCount??null,thinkingTokens:usage.thoughtsTokenCount??null,cachedTokens:usage.cachedContentTokenCount??null}:null}};
  }catch(error){return fail(classify(error,bounded??signal),!invoked);}
 };
}
