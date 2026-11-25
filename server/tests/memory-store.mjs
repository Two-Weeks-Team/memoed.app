// In-memory authority store with the listing ports the maintenance code uses,
// and a read counter (gets) for read-budget tests.
export function memoryStore() {
  const records = new Map();
  const counts = { gets: 0, getPaths: [], listings: 0, transactions: 0 };
  const sorted = (filter) => [...records.keys()].filter(filter).sort();
  return {
    records,
    counts,
    resetCounts() { counts.gets = 0; counts.getPaths = []; counts.listings = 0; counts.transactions = 0; },
    runTransaction(decide) {
      counts.transactions++;
      return decide({
        get: async (path) => { counts.gets++; counts.getPaths.push(path); return structuredClone(records.get(path) ?? null); },
        set: (path, value) => records.set(path, structuredClone(value)),
        delete: (path) => records.delete(path),
      });
    },
    async expiredRetention(collection, nowMs, limit) {
      counts.listings++;
      return [...records.entries()].filter(([path, value]) => path.split('/').at(-2) === collection
        && Number.isSafeInteger(value?.deleteAfterMs) && value.deleteAfterMs <= nowMs).slice(0, limit).map(([path]) => path);
    },
    async listSelectedSync(limit, after) {
      counts.listings++;
      return sorted((path) => path.split('/').at(-2) === 'selectedSync').filter((path) => after === undefined || path > after).slice(0, limit);
    },
    async listScopes(workspacePath, limit, after) {
      counts.listings++;
      return sorted((path) => path.startsWith(workspacePath + '/selectedSync/'))
        .filter((path) => after === undefined || path > after).slice(0, limit);
    },
    async listDirty(limit, after) {
      counts.listings++;
      return sorted((path) => path.startsWith('syncDirty/')).filter((path) => after === undefined || path > after).slice(0, limit);
    },
  };
}
