/** Chrome cloud route client against the synthetic web authority double
 * (cloud-fixture.mjs), actual Rust Core through the CLI and a stubbed
 * firebase/ai model. Synthetic only: no provider, model, server or network.
 * Not live inference, server or real-host evidence. */
import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {holdOpen,process_bytes,sdkStub} from './companion-fixture.mjs';
import {APP_ID,OWNER,POLICIES,SESSION,WORKSPACE,credentials,webAuthorityDouble} from './cloud-fixture.mjs';
import {createDeviceKeyPair,createWebAuthority,deviceKey,enrollWebDevice,httpsSend,keyIdOf,signDeviceReceipt} from '../src/cloud/web-authority.ts';
import {CLOUD_MODEL,runCloudGoal} from '../src/cloud/cloud-goal-run.ts';

const makeGoal=(question='parking')=>({id:crypto.randomUUID(),deadline:Date.now()+45_000,question,excerpt:'Check the parking sign before dawn.',locale:'en'});

async function setup({deny,consent={value:true},gate,text,now}={}){
 const server=webAuthorityDouble({deny,now});
 const pair=await createDeviceKeyPair();
 const key=await deviceKey(pair);
 const enrolled=await enrollWebDevice({ownerId:OWNER,workspaceId:WORKSPACE,sessionId:SESSION,firebaseAppId:APP_ID,key,credentials:await credentials(),send:server.send});
 const registration={ownerId:OWNER,workspaceId:WORKSPACE,sessionId:SESSION,requesterId:enrolled.requesterId,generation:1,firebaseAppId:APP_ID,
  authorityOrigin:'https://api.memoed.test',publicKey:key.publicKey,policies:POLICIES};
 const authority=createWebAuthority({ownerId:OWNER,workspaceId:WORKSPACE,sessionId:SESSION,key,credentials,
  requireCurrent:()=>{if(!consent.value)throw Object.assign(new Error('consent_withdrawn'),{code:'consent_withdrawn'});},send:server.send});
 return {server,pair,key,registration,authority,consent,
  host:(goal,stub)=>({process_bytes,firebaseAi:stub.firebaseAi,createAi:stub.createAi,sdkVersion:'13.3.0',authority,registration,
   signReceipt:values=>signDeviceReceipt(key,values),consented:()=>consent.value})};
}
const planStub=(goal,options={})=>sdkStub({text:JSON.stringify({type:'plan',steps:[{tool:'get_evidence',sources:[{originalId:'reading:'+goal.id,revision:1}]}]}),source:'IN_CLOUD',...options});
const trace=()=>({runId:null,permits:0,claims:0,dispatches:0,sentAtMs:null,verified:0,settled:null,provenance:null,model:null,error:null});

test('a measurement error exposes sanitized SDK identifiers without changing the cloud failure or dispatch',async()=>{
 const s=await setup(),goal=makeGoal(),stub=planStub(goal),t=trace();
 stub.firebaseAi.getGenerativeModel=()=>({countTokens:async()=>{throw new stub.firebaseAi.AIError(stub.firebaseAi.AIErrorCode.ERROR,'Error fetching from https://synthetic.invalid/SECRET: AppCheck: HTTP status: 403. (appCheck/fetch-status-error). SECRET prompt token');}});
 assert.deepEqual(await runCloudGoal(goal,new AbortController().signal,s.host(goal,stub),t),{status:'deferred',reason:'no_cloud_answer'});
 assert.deepEqual(t.sdkFailure,{stage:'count_tokens',name:'FirebaseError',code:'error',causeCode:'appCheck/fetch-status-error',httpStatus:403});
 assert.equal(t.claims,1);assert.equal(t.permits,0);assert.equal(t.dispatches,0);assert.equal(t.verified,0);assert.equal(t.sentAtMs,null);
 assert.equal(s.server.log.some(r=>['reserve','claim_dispatch','question_verify_measurement'].includes(r.operation)),false);
 assert.equal(JSON.stringify(t).includes('SECRET'),false);
});

