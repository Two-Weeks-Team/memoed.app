import {createMemoedCore} from '../memoed.mjs';
import {utf8} from './key-store.mjs';

function validatePlan(spec,ownerId){
 const plan=structuredClone(spec);
 if(plan?.ownerId!==ownerId||!Array.isArray(plan.sourceIds)||plan.sourceIds.length>128||
    [...plan.sourceIds].some(id=>typeof id!=='string'||!id.length||id.length>128||/[^A-Za-z0-9._:-]/.test(id))||
    new Set(plan.sourceIds).size!==plan.sourceIds.length||
    utf8.encode(JSON.stringify(plan)).byteLength>65_536)throw Error('INVALID_SEARCH_SCOPE');
 if(typeof plan.query!=='string'||utf8.encode(plan.query).byteLength>1024)throw Error('INVALID_SEARCH_QUERY');
 if(!Number.isInteger(plan.limit)||plan.limit<1||plan.limit>8)throw Error('INVALID_SEARCH_LIMIT');
 return {...plan,candidateMode:'index'};
}

function coreRequest(core,operation,fields){
 // Apply the same UTF-8 bound to the host callback and the concrete WASM bridge.
 const request={schemaVersion:1,operation,...fields};
 if(utf8.encode(JSON.stringify(request)).byteLength>4*1024*1024)throw RangeError('input_too_large');
 return core(request);
}

function terms(core,text){
 const response=coreRequest(core,'source_search_terms',{text});
 if(response?.ok!==true||!Array.isArray(response.result))throw Error('SEARCH_TERMS_FAILED');
 if(response.result.some(group=>!Array.isArray(group)||group.length<1||group.length>2||
    group.some(key=>typeof key!=='string'||key.length!==65||!/^m[0-9a-f]{64}$/.test(key))))throw Error('INVALID_SEARCH_TERMS');
 return response.result;
}

function indexHits(core,groups,indexed){
 if(!groups.length||!indexed.length)return [];
 const postings=new Map(groups.flat().map(key=>[key,new Set()]));
 for(const [index,{source}] of indexed.entries()){
  const body=(source.correction??source.content)?.body;
  if(body===undefined)continue;
  for(const key of terms(core,body).flat())postings.get(key)?.add(index);
 }
 // A word's forms are alternatives. Every group must match the same document.
 let matched;
 for(const group of groups){
  const alternatives=new Set(group.flatMap(key=>[...postings.get(key)]));
  matched=matched?new Set([...matched].filter(index=>alternatives.has(index))):alternatives;
  if(!matched.size)return [];
 }
 return [...matched].map(index=>{
  const {source,version}=indexed[index];
  return {sourceId:source.id,version};
 });
}

function searchBatches(core,plan,sources,hits){
 const search=(spec,rows,indexHits)=>coreRequest(core,'source_search',{spec,sources:rows,indexHits});
 const batchSize=8;
 if(sources.length<=batchSize)return search(plan,sources,hits);
 const bySource=new Map(hits.map(hit=>[hit.sourceId,hit]));
 const batches=[];
 for(let start=0;start<sources.length;start+=batchSize){
  const rows=sources.slice(start,start+batchSize);
  const selected=rows.map(row=>bySource.get(row.id)).filter(Boolean);
  // Every batch returns all its local lineage representatives.
  const response=search({...plan,limit:batchSize},rows,selected);
  if(response?.ok!==true)return response;
  batches.push(response.result);
 }
 return coreRequest(core,'source_search_merge',{limit:plan.limit,batches});
}

export class ProjectionIndex {
 #withSnapshot;
 constructor(store,withSnapshot){this.store=store;this.#withSnapshot=withSnapshot;}
 current(){return this.store.projections();}
 search(spec,processCore){
  const plan=validatePlan(spec,this.store.ownerId);
  return this.#withSnapshot(plan.sourceIds,(sources,indexed)=>{
   const groups=terms(processCore,plan.query);
   return searchBatches(processCore,plan,sources,indexHits(processCore,groups,indexed));
  });
 }
}

/** The host supplies the initialized WebAssembly exports. */
export function createProtectedSourceSearch({store,wasm}){
 const core=createMemoedCore(wasm);
 return plan=>store.projectionIndex().search(plan,core);
}
