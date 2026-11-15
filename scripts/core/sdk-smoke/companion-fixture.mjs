/** Synthetic transport-only child for C# consumer conformance; SDK calls = 0. */
import {readCompanionFrames,serveFirebaseCompanion} from '../../../adapters/web/sdk-companion.mjs';
import {once} from 'node:events';
const frames=readCompanionFrames(process.stdin);const init=await frames.next();
if(init.done||init.value.type!=='initialize')process.exitCode=1;
else await serveFirebaseCompanion({input:{async *[Symbol.asyncIterator](){for await(const frame of frames)yield Buffer.from(JSON.stringify(frame)+'\n');}},output:process.stdout,
 execute:async(e,{signal})=>{
  if(e.inputRef==='held-request'){await once(signal,'abort');return {type:'sdk_failed',effectId:e.id,error:'deadline',noDispatchVerified:false};}
  return {type:'sdk_failed',effectId:e.id,error:'unsupported',noDispatchVerified:true};
 }});
