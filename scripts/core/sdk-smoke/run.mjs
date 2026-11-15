// Explicit opt-in SDK integration: one synthetic model dispatch, no Store/Auth writes.
import {initializeApp,deleteApp} from 'firebase/app';
import {initializeAppCheck,CustomProvider} from 'firebase/app-check';
import {getAI,getGenerativeModel,GoogleAIBackend,InferenceMode,Schema,ThinkingLevel} from 'firebase/ai';
import {readFile,writeFile,mkdir,stat} from 'node:fs/promises';
import {parseEnv} from 'node:util';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {parseCandidate,remaining,withCoreDeadline,boundedCleanup} from './contract.mjs';
const root=fileURLToPath(new URL('../../../',import.meta.url));
if(!process.argv.includes('--run')){console.error('Explicit --run and MEMOED_ENV_FILE are required; no model call made.');process.exit(2);}
assert.equal(process.version,'v26.13.1','Use exact Node 26.13.1');
const envPath=process.env.MEMOED_ENV_FILE;if(!envPath)throw new Error('MEMOED_ENV_FILE_REQUIRED');
assert.equal((await stat(envPath)).mode&0o777,0o600,'ENV_FILE_MODE');
const env=parseEnv(await readFile(envPath,'utf8'));
for(const key of ['FIREBASE_API_KEY','FIREBASE_APP_ID','FIREBASE_PROJECT_ID','FIREBASE_PROJECT_NUMBER','FIREBASE_APP_CHECK_DEBUG_TOKEN','HACKATHON_STOP_AT'])if(!env[key])throw new Error('MISSING_'+key);
assert.ok(env.FIREBASE_APP_ID.startsWith(`1:${env.FIREBASE_PROJECT_NUMBER}:web:`),'APP_PROJECT_MISMATCH');
const sdk=JSON.parse(await readFile(new URL('node_modules/firebase/package.json',import.meta.url),'utf8')).version;
const aiVersion=JSON.parse(await readFile(new URL('node_modules/@firebase/ai/package.json',import.meta.url),'utf8')).version;
assert.equal(sdk,'13.3.0');assert.equal(aiVersion,'3.1.0');
const secrets=Object.entries(env).filter(([key,value])=>value.length>=8&&/(_TOKEN|_PASSWORD|_KEY|_EMAIL|_ID|_NUMBER|_DOMAIN|_BUCKET|_BASE64)$/.test(key)).map(([,value])=>value).sort((a,b)=>b.length-a.length);
function safe(value){let text=JSON.stringify(value);for(const secret of secrets)text=text.replaceAll(secret,'[LOCAL_VALUE]');return JSON.parse(text.replace(/AIza[\w-]+/g,'[API_KEY]').replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b/g,'[EMAIL]'));}
const sha=value=>createHash('sha256').update(value).digest('hex');
const startedAt=new Date().toISOString();
const deadlineAt=Math.min(Date.now()+45000,Date.now()+5*60000,Date.parse(env.HACKATHON_STOP_AT));
remaining(env.HACKATHON_STOP_AT,deadlineAt);
const output=resolve(root,'target/sdk-smoke',startedAt.replaceAll(':','-'));
await mkdir(output,{recursive:true,mode:0o700});
let calls=0,app,rawBody;
const record={source:{coreCommit:execFileSync('git',['rev-parse','HEAD'],{cwd:root}).toString().trim(),helperSha256:sha(await readFile(fileURLToPath(import.meta.url))),cargoLockSha256:sha(await readFile(resolve(root,'Cargo.lock')))},case:'future_plan_candidate_to_rust_and_late_revision_guard',startedAt,sdk:'firebase@'+sdk,ai:'@firebase/ai@'+aiVersion,node:process.version,model:'gemini-3.5-flash-lite',thinkingLevel:'MINIMAL',maxOutputTokens:2048,mode:'ONLY_IN_CLOUD',backend:'Firebase AI Logic / GoogleAIBackend',authResourcesCreated:0,storeWrites:0,automaticRetries:0,network:[],hostDecisions:[]};
const originalFetch=globalThis.fetch;
globalThis.fetch=async(input,init)=>{
 const url=new URL(typeof input==='string'?input:input.url??String(input));
 const generation=url.pathname.endsWith(':generateContent');
 if(generation){if(calls>=1){record.blockedAdditionalDispatches=(record.blockedAdditionalDispatches??0)+1;throw new Error('MODEL_DISPATCH_LIMIT');}calls++;}
 const signal=AbortSignal.timeout(remaining(env.HACKATHON_STOP_AT,deadlineAt));
 const response=await originalFetch(input,{...init,signal:init?.signal?AbortSignal.any([init.signal,signal]):signal});
 record.network.push(safe({host:url.host,path:url.pathname,status:response.status,inference:generation}));
 if(generation)rawBody=await response.clone().text();
 return response;
};
function core(operation,fields){
 const json=JSON.stringify({schemaVersion:1,operation,...fields});
 const result=withCoreDeadline(timeout=>JSON.parse(execFileSync(resolve(root,'target/debug',process.platform==='win32'?'memoed-cli.exe':'memoed-cli'),{input:json,maxBuffer:4194304,timeout}).toString()),{stopAt:env.HACKATHON_STOP_AT,deadlineAt});
 record.hostDecisions.push({operation,response:result});return result;
}
try {
 let attestation;
 const tokenResponse=await fetch(`https://firebaseappcheck.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_NUMBER}/apps/${env.FIREBASE_APP_ID}:exchangeDebugToken?key=${env.FIREBASE_API_KEY}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({debugToken:env.FIREBASE_APP_CHECK_DEBUG_TOKEN})});
 if(!tokenResponse.ok)throw new Error('APPCHECK_EXCHANGE_FAILED');
 const token=await tokenResponse.json();
 assert.equal(typeof token.token,'string');assert.match(token.ttl,/^\d+(\.\d+)?s$/);
 secrets.push(token.token);secrets.sort((a,b)=>b.length-a.length);
 attestation={token:token.token,expireTimeMillis:Date.now()+Number.parseFloat(token.ttl)*1000};
 app=initializeApp({apiKey:env.FIREBASE_API_KEY,appId:env.FIREBASE_APP_ID,projectId:env.FIREBASE_PROJECT_ID,messagingSenderId:env.FIREBASE_PROJECT_NUMBER},'memoed-rust-sdk-smoke');
 initializeAppCheck(app,{provider:new CustomProvider({getToken:async()=>attestation}),isTokenAutoRefreshEnabled:false});
 const ai=getAI(app,{backend:new GoogleAIBackend()});
 const model=getGenerativeModel(ai,{
  mode:InferenceMode.ONLY_IN_CLOUD,
  inCloudParams:{
   model:record.model,
   generationConfig:{
    temperature:0,maxOutputTokens:2048,
    thinkingConfig:{thinkingLevel:ThinkingLevel.MINIMAL},
    responseMimeType:'application/json',
    responseSchema:Schema.object({properties:{
     placeId:Schema.enumString({enum:['sokcho']}),
     intent:Schema.enumString({enum:['future_plan']})
    }})
   }
  }
 });
 record.prompt='Extract a place candidate and intent from this synthetic note: Tomorrow I may go to Sokcho. This is only a future plan, not a visit. Use canonical placeId sokcho and intent future_plan.';
 const result=await model.generateContent(record.prompt,{signal:AbortSignal.timeout(remaining(env.HACKATHON_STOP_AT,deadlineAt))});
 record.providerResponse=result.response;record.providerText=result.response.text();
 const candidate=parseCandidate(result.response,record.providerText);
 record.parsedCandidate=candidate;
 const original=core('create',{original:{id:'sdk-synthetic-plan-1',kind:'note',capturedAt:startedAt}}).result;
 const event={type:'interpret',placeId:candidate.placeId,sdk:'firebase@'+sdk+'/ai@'+aiVersion,model:record.model,observedAt:new Date().toISOString()};
 const interpreted=core('apply',{record:original,originalId:original.original.id,expectedRevision:1,event});assert.equal(interpreted.ok,true);
 const unconfirmed=core('check_answer',{records:[interpreted.result],claim:{placeId:'sokcho',visited:true,sources:[{originalId:original.original.id,revision:2}]}});assert.equal(unconfirmed.error.code,'unconfirmed_visit');
 const corrected=core('apply',{record:interpreted.result,originalId:original.original.id,expectedRevision:2,event:{type:'correct_place',placeId:'gangmun',correctedAt:new Date().toISOString()}}).result;
 const late=core('apply',{record:corrected,originalId:original.original.id,expectedRevision:1,event});assert.equal(late.error.code,'stale_revision');
 const projection=core('project',{record:corrected,expectedRevision:3}).result;
 assert.equal(projection.resolvedPlaceId,'gangmun');assert.equal(projection.confirmedVisitPlaceId,null);
 assert.deepEqual(corrected.original,original.original);assert.equal(calls,1);
 remaining(env.HACKATHON_STOP_AT,deadlineAt);
 record.status='PASS';
} catch(error){record.status='FAIL';record.error=safe({name:error.name,code:error.code??error.message});}
finally {
 record.cleanupStartedAt=new Date().toISOString();
 try{if(app)await boundedCleanup(()=>deleteApp(app),5000);record.cleanup=app?'app_deleted_no_auth_or_store_resources':'app_not_created_no_resources';}catch(error){record.cleanup='FAIL';record.status='FAIL';record.cleanupError=safe({name:error.name,code:error.code??error.message});}
 record.cleanupFinishedAt=new Date().toISOString();
 globalThis.fetch=originalFetch;record.observedInferenceDispatches=calls;record.finishedAt=new Date().toISOString();
 if(rawBody!==undefined){const raw=safe({rawHttpBody:rawBody});const bytes=JSON.stringify(raw,null,2)+'\n';await writeFile(resolve(output,'raw-response.redacted.json'),bytes,{mode:0o600,flag:'wx'});record.rawResponseSha256=sha(bytes);}
 const publicRecord=safe(record);
 await writeFile(resolve(output,'result.redacted.json'),JSON.stringify(publicRecord,null,2)+'\n',{mode:0o600,flag:'wx'});
 console.log(JSON.stringify({status:record.status,case:record.case,sdk:record.sdk,model:record.model,observedInferenceDispatches:calls,cleanup:record.cleanup,output:output.replace(root,''),error:publicRecord.error??null}));
 process.exitCode=record.status==='PASS'?0:1;
}
