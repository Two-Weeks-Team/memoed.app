// In-memory authority store with the listing ports the maintenance code uses,
// and a read counter (gets) for read-budget tests.
export function memoryStore() {
  const records = new Map();
  const counts = { gets: 0, getPaths: [], listings: 0, transactions: 0, queries: [] };
  // Ordered write log: { op: 'set' | 'delete', path } for ordering assertions.
  const writes = [];
  const sorted = (filter) => [...records.keys()].filter(filter).sort();
  const store = {
    records,
    counts,
    // Optional hook called after each write (tests use it to interleave a concurrent change).
    onWrite: undefined,
    writes,
    resetCounts() { counts.gets = 0; counts.getPaths = []; counts.listings = 0; counts.transactions = 0; counts.queries = []; },
    runTransaction(decide) {
      counts.transactions++;
      return decide({
        get: async (path) => { counts.gets++; counts.getPaths.push(path); return structuredClone(records.get(path) ?? null); },
        set: (path, value) => {
          const write = { op: 'set', path, value: structuredClone(value) };
          writes.push(write);
          records.set(path, structuredClone(value));
          store.onWrite?.(write);
        },
        delete: (path) => {
          const write = { op: 'delete', path };
          writes.push(write);
          records.delete(path);
          store.onWrite?.(write);
        },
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
    // Scopes in one workspace whose scope.<field> equals deviceId (an equality query).
    async findScopesByDevice(workspacePath, field, deviceId, limit, after) {
      counts.queries.push(field);
      return sorted((path) => path.startsWith(workspacePath + '/selectedSync/') && records.get(path)?.scope?.[field] === deviceId)
        .filter((path) => after === undefined || path > after).slice(0, limit);
    },
    async listQuestionEvents(workspacePath, limit, after) {
      counts.listings++;
      return sorted((path) => path.startsWith(workspacePath + '/questionEvents/'))
        .filter((path) => after === undefined || path > after).slice(0, limit)
        .map((path) => ({ ...structuredClone(records.get(path)), path }));
    },
    async listDirty(limit, after) {
      counts.listings++;
      return sorted((path) => path.startsWith('syncDirty/')).filter((path) => after === undefined || path > after).slice(0, limit);
    },
  };
  return store;
}