test('enrollment signs the server nonce with a non-extractable key; a replayed nonce is refused',async()=>{
 const {server,pair,key}=await setup();
 assert.equal(pair.privateKey.extractable,false);
 await assert.rejects(crypto.subtle.exportKey('pkcs8',pair.privateKey));
 assert.equal(server.sessions.get(SESSION).publicKey,key.publicKey);
 assert.deepEqual(server.log.map(r=>[r.operation,r.proof]),[['begin_web_enrollment',false],['register_web_device',false]]);
 await assert.rejects(enrollWebDevice({ownerId:OWNER,workspaceId:WORKSPACE,sessionId:SESSION,firebaseAppId:APP_ID,key,credentials:await credentials(),send:server.send}),/provisioning_denied/);
 await assert.rejects(enrollWebDevice({ownerId:OWNER,workspaceId:WORKSPACE,sessionId:SESSION,firebaseAppId:'1:1:android:ab',key,credentials:await credentials(),send:server.send}),/INVALID_WEB_ENROLLMENT/);
});

test('cloud Goal: grant, scope, lease, permit and claims precede the one cloud generation; outcomes are device-signed and verified',async()=>{
 const s=await setup(),goal=makeGoal(),stub=planStub(goal),t=trace();
 const result=await runCloudGoal(goal,new AbortController().signal,s.host(goal,stub),t);
 assert.deepEqual(result,{status:'answered',lines:['Reference with no confirmed visit: Check the parking sign before dawn.']});
 assert.equal(stub.calls.generateContent,1);assert.equal(stub.calls.countTokens,1);
 assert.equal(t.dispatches,1);assert.equal(t.provenance,'in_cloud');assert.equal(t.model,CLOUD_MODEL);
 assert.equal(t.answerStatus,'grounded_evidence');assert.equal(t.answerReason,null);
 // The authority keys this run by the Goal id; the trace carries it so evidence can be linked to the server export.
 assert.equal(t.runId,goal.id);
 assert.ok(t.permits>=1);assert.equal(t.claims,2);assert.equal(t.verified,2);assert.equal(s.server.receipts,2);assert.equal(t.settled,true);
 const ops=s.server.log.filter(r=>r.operation!=='issue_device_challenge').map(r=>r.operation);
 assert.deepEqual(ops.slice(2,6),['question_scope_ready','register_scope','acquire_lease','snapshot']);
 assert.ok(ops.indexOf('claim_measurement')<ops.indexOf('question_verify_measurement'));
 assert.ok(ops.indexOf('reserve')<ops.indexOf('claim_dispatch'));
 assert.ok(ops.indexOf('claim_dispatch')<ops.indexOf('question_verify_invocation'));
 assert.equal(ops.at(-1),'settle_question');
 // Only the three opening operations are explicit requests, every proofed request was single-use and bound to its body.
 for(const r of s.server.log.filter(r=>r.proof))assert.equal(r.explicitRequest,['register_scope','acquire_lease','question_scope_ready'].includes(r.operation),r.operation);
 assert.deepEqual(await runCloudGoal(goal,new AbortController().signal,s.host(goal,stub)),{status:'deferred',reason:'goal_already_used'});
 assert.equal(stub.calls.generateContent,1);
});

test('no consent: nothing is sent to the authority or the SDK',async()=>{
 const s=await setup({consent:{value:false}}),goal=makeGoal(),stub=planStub(goal);
 const before=s.server.log.length;
 assert.deepEqual(await runCloudGoal(goal,new AbortController().signal,s.host(goal,stub)),{status:'deferred',reason:'consent_required'});
 assert.equal(s.server.log.length,before);assert.equal(stub.total,0);
});

test('consent withdrawn after the dispatch claim and before generation: no generateContent, the run reports the withdrawal',async()=>{
 let s;
 const goal=makeGoal(),stub=planStub(goal),t=trace();
 s=await setup();
 const host=s.host(goal,stub);
 const submit=s.authority.submit;
 host.authority={...s.authority,async submit(command){const r=await submit(command);if(command.operation==='claim_dispatch')s.consent.value=false;return r;}};
 const result=await runCloudGoal(goal,new AbortController().signal,host,t);
 assert.deepEqual(result,{status:'cancelled',reason:'consent_withdrawn'});
 assert.equal(stub.calls.generateContent,0);assert.equal(t.dispatches,0);assert.equal(t.sentAtMs,null);
 assert.equal(s.server.log.some(r=>r.operation==='question_verify_invocation'),false);
});

