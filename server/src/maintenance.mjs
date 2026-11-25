// Retention sweep: physically deletes temporary control documents whose
// deleteAfterMs has passed. Expiry is already enforced by the transactions that
// read them; this keeps Firestore from accumulating them. Firestore TTL on the
// mirrored `deleteAt` timestamp (firestore-store.mjs) is the second path.

export const retentionCollections = Object.freeze([
  'androidEnrollmentChallenges', 'androidEnrollmentEvidence', 'androidQuestionEffects', 'androidQuestionScopes',
  'androidQuestionEvidence', 'deviceNonces', 'provisioning',
]);
const batchSize = 100;

export async function sweepRetention(store, clock = Date.now, { log = () => {} } = {}) {
  const now = clock();
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('invalid_clock');
  let removed = 0;
  for (const collection of retentionCollections) {
    let candidates;
    try { candidates = await store.expiredRetention(collection, now, batchSize); }
    catch (error) {
      // A missing collection-group index fails one collection, not the sweep.
      log({ event: 'retention_sweep_failed', collection, error: typeof error?.code === 'string' || typeof error?.code === 'number'
        ? String(error.code) : 'unknown' });
      continue;
    }
    const results = await Promise.all(candidates.map((path) => store.runTransaction(async (tx) => {
      const record = await tx.get(path);
      if (!record || !Number.isSafeInteger(record.deleteAfterMs) || record.deleteAfterMs > now) return 0;
      tx.delete(path);
      return 1;
    })));
    removed += results.reduce((total, count) => total + count, 0);
  }
  return removed;
}
