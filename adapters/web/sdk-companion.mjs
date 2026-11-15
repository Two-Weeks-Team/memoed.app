/** Bounded JSONL transport for an explicitly registered official Node Web SDK.
 * This module owns framing and I/O cancellation, never product workflow policy.
 * It has no credential storage, logging, retries, routing or prompt construction.
 */
import {once} from 'node:events';
const MAXIMUM=4*1024*1024;
export async function* readCompanionFrames(input,maximumFrameBytes=MAXIMUM) {
 let chunks=[],size=0;const decoder=new TextDecoder('utf-8',{fatal:true});
 for await(const raw of input){
  const chunk=Buffer.isBuffer(raw)?raw:Buffer.from(raw);let start=0;
  for(let i=0;i<=chunk.length;i++)if(i===chunk.length||chunk[i]===10){
   const piece=chunk.subarray(start,i);size+=piece.length;
   if(size>maximumFrameBytes)throw new Error('FRAME_TOO_LARGE');
   if(piece.length)chunks.push(piece);
   if(i<chunk.length){
    let value;try{value=JSON.parse(decoder.decode(Buffer.concat(chunks,size)));}catch{throw new Error('INVALID_FRAME');}
    chunks=[];size=0;yield value;
   }
   start=i+1;
  }
 }
 if(size)throw new Error('TRUNCATED_FRAME');
}
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
function supported(e){
 const r=e?.request;
 return ['invoke_sdk','measure_input'].includes(e?.kind)&&typeof e.id==='string'&&/^[A-Za-z0-9._:-]{1,149}$/.test(e.id)
  &&r?.surface==='firebase_web'&&r.sdkVersion==='13.3.0'&&r.transportId==='node-sdk-stdio-v1'
  &&(r.mode==='only_in_cloud'||(r.mode==='prefer_on_device'&&r.localApiUnavailable===true))
  &&(!r.media||(!(r.media.audioSegments?.length)&&!(r.media.frames?.length)));
}
export async function serveFirebaseCompanion({input,output,execute,maximumFrameBytes=MAXIMUM,closeGraceMs=5000}) {
 const seen=new Set();let active=null,closed=false,writing=Promise.resolve();
 const write=value=>{
  const next=writing.then(async()=>{const bytes=Buffer.from(JSON.stringify(value)+'\n');if(bytes.length>MAXIMUM)throw new Error('OUTPUT_TOO_LARGE');if(!output.write(bytes))await once(output,'drain');});
  writing=next.catch(()=>{});return next;
 };
 const error=code=>write({type:'protocol_error',code});
 await write({type:'ready',protocol:'memoed-sdk-stdio@1',surface:'firebase_web',sdkVersion:'13.3.0',localApi:false,transportId:'node-sdk-stdio-v1'});
 try{
  for await(const frame of readCompanionFrames(input,maximumFrameBytes)){
   if(exact(frame,['type','effectId'])&&frame.type==='cancel'){
    if(active?.id===frame.effectId)active.controller.abort();
   }else if(exact(frame,['type','effect'])&&frame.type==='execute'){
    const e=frame.effect;
    if(!supported(e)){await error('UNSUPPORTED_EFFECT');continue;}
    if(seen.has(e.id)){await error('EFFECT_ALREADY_SEEN');continue;}
    if(active){await error('SDK_BUSY');continue;}
    if(seen.size>=128){await error('SESSION_EFFECT_LIMIT');continue;}
    seen.add(e.id);const operation={id:e.id,controller:new AbortController()};active=operation;
    operation.done=Promise.resolve().then(()=>execute(e,{signal:operation.controller.signal})).then(async event=>{
     if(!event||event.effectId!==e.id)throw new Error('INVALID_SDK_EVENT');
     if(!closed)await write({type:'outcome',event});
    }).catch(async()=>{if(!closed)await error('SDK_PORT_FAILED');}).finally(()=>{if(active===operation)active=null;});
   }else await error('INVALID_FRAME');
  }
 }catch(e){await error(['FRAME_TOO_LARGE','TRUNCATED_FRAME','INVALID_FRAME'].includes(e.message)?e.message:'TRANSPORT_FAILED');}
 finally{
  if(active){
   const pending=active;pending.controller.abort();let timer;
   try{await Promise.race([pending.done,new Promise(resolve=>{timer=setTimeout(resolve,closeGraceMs);timer.unref?.();})]);}
   finally{clearTimeout(timer);}
   if(active===pending)await error('SDK_DID_NOT_STOP');
  }
  closed=true;await writing;
 }
}
