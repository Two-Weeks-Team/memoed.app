/** Pure host validation. Provider output has no user-event or visit authority. */
export function parseCandidate(response,text) {
 if(response?.candidates?.length!==1||response.candidates[0].finishReason!=='STOP') throw new Error('INCOMPLETE_PROVIDER_RESPONSE');
 if(typeof text!=='string'||Buffer.byteLength(text)>4096) throw new Error('INVALID_CANDIDATE');
 const value=JSON.parse(text);
 if(!value||Array.isArray(value)||Object.keys(value).sort().join(',')!=='intent,placeId'||value.placeId!=='sokcho'||value.intent!=='future_plan') throw new Error('INVALID_CANDIDATE');
 return value;
}
export function remaining(stopAt,deadlineAt,now=Date.now()) {
 const stop=Date.parse(stopAt),deadline=Math.min(stop,deadlineAt),left=deadline-now;
 if(!Number.isFinite(left)||left<=0) throw new Error('DEADLINE_CLOSED');
 return Math.min(left,45000);
}

export function withCoreDeadline(run,{stopAt,deadlineAt,now=Date.now}) {
 const timeout=Math.min(5000,remaining(stopAt,deadlineAt,now()));
 const result=run(timeout);
 remaining(stopAt,deadlineAt,now());
 return result;
}
export async function boundedCleanup(close,timeoutMs=5000) {
 let timer;
 try {
  return await Promise.race([
   Promise.resolve().then(close),
   new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('CLEANUP_TIMEOUT')),timeoutMs);})
  ]);
 } finally {clearTimeout(timer);}
}
