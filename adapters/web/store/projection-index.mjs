/** Encrypted projection interface for M1-02. Consumers may build memory-only
 * FTS; no plaintext index or model interpretation is persisted here. */
export class ProjectionIndex {
 constructor(store){this.store=store;}
 current(){return this.store.projections();}
}
