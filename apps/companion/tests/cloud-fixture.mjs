/** Synthetic stand-in for the web question authority
 * (docs/execution/v5.5/web-question-authority-contract.md). It checks every
 * device proof, enrollment proof and receipt with real WebCrypto against the
 * contract's byte layout, and issues the grant, lease, permits and claims the
 * client expects. It is not the server: the real server is owned by another
 * lane and is NOT_RUN here. No network, provider or credential is used. */
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';

const sha=text=>createHash('sha256').update(text).digest('hex');
const b64=text=>Buffer.from(text,'base64url');
const PROOF=['ownerId','workspaceId','role','sessionId','generation','keyId','nonce','bodySha256','issuedAtMs','expiresAtMs','explicitRequest'];
const RECEIPT=['ownerId','workspaceId','requesterSessionId','generation','runId','scopeDigest','effectId','effectSha256','kind','inputSha256','outcome','observedAtMs','inferenceSource'];
const ENROLL=['ownerId','workspaceId','sessionId','firebaseAppId','publicKey','nonce','issuedAtMs','expiresAtMs'];
const bytes=(version,fields,values)=>new TextEncoder().encode(JSON.stringify([version,...fields.map(f=>values[f])]));
async function verifySigned(spki,version,fields,envelope){
 const {signature,...signed}=envelope;
 if(Object.keys(signed).length!==fields.length||!fields.every(f=>Object.hasOwn(signed,f)))return null;
 const key=await crypto.subtle.importKey('spki',b64(spki),{name:'ECDSA',namedCurve:'P-256'},false,['verify']);
 const raw=b64(signature);
 if(raw.length!==64)return null;
 return await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},key,raw,bytes(version,fields,signed))?signed:null;
}
const decodeEnvelope=text=>JSON.parse(b64(text).toString('utf8'));

export const OWNER='synthetic-owner',WORKSPACE='synthetic-workspace',SESSION='synthetic-web-session',APP_ID='1:945491060637:web:0123456789abcdef';
export const POLICIES={plan:{id:'web-text-plan-v1',digest:sha('plan-policy')},explain:{id:'web-text-explain-v1',digest:sha('explain-policy')}};

