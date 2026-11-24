// Authority reads see the Firestore transaction snapshot. Writes are buffered
// until the pure decision returns, so retries cannot publish a partial batch.
export function createFirestoreAuthorityStore(database) {
  return {
    async expiredMailboxes(nowMs, limit) {
      const expired = await database.collectionGroup('relayMailbox').where('expiresAtMs', '<=', nowMs).limit(limit).get();
      return expired.docs.map((document) => document.ref.path);
    },
    runTransaction(decide) {
      return database.runTransaction(async (transaction) => {
        const writes = new Map();
        const result = await decide({
          async get(path) {
            const snapshot = await transaction.get(database.doc(path));
            return snapshot.exists ? snapshot.data() : null;
          },
          set(path, data) {
            writes.set(path, { data: structuredClone(data) });
          },
          delete(path) { writes.set(path, null); },
        });
        for (const [path, write] of writes) {
          if (write === null) transaction.delete(database.doc(path));
          else transaction.set(database.doc(path), write.data);
        }
        return result;
      });
    },
  };
}
