/** Durable journal for createMemoedSource. Scope is explicit; the runtime owns
 * Core policy and receipt reconciliation. This adapter never retries a claim. */
export class SourceJournal {
 constructor(store,runId,sourceId,generation){this.store=store;this.runId=runId;this.sourceId=sourceId;this.generation=generation;}
 commit(expected,result){return this.store.journalOperation('commit',this.runId,this.sourceId,this.generation,{expected,result});}
 load(runId){if(runId!==this.runId)throw Error('FOREIGN_RUN');return this.store.journalOperation('load',this.runId,this.sourceId,this.generation,{});}
 claim(effectId,expected){return this.store.journalOperation('claim',this.runId,this.sourceId,this.generation,{effectId,expected});}
 recordOutcome(effect,event){return this.store.journalOperation('recordOutcome',this.runId,this.sourceId,this.generation,{effectId:effect.id,effect,event});}
 loadOutcome(effectId,kind){return this.store.journalOperation('loadOutcome',this.runId,this.sourceId,this.generation,{effectId,kind});}
 // Journal lifetime does not close a shared Store used by another run.
 close(){}
}
