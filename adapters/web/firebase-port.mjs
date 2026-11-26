/** Official Firebase Web13.3 stateless SDK port. All task instructions, JSON
 * schemas, modes, limits and fallback decisions arrive from the Rust effect.
 * createAi is lazy so a failed local-only guard initializes no cloud object.
 */
const encoder=new TextEncoder();
function ordered(v){if(Array.isArray(v))return v.map(ordered);if(v&&typeof v==='object')return Object.fromEntries(Object.keys(v).sort().map(k=>[k,ordered(v[k])]));return v;}
async function digest(bytes){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');}
function base64(bytes){let s='';for(let i=0;i<bytes.length;i+=16384)s+=String.fromCharCode(...bytes.subarray(i,i+16384));return btoa(s);}
/** The pinned @firebase/ai 3.1.0 AIError keeps the bare AIErrorCode
 * (`this.code = code`): 'unsupported', 'api-not-enabled', ... This port's own
 * errors use the 'ai/' prefix. Both spellings classify the same. */
const sdkCode=error=>typeof error?.code==='string'?error.code.replace(/^ai\//i,''):undefined;
const httpStatus=error=>error?.customErrorData?.status??error?.customData?.status;
// Diagnostics are separate from failure classification: never retain SDK
// messages, response bodies, credentials or arbitrary identifier strings.
const failureNames=new Set(['Error','TypeError','AbortError','FirebaseError','AIError']);
const failureCodes=new Set([
 'appCheck/already-initialized','appCheck/use-before-activation','appCheck/fetch-network-error','appCheck/fetch-parse-error',
 'appCheck/fetch-status-error','appCheck/storage-open','appCheck/storage-get','appCheck/storage-set',
 'appCheck/recaptcha-error','appCheck/initial-throttle','appCheck/throttled',
 ...['error','unsupported','api-not-enabled','invalid-schema','request-error','fetch-error','response-error','http-error'].flatMap(c=>[c,'ai/'+c])
]);
function observeFailure(observer,stage,error){
 try{
  let status=httpStatus(error)??error?.customData?.httpStatus,causeCode;
  // Pinned AI 3.1.0 wraps an App Check getHeaders failure in AIError('error')
  // without structured customData. Extract identifiers from that exact wrapper
  // only; the message/URL/body is never passed to the observer or retained.
  const message=error?.message;
  if(['error','ai/error'].includes(error?.code)&&typeof message==='string'&&message.length<=16384
   &&message.startsWith('AI: Error fetching from ')&&message.includes(': AppCheck: ')){
   const nested=message.match(/\((appCheck\/[a-z-]+)\)/)?.[1];
   if(failureCodes.has(nested)){
    causeCode=nested;
    const match=nested==='appCheck/fetch-status-error'?message.match(/HTTP status: (\d{3})\./)
     :['appCheck/initial-throttle','appCheck/throttled'].includes(nested)?message.match(/\b(\d{3}) error\. Attempts allowed again after /):null;
    status??=match?Number(match[1]):undefined;
   }
  }
  const observed=observer({stage,name:failureNames.has(error?.name)?error.name:null,
   code:failureCodes.has(error?.code)?error.code:null,...(causeCode?{causeCode}:{}),httpStatus:Number.isInteger(status)&&status>=100&&status<=599?status:null});
  // Observation never delays execution or replaces its original outcome.
  Promise.resolve(observed).catch(()=>{});
 }catch{}
}
function classify(error,signal){
 const status=httpStatus(error),code=sdkCode(error);
 if(signal?.aborted||error?.name==='AbortError')return 'deadline';
 // HTTP answers first: a cloud 403 SERVICE_DISABLED is api-not-enabled with a status.
 if(status===429)return 'rate_limited';if(status===401||status===403)return 'permission_denied';
 // unsupported: unsupported feature/route; api-not-enabled without an HTTP
 // status: ChromeAdapter.isAvailable found the local LanguageModel unavailable.
 if(code==='unsupported'||(code==='api-not-enabled'&&status===undefined)||/^LOCAL_(MEASUREMENT|MEDIA)/.test(error?.message??''))return 'unsupported';
 // Request/schema formation errors (Schema builder, on-device part conversion).
 if(code==='invalid-schema'||code==='request-error')return 'invalid_response';
 return 'unknown';
}
/** In ONLY_ON_DEVICE with a ChromeAdapter the pinned SDK has no cloud branch
 * (callCloudOrDevice) and raises these codes only before a session prompt:
 * isAvailable throws api-not-enabled for an unavailable model, callCloudOrDevice
 * throws unsupported when isAvailable is false, createSession throws unsupported
 * without a provider. Elsewhere 'unsupported' can follow a cloud response
 * (mapGenerateContentCandidates), so no other route verifies non-dispatch. */
const refusedBeforeLocalPrompt=error=>httpStatus(error)===undefined&&['unsupported','api-not-enabled'].includes(sdkCode(error));
/** The Core-bound run locale (`ko|en`) is the only language a local session may
 * expect. Anything else is unconfirmed: no local session, never an English
 * substitute (inference-contract.md, locale). */
const localLanguages=request=>request?.locale==='ko'||request?.locale==='en'?[request.locale]:null;
const localCreateOptions=(request,signal)=>{
 const languages=localLanguages(request);
 if(!languages)throw Object.assign(new Error('LOCAL_MEASUREMENT_UNAVAILABLE'),{code:'ai/unsupported'});
 return {expectedInputs:[{type:'text',languages}],expectedOutputs:[{type:'text',languages}],signal};
};
/** A1 versioned task schemas (inference-contract.md, schema ids). The identity
 * copy must equal the hashed payload copy; an unknown id fails closed. Like
 * Core `request_contract_matches`, a request restored from before schema ids is
 * legacy only if every A1 field is absent (Core also checks spec.memoTargets,
 * which no effect carries); a partial A1 binding is rejected. */
export const TASK_SCHEMA_IDS=Object.freeze({plan:'plan@1',ptt_asr:'asr@1',capture_asr:'asr@1',vision:'ocr@1',explain:'explain@1',prepare:'explain@1',memo:'memo-draft@2',extract:'extract@1'});
const SCHEMA_OUTPUT_TYPES={'plan@1':'plan','asr@1':'transcript','ocr@1':'vision','explain@1':'explain','memo-draft@2':'memo','extract@1':'extract'};
const absent=value=>value===undefined||value===null||value==='';
export function schemaIdentityError(request){
 const content=request?.payload?.content??{};
 if(absent(request?.schemaId))return [content.schemaId,content.locale,content.promptVersion,content.validatorVersion,request?.locale,request?.sourceRevision]
  .every(absent)&&!request?.baseRevisions?.length?null:'invalid_response';
 const id=TASK_SCHEMA_IDS[request.task];
 if(!id||request.schemaId!==id)return 'unsupported';
 const locale=request.locale,type=content.schema?.properties?.type?.enum;
 if(content.schemaId!==id||!['ko','en'].includes(locale)||content.locale!==locale||!Number.isSafeInteger(request.sourceRevision)
  ||content.promptVersion!==`${id}:${locale}:prompt@1`||content.validatorVersion!==`${id}:${locale}:validator@1`
  ||!Array.isArray(type)||type.length!==1||type[0]!==SCHEMA_OUTPUT_TYPES[id])return 'invalid_response';
 return null;
}
/** Official Chrome Prompt API only, same stateless messages/options as the
 * pinned Firebase adapter. No generation or remote token-count fallback. */
export async function measureChromeInput(request,{signal}={}) {
 if(!globalThis.isSecureContext||!globalThis.navigator?.userAgentData?.brands?.some(b=>b.brand==='Google Chrome'&&Number(b.version)>=157)||typeof globalThis.LanguageModel!=='function')throw new Error('LOCAL_MEASUREMENT_UNAVAILABLE');
 if(request.media?.audioSegments?.length||request.media?.frames?.length)throw new Error('LOCAL_MEDIA_MEASUREMENT_UNVERIFIED');
 const options=localCreateOptions(request,signal);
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
 localGuard=async()=>false,measureLocalInput=measureChromeInput,measureLocalOutput=measureChromeOutput,resolveMedia=async()=>{throw new Error('MEDIA_PORT_MISSING');},observeResponse=async()=>({}),onDispatch=async()=>{},onFailure=()=>{}}) {
 return async function execute(effect,{signal}={}) {
  const measuring=effect.kind==='measure_input';
  let measuringLocal=false;
  const fail=(error,noDispatchVerified)=>measuring?{type:'input_measurement_failed',effectId:effect.id,error,...(measuringLocal&&error==='unsupported'?{localUnavailable:true}:{})}:{type:'sdk_failed',effectId:effect.id,error,noDispatchVerified};
  const r=effect.request;
  if(!['invoke_sdk','measure_input'].includes(effect.kind)||r?.surface!=='firebase_web'||sdkVersion!=='13.3.0'||r.sdkVersion!==sdkVersion)return fail('unsupported',true);
  let invoked=false,bounded=null,localAdapter=false,refusedLocally=false,stage='input_validation';
  try{
   if(!measuring&&effect.inputVerified!==true)return fail('input_rejected',true);
   if(clock()>=r.deadlineMs||signal?.aborted)return fail('deadline',true);
   const apiAbsent=r.localApiUnavailable===true;
   const providerAbsent=()=> (typeof window==='undefined'?globalThis:window).LanguageModel===undefined;
   if(apiAbsent&&(r.mode!=='prefer_on_device'||!providerAbsent()))return fail('unsupported',true);
   const content=r.payload.content;
   if(await digest(encoder.encode(JSON.stringify(ordered(content))))!==r.payload.sha256)return fail('invalid_response',true);
   const schemaError=schemaIdentityError(r);if(schemaError)return fail(schemaError,true);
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
   let model,localOptions;
   const sdkModel=async()=>{
    if(model)return model;
    // Availability, measurement and generation share one locale-bound option
    // set, checked before AI initialization. Only a request no local session
    // can serve (cloud-only, or an absent provider rechecked below) may lack a
    // Core locale, e.g. a restored pre-A1 request.
    const createOptions=!localLanguages(r)&&(r.mode==='only_in_cloud'||apiAbsent)?{signal:bounded}:localCreateOptions(r,bounded);
    localOptions=createOptions;
    stage='create_ai';const ai=await createAi(r);
    if(apiAbsent&&!providerAbsent())throw Object.assign(new Error('LOCAL_MEASUREMENT_UNAVAILABLE'),{code:'ai/unsupported'});
    stage='create_model';
    return model=firebaseAi.getGenerativeModel(ai,{
     mode,inCloudParams:{model:r.modelProfile.cloudModel??(r.mode==='only_on_device'?'memoed-unused-local-only':null),generationConfig:config},
     onDeviceParams:{createOptions,promptOptions:{responseConstraint:content.schema,signal:bounded}}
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
    stage='local_input_measurement';await measurement('chrome_prompt_measure_context',r.modelProfile.localModel,()=>measureLocalInput(r,{signal:bounded}));
    measuringLocal=false;
   }
   if(r.mode!=='only_on_device')await measurement('firebase_cloud_count_tokens',r.modelProfile.cloudModel,
    async()=>{const sdk=await sdkModel();stage='count_tokens';return sdk.countTokens({contents:[{role:'user',parts}],generationConfig:config},{signal:bounded});});
   return {type:'input_measured',effectId:effect.id,measurements};
   }
   if(clock()>=r.deadlineMs||bounded.aborted)return fail('deadline',true);
   const sdk=await sdkModel();
   if(r.mode==='only_on_device'){
    // Zero cloud traffic under ONLY_ON_DEVICE (CloudAI=false) is the port's own
    // invariant, not only the injected localGuard's: without the ChromeAdapter
    // the SDK really built (GenerativeModel.chromeAdapter), callCloudOrDevice
    // sends the request to cloud. Refuse before generateContent.
    if(sdk.chromeAdapter?.mode!==firebaseAi.InferenceMode.ONLY_ON_DEVICE)return fail('unsupported',true);
    // TOCTOU: the pinned ChromeAdapter.isAvailable lets ONLY_ON_DEVICE through
    // for "downloadable"/"downloading" and then LanguageModel.create can start
    // a download. Re-ask availability with the same locale-bound options right
    // before generation; anything but "available" is a verified non-dispatch.
    // (PREFER needs no re-check: isAvailable itself requires "available" there.)
    const provider=(typeof window==='undefined'?globalThis:window).LanguageModel;
    if(typeof provider?.availability!=='function'||await provider.availability(localOptions)!=='available')return fail('unsupported',true);
    // Non-dispatch is provable only through that adapter; derive it again so
    // the proof never outlives a weakened guard above.
    localAdapter=sdk.chromeAdapter?.mode===firebaseAi.InferenceMode.ONLY_ON_DEVICE;
   }
   if(clock()>=r.deadlineMs||bounded.aborted)return fail('deadline',true);
   stage='before_generation';const startedAtMs=clock();await onDispatch(effect);invoked=true;
   stage='generate_content';
   const result=await sdk.generateContent(parts,{signal:bounded}).catch(error=>{refusedLocally=localAdapter&&refusedBeforeLocalPrompt(error);throw error;});
   stage='sdk_response';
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
  }catch(error){observeFailure(onFailure,stage,error);return fail(classify(error,bounded??signal),!invoked||refusedLocally);}
 };
}
/** Audit receipt (inference-contract.md, receipt): hashes and metadata only.
 * It never carries prompt, raw output, media bytes, tokens or credentials and is
 * never used to rebuild the Core event, which the requester forwards unchanged.
 * `ownerId` and `requestedMode` come from the requester's RunState
 * (`spec.ownerId`, `configuration.mode`); everything else from the effect/event. */
export const ROUTE_ORIGINS=Object.freeze({only_on_device:'core_local_only',only_in_cloud:'core_cloud_only',prefer_on_device:'sdk_hybrid',prefer_in_cloud:'sdk_hybrid'});
const receiptEvents={measure_input:['input_measured','input_measurement_failed'],invoke_sdk:['sdk_returned','sdk_failed']};
const pick=(value,keys)=>Object.fromEntries(keys.map(k=>[k,value?.[k]??null]));
const MEASUREMENT_FIELDS=['method','payloadSha256','mediaSha256','sdkVersion','modelId','modelConfigDigest','totalTokens','startedAtMs','finishedAtMs','completeEnvelope','responseSha256'];
const OBSERVATION_FIELDS=['sdkVersion','modelId','returnedModelId','startedAtMs','finishedAtMs','usage','traceId','rawSha256','outputTokenUpperBound'];
const receiptError=code=>Object.assign(new Error(code),{code});
export async function inferenceReceipt(effect,event,{ownerId,requestedMode}={}) {
 const r=effect?.request,kind=effect?.kind,selectedMode=r?.mode,routeOrigin=ROUTE_ORIGINS[selectedMode];
 if(!receiptEvents[kind]?.includes(event?.type)||event.effectId!==effect.id||r?.effectId!==effect.id||effect.mode!==selectedMode)throw receiptError('receipt_event_mismatch');
 // Core narrows PREFER to an ONLY route (LocalOnly/CloudOnly) but never
 // widens ONLY or swaps PREFER branches (policy.rs route selection).
 if(typeof ownerId!=='string'||!ownerId||!routeOrigin||!ROUTE_ORIGINS[requestedMode]
  ||(requestedMode!==selectedMode&&!(requestedMode.startsWith('prefer_')&&selectedMode.startsWith('only_'))))throw receiptError('receipt_binding_invalid');
 const sha=value=>digest(encoder.encode(JSON.stringify(ordered(value))));
 const identity={runId:r.runId,effectId:r.effectId,stepIndex:r.stepIndex,reservationId:r.reservationId,leaseGeneration:r.leaseGeneration,
  scopeDigest:r.scopeDigest,epoch:r.epoch,sourceVersions:r.sourceVersions,surface:r.surface,sdkVersion:r.sdkVersion,transportId:r.transportId,task:r.task,mode:selectedMode};
 const receipt={kind,...identity,modelProfileId:r.modelProfile.id,modelConfigDigest:r.modelProfile.configDigest,payloadSha256:r.payload.sha256,
  schemaId:r.schemaId??null,locale:r.locale??null,sourceRevision:r.sourceRevision??null,baseRevisions:r.baseRevisions??[],
  requestedMode,selectedMode,routeOrigin,mediaSha256:r.media?await sha(r.media):null,
  requestIdempotencyKey:await sha({ownerId,runId:r.runId,effectId:r.effectId,kind,stepIndex:r.stepIndex,leaseGeneration:r.leaseGeneration,reservationId:r.reservationId,payloadSha256:r.payload.sha256})};
 if(kind==='measure_input')return {...receipt,measurements:(event.measurements??[]).map(m=>pick(m,MEASUREMENT_FIELDS)),error:event.error??null};
 if(event.type==='sdk_failed'){
  // No observation: counts are known zero only when no dispatch is verified.
  const counted=event.noDispatchVerified===true?0:null;
  return {...receipt,provenance:'unknown',observedLocal:counted,observedCloud:counted,verifiedUnused:null,finishReason:null,error:event.error,
   observation:null,fallbackObserved:routeOrigin==='sdk_hybrid'&&counted===null?null:false};
 }
 const rawSha256=await digest(encoder.encode(event.rawOutput??''));
 if(event.observation?.rawSha256!=null&&event.observation.rawSha256!==rawSha256)throw receiptError('receipt_raw_hash_mismatch');
 const {provenance,observedLocal,observedCloud}=event;
 let fallbackObserved;
 if(routeOrigin==='core_local_only'){if(observedCloud>0||provenance==='in_cloud')throw receiptError('privacy_violation');fallbackObserved=false;}
 else if(routeOrigin==='core_cloud_only'){if(observedLocal>0||provenance==='on_device')throw receiptError('receipt_route_violation');fallbackObserved=false;}
 else fallbackObserved=provenance==='unknown'?null:provenance!==(selectedMode==='prefer_on_device'?'on_device':'in_cloud');
 return {...receipt,provenance,observedLocal,observedCloud,verifiedUnused:event.verifiedUnused,finishReason:event.finishReason,error:null,
  observation:{...pick(event.observation,OBSERVATION_FIELDS),rawSha256},fallbackObserved};
}