test('judge extension removed after the dispatch claim stops generation', async () => {
 const s = await setup(), goal = makeGoal(), stub = planStub(goal), t = trace();
 const host = s.host(goal, stub);
 let installed = true;
 host.installed = async () => installed;
 host.authority = {...s.authority, async submit(command) {
  const response = await s.authority.submit(command);
  if (command.operation === 'claim_dispatch') installed = false;
  return response;
 }};
 assert.deepEqual(await runCloudGoal(goal, new AbortController().signal, host, t),
  { status: 'deferred', reason: 'extension_required' });
 assert.equal(stub.calls.countTokens, 1);
 assert.equal(stub.calls.generateContent, 0);
 assert.equal(t.dispatches, 0);
});

test('a denied dispatch claim leaves the SDK untouched and returns a deferred answer',async()=>{
 const s=await setup({deny:new Set(['claim_dispatch'])}),goal=makeGoal(),stub=planStub(goal),t=trace();
 assert.deepEqual(await runCloudGoal(goal,new AbortController().signal,s.host(goal,stub),t),{status:'deferred',reason:'authority_denied'});
 assert.equal(stub.calls.generateContent,0);assert.equal(t.error,'authority_denied');
});

test('a denied grant stops before any scope, lease or SDK call',async()=>{
 const s=await setup({deny:new Set(['question_scope_ready'])}),goal=makeGoal(),stub=planStub(goal);
 assert.deepEqual(await runCloudGoal(goal,new AbortController().signal,s.host(goal,stub)),{status:'deferred',reason:'authority_denied'});
 assert.equal(s.server.log.some(r=>r.operation==='register_scope'),false);assert.equal(stub.total,0);
});

test('Stop during the cloud call aborts the SDK signal and returns no answer',{timeout:15_000},async()=>{
 const gate=holdOpen(),s=await setup(),goal=makeGoal(),stub=planStub(goal,{gate:gate.gate}),controller=new AbortController(),t=trace();
 try{
  const running=runCloudGoal(goal,controller.signal,s.host(goal,stub),t);
  // countTokens is the first gated call; let it through, then hold generateContent.
  await stub.started;
  gate.release();
  for(let i=0;i<400&&stub.calls.generateContent===0;i++)await new Promise(r=>setTimeout(r,5));
  controller.abort();
  assert.deepEqual(await running,{status:'cancelled',reason:'cancelled'});
  assert.equal(stub.calls.generateContent,1);assert.equal(stub.calls.signals.at(-1).aborted,true);
  assert.equal(t.dispatches,1);assert.ok(t.sentAtMs!==null);
 }finally{gate.release();}
});

test('a prompt whose query is not the granted question is refused before any claim',async()=>{
 const s=await setup(),goal=makeGoal(),stub=planStub(goal),t=trace();
 const host=s.host(goal,stub);
 const realCore=host.process_bytes;
 // Rewrites Core's prompt query in prepared effects: the client must catch the mismatch.
 host.process_bytes=input=>{
  const out=realCore(input);const text=new TextDecoder().decode(out);
  return new TextEncoder().encode(text.replaceAll('\\"query\\":\\"parking\\"','\\"query\\":\\"parkinG\\"'));
 };
 const result=await runCloudGoal(goal,new AbortController().signal,host,t);
 assert.deepEqual(result,{status:'deferred',reason:'authority_denied'});
 assert.equal(t.error,'FOREIGN_QUESTION_INPUT');
 assert.equal(stub.total,0);
 assert.equal(s.server.claims.size,0);
});

test('HTTPS sender: CORS without cookies or redirects, exact headers, proof required except owner-only operations',async()=>{
 const seen=[];
 const send=httpsSend('https://api.memoed.test',async(url,init)=>{seen.push({url,init});return new Response('{"result":{}}',{status:200});});
 await send('/v0/web-question-verification','{"operation":"question_scope_ready","workspaceId":"w"}',await credentials(),'proof-text');
 const {url,init}=seen[0];
 assert.equal(url,'https://api.memoed.test/v0/web-question-verification');
 assert.equal(init.mode,'cors');assert.equal(init.credentials,'omit');assert.equal(init.redirect,'error');assert.equal(init.referrerPolicy,'no-referrer');
 assert.deepEqual(Object.keys(init.headers).sort(),['authorization','content-type','x-firebase-appcheck','x-memoed-requester-proof']);
 await assert.rejects(send('/v0/authority','{"operation":"snapshot"}',await credentials(),null),/PROOF_REQUIRED/);
 await send('/v0/authority','{"operation":"issue_device_challenge"}',await credentials(),null);
 assert.equal('x-memoed-requester-proof' in seen[1].init.headers,false);
 assert.throws(()=>httpsSend('http://api.memoed.test'),/INVALID_AUTHORITY_ORIGIN/);
 await assert.rejects(send('/v0/sync','{}',await credentials(),'p'),/INVALID_AUTHORITY_PATH/);
});

