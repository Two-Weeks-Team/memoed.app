// Retention sweep: physically deletes temporary control documents whose
// deleteAfterMs has passed. Expiry is already enforced by the transactions that
// read them; this keeps Firestore from accumulating them. Firestore TTL on the
// mirrored `deleteAt` timestamp (firestore-store.mjs) is an optional second path
// once billing is linked; on Spark this sweep is the only one.

// Every collection group the server writes with deleteAfterMs. On the Spark plan Firestore TTL is not
// available (billing disabled), so this sweep is the only deletion path; each group needs a
// collection-group index on deleteAfterMs (server/firestore.indexes.json).
export const retentionCollections = Object.freeze([
  // Android enrollment and questions, device proofs, relay provisioning intents.
  'androidEnrollmentChallenges', 'androidEnrollmentEvidence', 'androidQuestionEffects', 'androidQuestionScopes',
  'androidQuestionEvidence', 'deviceNonces', 'provisioning',
  // Minimal sync:false records of revoked Sync scopes (30 days); live scopes have no deleteAfterMs.
  'selectedSync',
  // Route-acceptance events of device question runs (30 days).
  'questionEvents',
  // iOS and web lanes. iOS debug sessions expire with their key and principal records.
  'iosEnrollmentChallenges', 'iosEnrollmentEvidence', 'iosQuestionScopes', 'iosQuestionEffects', 'iosQuestionEvidence',
  'webEnrollmentNonces', 'webEnrollmentEvidence', 'webQuestionScopes', 'webQuestionEffects', 'webQuestionEvidence',
  'iosDeviceSessions', 'deviceKeys', 'requesterPrincipals', 'deviceEnrollmentBudget', 'deviceEnrollmentOwners',
  // Android and web sessions carry no lifetime today; listed because enrollment writes all lanes alike.
  'androidDeviceSessions', 'webDeviceSessions',
  // Windows question and relay records (not routed in production; kept so a future route needs no new sweep).
  'windowsQuestionScopes', 'windowsQuestionSources', 'windowsQuestionEffects', 'windowsQuestionEvidence',
  'windowsQuestionRevocations', 'relayNonces',
]);
const errorCode = (error) => (typeof error?.code === 'string' || typeof error?.code === 'number' ? String(error.code) : 'unknown');
const defaultBatchSize = 100;
// Per run and collection: at most this many deletions (10-minute runs). On Spark the binding limit is
// the project quota (20,000 deletes and 50,000 reads a day; each deletion costs one query read and one
// transaction read), not this cap; a quota failure is logged per collection and retried next run.
const defaultMaxPerCollection = 2_000;

// Deletes expired documents batch by batch until a collection has none left, its cap is reached, or a
// batch deletes nothing (its documents were extended meanwhile).
export async function sweepRetention(store, clock = Date.now, { log = () => {}, batchSize = defaultBatchSize,
  maxPerCollection = defaultMaxPerCollection } = {}) {
  const now = clock();
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('invalid_clock');
  let removed = 0;
  for (const collection of retentionCollections) {
    let swept = 0;
    for (;;) {
      let candidates;
      try { candidates = await store.expiredRetention(collection, now, Math.min(batchSize, maxPerCollection - swept)); }
      catch (error) {
        // A missing collection-group index fails one collection, not the sweep.
        log({ event: 'retention_sweep_failed', collection, phase: 'query', error: errorCode(error) });
        break;
      }
      // A failed delete (quota, aborted transaction) stops this collection for the run, never the others.
      const results = await Promise.allSettled(candidates.map((path) => store.runTransaction(async (tx) => {
        const record = await tx.get(path);
        if (!record || !Number.isSafeInteger(record.deleteAfterMs) || record.deleteAfterMs > now) return 0;
        tx.delete(path);
        return 1;
      })));
      const deleted = results.reduce((total, result) => total + (result.status === 'fulfilled' ? result.value : 0), 0);
      swept += deleted;
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) {
        log({ event: 'retention_sweep_failed', collection, phase: 'delete', error: errorCode(failure.reason) });
        break;
      }
      if (deleted === 0 || candidates.length < batchSize || swept >= maxPerCollection) break;
    }
    if (swept >= maxPerCollection) log({ event: 'retention_sweep_capped', collection, swept });
    removed += swept;
  }
  return removed;
}

// Production schedule: local clean-up before the port opens (a failure is logged
// and start-up continues), then the Firestore passes 30 s after start and every
// 10 minutes. Each stage runs on its own; the Sync reconciler reads only scopes
// marked dirty, with a full pass at most once a day.
const dayMs = 86_400_000;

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
