const EBML_HEADER=[0x1a,0x45,0xdf,0xa3];
const DOC_TYPE=0x4282;
const WEBM=[0x77,0x65,0x62,0x6d];
const FRAME_WAIT_MS=4000;
const SEEK_BIAS_MS=0.0005;
const TIME_ROUNDOFF_MS=0.000001;

function vint(bytes,offset,limit,size){
 const lead=bytes[offset];
 if(!lead)return null;
 let width=1,marker=0x80;
 while(!(lead&marker)){width++;marker>>=1;}
 const next=offset+width;
 if(next>limit||(!size&&width>4))return null;
 let value=size?lead&(marker-1):lead;
 for(let i=offset+1;i<next;i++)value=value*256+bytes[i];
 if(!Number.isSafeInteger(value)||(size&&value===2**(7*width)-1))return null;
 return {value,next};
}

function isWebm(bytes){
 if(!EBML_HEADER.every((byte,i)=>bytes[i]===byte))return false;
 const header=vint(bytes,4,bytes.length,true);
 if(!header||header.value>bytes.length-header.next)return false;
 const end=header.next+header.value;
 let found=false,offset=header.next;
 while(offset<end){
  const id=vint(bytes,offset,end,false);
  const size=id&&vint(bytes,id.next,end,true);
  if(!size||size.value>end-size.next)return false;
  if(id.value===DOC_TYPE){
   if(found||size.value!==WEBM.length||!WEBM.every((byte,i)=>bytes[size.next+i]===byte))return false;
   found=true;
  }
  offset=size.next+size.value;
 }
 return found;
}

function observeFrame(video,start,seek){
 const events=new AbortController();
 let callback,timer;
 return new Promise(resolve=>{
  let frame,seekComplete=!seek;
  const finish=()=>{if(seekComplete&&frame)resolve(frame);};
  const options={once:true,signal:events.signal};
  video.addEventListener('error',()=>resolve(null),options);
  if(seek)video.addEventListener('seeked',()=>{seekComplete=true;finish();},options);
  callback=video.requestVideoFrameCallback((_now,metadata)=>{frame=metadata;finish();});
  timer=setTimeout(()=>resolve(null),FRAME_WAIT_MS);
  start();
 }).finally(()=>{
  events.abort();clearTimeout(timer);
  if(callback!==undefined)video.cancelVideoFrameCallback(callback);
 });
}

/** Verify a selected time against an actual presented frame of the same WebM. */
export async function videoTarget(bytes,atMs){
 if(!isWebm(bytes)||typeof document==='undefined')return null;
 const video=document.createElement('video');
 if(typeof video.requestVideoFrameCallback!=='function'||typeof video.cancelVideoFrameCallback!=='function')return null;
 video.preload='auto';
 const url=URL.createObjectURL(new Blob([bytes],{type:'video/webm'}));
 try{
  const first=await observeFrame(video,()=>{video.src=url;},false);
  const durationMs=video.duration*1000;
  if(!first||!Number.isFinite(durationMs)||atMs>=durationMs||!video.videoWidth||!video.videoHeight)return null;
  // The initial frame is observed before any seek, so a fresh callback
  // paired with seeked reports which frame the requested position displays.
  // Half a microsecond prevents binary seconds rounding down to the prior
  // tick when Chromium converts the requested seek to whole microseconds.
  const seekMs=atMs===0?0:Math.min(atMs+SEEK_BIAS_MS,durationMs);
  const frame=atMs===0?first:await observeFrame(video,()=>{video.currentTime=seekMs/1000;},true);
  const positionMs=video.currentTime*1000;
  // The displayed frame still has to match the stored PTS to one nanosecond.
  if(!frame||!(Math.abs(frame.mediaTime*1000-atMs)<TIME_ROUNDOFF_MS)||
   !(positionMs>=atMs-TIME_ROUNDOFF_MS&&positionMs<=seekMs+TIME_ROUNDOFF_MS))return null;
  return {kind:'video',mimeType:'video/webm',atMs,durationMs};
 }catch{return null;}
 finally{video.removeAttribute('src');video.load();URL.revokeObjectURL(url);}
}