/** One authority: `send` is the HTTP boundary (path, body, credentials, proof). */
export function webAuthorityDouble({now=()=>Date.now(),deny=new Set(),onRequest=()=>{}}={}){
 const sessions=new Map(),nonces=new Map(),enrollNonces=new Map(),grants=new Map(),claims=new Map(),scopes=new Map();
 const log=[];let receipts=0;
 const reply=result=>JSON.stringify({result});
 const error=code=>JSON.stringify({error:code});
 async function send(path,body,credentials,proof){
  const command=JSON.parse(body);
  log.push({path,operation:command.operation,proof:proof!==null,credentials:{...credentials}});
  onRequest({path,command,proof});
  if(credentials.idToken!=='synthetic.id.token'||credentials.appCheck!=='synthetic.app.check')return error('authentication_required');
  if(deny.has(command.operation))return error('authority_denied');
  if(command.operation==='begin_web_enrollment'){
   const nonce=randomBytes(32).toString('base64url'),issuedAtMs=now();
   enrollNonces.set(command.sessionId+':'+nonce,{issuedAtMs,expiresAtMs:issuedAtMs+30_000,used:false});
   return reply({nonce,issuedAtMs,expiresAtMs:issuedAtMs+30_000});
  }
  if(command.operation==='register_web_device'){
   const s=command.selection;
   assert.deepEqual(Object.keys(s).sort(),['enrollmentProof','firebaseAppId','publicKey','sessionId','workspaceId']);
   const envelope=decodeEnvelope(s.enrollmentProof);
   const signed=await verifySigned(s.publicKey,'memoed-web-enrollment@1',ENROLL,envelope);
   const pending=enrollNonces.get(s.sessionId+':'+envelope.nonce);
   if(!signed||signed.ownerId!==OWNER||signed.publicKey!==s.publicKey||signed.firebaseAppId!==s.firebaseAppId||!pending||pending.used
    ||signed.issuedAtMs!==pending.issuedAtMs||now()>=pending.expiresAtMs||sessions.has(s.sessionId))return error('provisioning_denied');
   pending.used=true;
   const requesterId='device-'+randomUUID();
   sessions.set(s.sessionId,{publicKey:s.publicKey,requesterId,generation:1,firebaseAppId:s.firebaseAppId,workspaceId:s.workspaceId});
   return reply({workspaceId:s.workspaceId,sessionId:s.sessionId,firebaseAppId:s.firebaseAppId,requesterId,generation:1});
  }
  if(command.operation==='issue_device_challenge'){
   const session=sessions.get(command.sessionId);
   if(!session||command.role!=='web_requester')return error('invalid_proof_scope');
   const nonce=randomBytes(32).toString('base64url'),issuedAtMs=now();
   nonces.set(nonce,{used:false,issuedAtMs,expiresAtMs:issuedAtMs+30_000,sessionId:command.sessionId});
   return reply({nonce,keyId:sha(JSON.stringify(session.publicKey)),generation:session.generation,issuedAtMs,expiresAtMs:issuedAtMs+30_000});
  }
  // Every other operation needs a valid single-use proof bound to this exact body.
  if(proof===null)return error('authority_denied');
  const envelope=decodeEnvelope(proof);
  const session=sessions.get(envelope.sessionId);
  const signed=session&&await verifySigned(session.publicKey,'memoed-pair-proof@1',PROOF,envelope);
  const challenge=signed&&nonces.get(signed.nonce);
  if(!signed||signed.role!=='web_requester'||signed.ownerId!==OWNER||signed.bodySha256!==sha(body)||!challenge||challenge.used
   ||challenge.sessionId!==signed.sessionId||signed.keyId!==sha(JSON.stringify(session.publicKey))||now()>=signed.expiresAtMs)return error('authority_denied');
  challenge.used=true;
  log.at(-1).explicitRequest=signed.explicitRequest;
  const scope=id=>scopes.get(id);
  const view=(s,lease)=>({ownerId:OWNER,scopeDigest:s.scopeDigest,cloudAi:true,deleted:false,sync:false,share:false,leaseGeneration:lease,
   epoch:1,sourceRevision:1,serverSequence:1,observedAtMs:now(),sourceVersions:s.sourceVersions});
  switch(`${path} ${command.operation}`){
   case '/v0/web-question-verification question_scope_ready':
    assert.deepEqual(Object.keys(command).sort(),['deadlineMs','operation','policyIds','runId','scopeDigest','scopeId','sourceVersions','textInputSha256','workspaceId']);
    grants.set(command.runId,{...command});
    return reply({verified:true,runId:command.runId,scopeDigest:command.scopeDigest});
   case '/v0/authority register_scope':{
    const grant=grants.get(command.runId);
    if(!grant||grant.textInputSha256!==command.textInputSha256||grant.scopeDigest!==command.scopeDigest)return error('authority_denied');
    scopes.set(command.runId,{scopeDigest:command.scopeDigest,sourceVersions:command.sourceVersions,lease:0});
    return reply(view(scope(command.runId),0));
   }
   case '/v0/authority acquire_lease':{
    const s=scope(command.runId);s.lease=1;s.expiresAtMs=command.deadlineMs;
    return reply({runId:command.runId,deadlineMs:command.deadlineMs,generation:1,expiresAtMs:command.deadlineMs});
   }
   case '/v0/authority snapshot':return reply(view(scope(command.runId),scope(command.runId).lease));
   case '/v0/authority reserve':
    return reply({ownerId:OWNER,reservationId:command.coreReservationId,binding:command.binding,receiptId:'synthetic-permit-'+command.coreReservationId,
     expiresAtMs:Math.min(command.permitExpiresAtMs,scope(command.runId).expiresAtMs)});
   case '/v0/authority claim_measurement':
   case '/v0/authority claim_dispatch':{
    const effectId=command.binding?.effectId??command.effectId;
    if(command.textInputSha256!==grants.get(command.runId)?.textInputSha256)return error('binding_mismatch');
    claims.set(effectId,{effectSha256:command.effectSha256,kind:command.operation==='claim_measurement'?'measure_input':'invoke_sdk'});
    return reply({dispatch:true,status:'claimed',expiresAtMs:scope(command.runId).expiresAtMs});
   }
   case '/v0/web-question-verification question_verify_measurement':
   case '/v0/web-question-verification question_verify_invocation':{
    assert.deepEqual(Object.keys(command).sort(),['deviceReceipt','effectId','effectSha256','operation','receiptSha256','runId','scopeDigest','scopeId','workspaceId']);
    const claim=claims.get(command.effectId);
    const receipt=decodeEnvelope(command.deviceReceipt);
    const signedReceipt=await verifySigned(session.publicKey,'memoed-web-question-receipt@2',RECEIPT,receipt);
    const kind=command.operation==='question_verify_measurement'?'measure_input':'invoke_sdk';
    if(!claim||claim.kind!==kind||claim.effectSha256!==command.effectSha256||sha(command.deviceReceipt)!==command.receiptSha256||!signedReceipt
     ||signedReceipt.effectSha256!==command.effectSha256||signedReceipt.kind!==kind||signedReceipt.inputSha256!==grants.get(command.runId).textInputSha256
     ||signedReceipt.outcome!==(kind==='measure_input'?'input_measured':'sdk_returned')||signedReceipt.requesterSessionId!==envelope.sessionId
     ||(kind==='measure_input'?signedReceipt.inferenceSource!==null:!['on_device','in_cloud'].includes(signedReceipt.inferenceSource)))return error('question_observation_unverified');
    receipts++;
    return reply({verified:true,runId:command.runId,scopeDigest:command.scopeDigest,effectId:command.effectId,
     observation:{evidence:'device_signed_receipt',providerUsageObservedByServer:false}});
   }
   case '/v0/authority release':return reply({released:true});
   case '/v0/authority settle_question':return reply({complete:true});
   default:return error('route_not_found');
  }
 }
 return {send,log,sessions,claims,grants,get receipts(){return receipts;}};
}
export const credentials=async()=>({idToken:'synthetic.id.token',appCheck:'synthetic.app.check'});
