// Authority reads see the Firestore transaction snapshot. Writes are buffered
// until the pure decision returns, so retries cannot publish a partial batch.
export function createFirestoreAuthorityStore(database) {
  return {
    runTransaction(decide) {
      return database.runTransaction(async (transaction) => {
        const writes = new Map();
        const result = await decide({
          async get(path) {
            const snapshot = await transaction.get(database.doc(path));
            return snapshot.exists ? snapshot.data() : null;
          },
          set(path, data) {
            writes.set(path, structuredClone(data));
          },
        });
        for (const [path, data] of writes) transaction.set(database.doc(path), data);
        return result;
      });
    },
  };
}