const authorityOrigin = 'https://api.memoed.test';
const challengeBody = '{"operation":"issue_device_challenge"}';
function delayedAuthorityResponse(milliseconds) {
 return async (_url, {signal}) => {
  try { await delay(milliseconds, undefined, {signal}); }
  catch (error) { throw signal.aborted ? signal.reason : error; }
  return new Response('{"result":{}}');
 };
}
async function sendChallenge(send) {
 return send('/v0/authority', challengeBody, await credentials(), null);
}

test('HTTPS sender lets a Goal request finish past four seconds and retains the default outside a Goal', {timeout: 10_000}, async () => {
 const fetcher = delayedAuthorityResponse(4_250);
 const signal = new AbortController().signal;
 const withinGoal = httpsSend(authorityOrigin, fetcher, {deadline: Date.now() + 8_000, signal});
 await Promise.all([
  assert.rejects(sendChallenge(httpsSend(authorityOrigin, fetcher)), {name: 'TimeoutError'}),
  sendChallenge(withinGoal).then(response => assert.equal(response, '{"result":{}}')),
 ]);
});

test('HTTPS sender receives a committed response across the deadline but starts no later request', async () => {
 let requests = 0;
 const delayed = delayedAuthorityResponse(150);
 const send = httpsSend(authorityOrigin, (url, init) => {
  requests++;
  return delayed(url, init);
 }, {deadline: Date.now() + 60, signal: new AbortController().signal});
 assert.equal(await sendChallenge(send), '{"result":{}}');
 await assert.rejects(sendChallenge(send), {name: 'TimeoutError'});
 assert.equal(requests, 1);
});

test('HTTPS sender retains an in-flight acknowledgement after cancellation but starts no later request', async () => {
 const controller = new AbortController();
 const delayed = delayedAuthorityResponse(150);
 let entered;
 const started = new Promise(resolve => { entered = resolve; });
 const send = httpsSend(authorityOrigin, (url, init) => {
  entered();
  return delayed(url, init);
 }, {deadline: Date.now() + 8_000, signal: controller.signal});
 const request = sendChallenge(send);
 await started;
 controller.abort(new DOMException('Question stopped', 'AbortError'));
 assert.equal(await request, '{"result":{}}');
 await assert.rejects(sendChallenge(send), {name: 'AbortError', message: 'Question stopped'});
});

test('enrollment retains the committed registration response when Stop arrives before its acknowledgement', async () => {
 const server = webAuthorityDouble();
 const key = await deviceKey(await createDeviceKeyPair());
 const controller = new AbortController();
 const send = httpsSend(authorityOrigin, async (_url, init) => {
  const response = await server.send('/v0/authority', init.body, await credentials(), null);
  if (JSON.parse(init.body).operation === 'register_web_device') {
   controller.abort();
   await delay(25, undefined, {signal:init.signal});
  }
  return new Response(response);
 }, {deadline:Date.now()+8_000, signal:controller.signal});
 const enrolled = await enrollWebDevice({ownerId:OWNER,workspaceId:WORKSPACE,sessionId:SESSION,firebaseAppId:APP_ID,key,credentials:await credentials(),send});
 assert.equal(enrolled.requesterId, server.sessions.get(SESSION).requesterId);
 assert.equal(enrolled.sessionId, SESSION);
 await assert.rejects(sendChallenge(send), {name:'AbortError'});
 assert.equal(server.log.length, 2);
});

test('Stop still bounds an unresponsive authority request to a four-second receipt window', {timeout:6_000}, async () => {
 const controller = new AbortController();
 let entered;
 const started = new Promise(resolve => { entered = resolve; });
 const delayed = delayedAuthorityResponse(4_500);
 const send = httpsSend(authorityOrigin, (url, init) => { entered(); return delayed(url, init); },
  {deadline:Date.now()+90_000,signal:controller.signal});
 const request = sendChallenge(send);
 await started;
 controller.abort();
 await assert.rejects(request,{name:'TimeoutError'});
});

