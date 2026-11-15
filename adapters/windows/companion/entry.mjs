/** Credentials enter only via one RAM stdin frame, never argv/files/logging. */
import {initializeApp,deleteApp,setLogLevel,SDK_VERSION} from 'firebase/app';
import {initializeAppCheck,CustomProvider} from 'firebase/app-check';
import * as firebaseAi from 'firebase/ai';
import {createFirebaseSdkPort} from '../../web/firebase-port.mjs';
import {readCompanionFrames,serveFirebaseCompanion} from '../../web/sdk-companion.mjs';
setLogLevel('silent');
let app,timer;
try{
 if(process.version!=='v26.13.1'||SDK_VERSION!=='13.3.0'||globalThis.LanguageModel!==undefined)throw new Error('UNSUPPORTED_HOST');
 const frames=readCompanionFrames(process.stdin);
 const first=await frames.next(),config=first.value;
 if(first.done||!config||config.type!=='initialize'||Object.keys(config).sort().join(',')!=='appCheckExpiresAtMs,appCheckToken,firebaseConfig,stopAtMs,type'
   ||typeof config.appCheckToken!=='string'||!config.appCheckToken||config.appCheckToken.length>32768
   ||!Number.isSafeInteger(config.stopAtMs)||!Number.isSafeInteger(config.appCheckExpiresAtMs)
   ||Date.now()>=Math.min(config.stopAtMs,config.appCheckExpiresAtMs)
   ||!config.firebaseConfig||Object.keys(config.firebaseConfig).sort().join(',')!=='apiKey,appId,projectId'
   ||Object.values(config.firebaseConfig).some(v=>typeof v!=='string'||!v||v.length>1024))throw new Error('INVALID_INITIALIZATION');
 app=initializeApp(config.firebaseConfig,'memoed-companion-'+crypto.randomUUID());
 initializeAppCheck(app,{isTokenAutoRefreshEnabled:false,provider:new CustomProvider({getToken:async()=>{
  if(Date.now()>=Math.min(config.stopAtMs,config.appCheckExpiresAtMs))throw new Error('TOKEN_EXPIRED');
  return {token:config.appCheckToken,expireTimeMillis:config.appCheckExpiresAtMs};
 }})});
 const execute=createFirebaseSdkPort({firebaseAi,createAi:()=>firebaseAi.getAI(app,{backend:new firebaseAi.GoogleAIBackend()}),sdkVersion:'13.3.0'});
 // This process is single-use and owned by its parent. StopAt is never extended.
 timer=setTimeout(()=>process.stdin.destroy(),Math.min(2147483647,config.stopAtMs-Date.now()));timer.unref();
 const input={async *[Symbol.asyncIterator](){for await(const frame of frames)yield Buffer.from(JSON.stringify(frame)+'\n');}};
 await serveFirebaseCompanion({input,output:process.stdout,execute:async(effect,context)=>{
  if(effect.request.deadlineMs>config.stopAtMs||Date.now()>=config.stopAtMs)return effect.kind==='measure_input'
   ?{type:'input_measurement_failed',effectId:effect.id,error:'deadline'}
   :{type:'sdk_failed',effectId:effect.id,error:'deadline',noDispatchVerified:true};
  return execute(effect,context);
 }});
}catch{
 // Do not serialize SDK errors: they can contain request or authentication data.
 process.exitCode=1;
}finally{
 clearTimeout(timer);
 if(app)try{await deleteApp(app);}catch{process.exitCode=1;}
}
