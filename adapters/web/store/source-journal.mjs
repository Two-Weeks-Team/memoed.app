/** Durable journal for createMemoedSource. Scope is explicit; the runtime owns
 * Core policy and receipt reconciliation. This adapter never retries a claim. */
export class SourceJournal {
 constructor(store,runId,sourceId,generation,collection=false){this.store=store;this.runId=runId;this.sourceId=sourceId;this.generation=generation;this.collection=collection;}
 #operate(operation,input){return this.store.journalOperation(operation,this.runId,this.sourceId,this.generation,input,this.collection);}
 commit(expected,result){return this.#operate('commit',{expected,result});}
 load(runId){if(runId!==this.runId)throw Error('FOREIGN_RUN');return this.#operate('load',{});}
 claim(effectId,expected){return this.#operate('claim',{effectId,expected});}
 recordOutcome(effect,event){return this.#operate('recordOutcome',{effectId:effect.id,effect,event});}
 loadOutcome(effectId,kind){return this.#operate('loadOutcome',{effectId,kind});}
 // Journal lifetime does not close a shared Store used by another run.
 close(){}
}