for (const expired of [false,true]) test(`${expired?'Deadline':'Stop'} during a committed reserve preserves its receipt and sends cleanup without SDK dispatch`, {timeout:15_000}, async () => {
 let now = Date.now();
 const s = await setup({now:()=>now}), goal = makeGoal(), controller = new AbortController(), stub = planStub(goal);
 const fetcher = async (url, init) => {
  const response = await s.server.send(new URL(url).pathname, init.body, await credentials(), init.headers['x-memoed-requester-proof'] ?? null);
  if (JSON.parse(init.body).operation === 'reserve') {
   if (expired) now = goal.deadline+1;
   controller.abort();
   await delay(25, undefined, {signal:init.signal});
  }
  return new Response(response);
 };
 const authority = createWebAuthority({ownerId:OWNER,workspaceId:WORKSPACE,sessionId:SESSION,key:s.key,credentials,clock:()=>now,
  requireCurrent:()=>{if(!s.consent.value)throw new Error('consent_withdrawn');},
  send:httpsSend(authorityOrigin,fetcher,{deadline:goal.deadline,signal:controller.signal}),cleanupSend:httpsSend(authorityOrigin,fetcher)});
 const result = await runCloudGoal(goal,controller.signal,{...s.host(goal,stub),authority,clock:()=>now});
 assert.deepEqual(result,{status:'cancelled',reason:'cancelled'});
 assert.equal(stub.calls.generateContent,0);
 const release = s.server.log.filter(row=>row.operation === 'release');
 assert.equal(release.length,1);
 assert.equal(release[0].proof,true);
});

test('HTTPS sender can wait within the Goal without allowing an expired challenge to be used', async () => {
 const key = await deviceKey(await createDeviceKeyPair());
 const keyId = await keyIdOf(key.publicKey);
 const wall = 1200;
 let elapsed = 0;
 const operations = [];
 const goal = {deadline: Date.now() + 90_000, signal: new AbortController().signal};
 const send = httpsSend(authorityOrigin, async (_url, init) => {
  operations.push(JSON.parse(init.body).operation);
  elapsed = 30_001;
  return Response.json({result:{issuedAtMs:wall,expiresAtMs:wall+30_000,generation:1,nonce:'n'.repeat(43),keyId}});
 }, goal);
 const authority = createWebAuthority({ownerId:OWNER,workspaceId:WORKSPACE,sessionId:SESSION,key,credentials,
  requireCurrent:()=>{},send,clock:()=>wall,monotonic:()=>elapsed});
 await assert.rejects(authority.submit({operation:'snapshot',workspaceId:WORKSPACE}), /expired/);
 assert.deepEqual(operations, ['issue_device_challenge']);
});

test('the cloud page listens only on the cloud channel; the local page ignores cloud offers',async()=>{
 const {listenForChromeGoal,CLOUD_GOAL_CHANNEL,GOAL_CHANNEL}=await import('../src/chrome-goal-channel.ts');
 const origin='chrome-extension://'+'a'.repeat(32);
 for(const [channel,other] of [[CLOUD_GOAL_CHANNEL,GOAL_CHANNEL],[GOAL_CHANNEL,CLOUD_GOAL_CHANNEL]]){
  const posted=[],ready=[];
  const opener={postMessage(data){posted.push(data);}};
  const host=new EventTarget();Object.assign(host,{opener,top:host,self:host,isSecureContext:true,location:{protocol:'https:'}});
  const listener=listenForChromeGoal({host,extensionOrigin:origin,channel,onReady:goal=>ready.push(goal),run:async()=>({status:'deferred',reason:'x'})});
  assert.equal(posted[0].channel,channel);
  const offer={type:'offer',challenge:posted[0].challenge,nonce:crypto.randomUUID(),id:crypto.randomUUID(),deadline:Date.now()+30_000,question:'q',excerpt:'e',locale:'en'};
  const post=data=>host.dispatchEvent(Object.assign(new Event('message'),{origin,source:opener,data,ports:[]}));
  post({...offer,channel:other});assert.equal(ready.length,0);
  post({...offer,channel});assert.equal(ready.length,1);
  listener.cancel('consent_withdrawn');
  assert.deepEqual(posted.at(-1).result,{status:'cancelled',reason:'consent_withdrawn'});
 }
});
