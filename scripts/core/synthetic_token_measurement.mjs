/** Synthetic tokenizer stand-in for lifecycle/transport tests; never live SDK evidence. */
export function syntheticTokenMeasurement(effect,now,tokens=1){
 const r=effect.request,measurements=[];
 for(const cloud of [false,true]){
  if((cloud&&r.mode==='only_on_device')||(!cloud&&r.mode==='only_in_cloud'))continue;
  measurements.push({method:cloud?'firebase_cloud_count_tokens':r.surface==='firebase_android'?'firebase_android_on_device_count_tokens':'chrome_prompt_measure_context',
   payloadSha256:r.payload.sha256,mediaSha256:null,sdkVersion:r.sdkVersion,modelId:r.modelProfile[cloud?'cloudModel':'localModel'],modelConfigDigest:r.modelProfile.configDigest,
   totalTokens:tokens,startedAtMs:now,finishedAtMs:now,completeEnvelope:true,responseSha256:'a'.repeat(64)});
 }
 return {type:'input_measured',effectId:effect.id,measurements};
}
