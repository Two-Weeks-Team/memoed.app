// Native WebCrypto keys are structured-cloned into this origin's IndexedDB.
// No raw key export and no plaintext/key fallback exists.
export const utf8=new TextEncoder();
export const decode=new TextDecoder('utf-8',{fatal:true});
export const hex=bytes=>[...new Uint8Array(bytes)].map(b=>b.toString(16).padStart(2,'0')).join('');
export const digest=async bytes=>hex(await crypto.subtle.digest('SHA-256',bytes));
export function opaque(value) {
 if(typeof value!=='string'||!/^[A-Za-z0-9._:-]{1,256}$/.test(value))throw Error('INVALID_OPAQUE_ID');
 return value;
}
export function revision(value,zero=false) {
 if(!Number.isSafeInteger(value)||value<(zero?0:1))throw Error('INVALID_REVISION');return value;
}
export function canonical(value) {
 if(value===null||typeof value!=='object')return JSON.stringify(value);
 if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
 return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
}
export async function newKey() {
 return {key:await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']),nextNonce:0};
}
export function validKey(value) {
 if(!value?.key||value.key.extractable||value.key.algorithm?.name!=='AES-GCM'||value.key.algorithm.length!==256||!Number.isSafeInteger(value.nextNonce)||value.nextNonce<0)throw Error('KEY_MISSING_OR_INVALID');
 return value;
}
const aad=identity=>utf8.encode(canonical(identity));
export async function encrypt(key,nonce,identity,bytes,maxBytes=64*1024*1024) {
 if(bytes.byteLength>maxBytes)throw Error('PAYLOAD_TOO_LARGE');
 return {format:1,keyVersion:identity.keyVersion,nonce,ciphertext:await crypto.subtle.encrypt({name:'AES-GCM',iv:nonce,additionalData:aad(identity),tagLength:128},key,bytes)};
}
export async function decrypt(key,envelope,identity) {
 if(envelope?.format!==1||envelope.keyVersion!==identity.keyVersion||envelope.nonce?.byteLength!==12)throw Error('INVALID_ENVELOPE');
 try{return new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv:envelope.nonce,additionalData:aad(identity),tagLength:128},key,envelope.ciphertext));}
 catch{throw Error('PAYLOAD_AUTHENTICATION_FAILED');}
}
