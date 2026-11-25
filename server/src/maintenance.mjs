// Retention sweep: physically deletes temporary control documents whose
// deleteAfterMs has passed. Expiry is already enforced by the transactions that
// read them; this keeps Firestore from accumulating them. Firestore TTL on the
// mirrored `deleteAt` timestamp (firestore-store.mjs) is the second path.

export const retentionCollections = Object.freeze([
  'androidEnrollmentChallenges', 'androidEnrollmentEvidence', 'androidQuestionEffects', 'androidQuestionScopes',
  'androidQuestionEvidence', 'deviceNonces', 'provisioning',
  // Minimal sync:false records of revoked Sync scopes (30 days); live scopes have no deleteAfterMs.
  'selectedSync',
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

// Production schedule: local clean-up before the port opens (a failure is logged
// and start-up continues), then the Firestore passes 30 s after start and every
// 10 minutes. Each stage runs on its own; the Sync reconciler reads only scopes
// marked dirty, with a full pass at most once a day.
const dayMs = 86_400_000;
const errorCode = (error) => (typeof error?.code === 'string' || typeof error?.code === 'number' ? String(error.code) : 'unknown');

export function createProductionMaintenance({ originals, clock = Date.now, log = () => {} }) {
  let lastFullMs = null;
  return {
    intervalMs: 600_000,
    firstDelayMs: 30_000,
    async startup() {
      try {
        const temporaries = await originals.cleanTemporary(60 * 60_000, clock());
        log({ event: 'startup_cleanup', at: new Date(clock()).toISOString(), temporaries });
      } catch (error) {
        log({ event: 'startup_cleanup_failed', at: new Date(clock()).toISOString(), error: errorCode(error) });
      }
    },
    async run({ store, sync }) {
      const at = () => new Date(clock()).toISOString();
      const summary = {};
      const stage = async (name, work) => {
        try { summary[name] = await work(); }
        catch (error) { log({ event: 'maintenance_stage_failed', at: at(), stage: name, error: errorCode(error) }); }
      };
      await stage('temporaries', () => originals.cleanTemporary(60 * 60_000, clock()));
      await stage('swept', () => sweepRetention(store, clock, { log }));
      const full = lastFullMs === null || clock() - lastFullMs >= dayMs;
      await stage('reconciled', async () => {
        const result = await sync.routes.reconcile({ full });
        if (full) lastFullMs = clock();
        return result;
      });
      log({ event: 'maintenance', at: at(), full, ...summary });
    },
  };
}
