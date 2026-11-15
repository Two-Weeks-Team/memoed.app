import init,* as wasm from './memoed_wasm.js';
import {createMemoedCore} from './memoed.mjs';
const result={sourceHead:'3c3be8758eb060a953e041fa28186a97b8404f06',startedAt:new Date().toISOString(),userAgent:navigator.userAgent,secureContext:isSecureContext,cloudCalls:0,checks:[]};
const same=(a,b)=>{if(a===b)return true;if(!a||!b||typeof a!=='object'||typeof b!=='object')return false;const x=Object.keys(a).sort(),y=Object.keys(b).sort();return JSON.stringify(x)===JSON.stringify(y)&&x.every(k=>same(a[k],b[k]));};
const check=(id,ok)=>{result.checks.push({id,pass:ok});if(!ok)throw new Error(id)};
try{await init();const core=createMemoedCore(wasm);const cases=await(await fetch('./vectors.json')).json();
for(const c of cases){const input=new TextEncoder().encode(JSON.stringify(c.input)),original=input.slice();const raw=wasm.process_bytes(input);const actual=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));check(c.id,same(actual,c.expected));check(c.id+':input-immutable',same([...input],[...original]));}
check('invalid-utf8',JSON.parse(new TextDecoder().decode(wasm.process_bytes(new Uint8Array([255])))).error.code==='invalid_utf8');
check('oversize-core',JSON.parse(new TextDecoder().decode(wasm.process_bytes(new Uint8Array(4*1024*1024+1)))).error.code==='input_too_large');
check('js-facade',core({schemaVersion:1,operation:'check_answer',records:[],claim:{placeId:'gangmun',visited:false,sources:[]}}).result.status==='insufficient_evidence');
let blocked=false;try{core({schemaVersion:1,operation:'audio_gate',wav:'x'.repeat(4*1024*1024)})}catch(e){blocked=e instanceof RangeError}check('js-facade-oversize',blocked);result.vectors=cases.length;result.status='PASS';
}catch(e){result.status='FAIL';result.error=String(e)}
result.finishedAt=new Date().toISOString();document.title=result.status+' · Memoed Rust Chrome WASM';document.querySelector('h1').textContent=result.status+' · '+result.vectors+' vectors / '+result.checks.length+' checks · Chrome WASM';document.querySelector('#result').textContent=JSON.stringify(result,null,2);await fetch('./result',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(result)});
