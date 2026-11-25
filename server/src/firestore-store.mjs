import { FieldPath, Timestamp } from 'firebase-admin/firestore';

// Authority reads see the Firestore transaction snapshot. Writes are buffered
// until the pure decision returns, so retries cannot publish a partial batch.
//
// Retention: a document with a numeric deleteAfterMs is also written with a
// `deleteAt` Timestamp so a Firestore TTL policy can delete it. The field is
// storage-only: reads strip it, so decisions never see it.
export function createFirestoreAuthorityStore(database) {
  return {
    async expiredRetention(collection, nowMs, limit) {
      const expired = await database.collectionGroup(collection).where('deleteAfterMs', '<=', nowMs).limit(limit).get();
      return expired.docs.map((document) => document.ref.path);
    },
    async listDirty(limit, after) {
      let query = database.collection('syncDirty').orderBy(FieldPath.documentId()).limit(limit);
      if (after !== undefined) query = query.startAfter(after.split('/').at(-1));
      return (await query.get()).docs.map((document) => document.ref.path);
    },
    // Equality on scope.senderDeviceId or scope.recipientDeviceId, served by Firestore's
    // automatic single-field indexes (no composite index).
    async findScopesByDevice(workspacePath, field, deviceId, limit, after) {
      if (field !== 'senderDeviceId' && field !== 'recipientDeviceId') throw new TypeError('invalid_scope_query');
      let query = database.collection(workspacePath + '/selectedSync').where('scope.' + field, '==', deviceId)
        .orderBy(FieldPath.documentId()).limit(limit);
      if (after !== undefined) query = query.startAfter(after.split('/').at(-1));
      return (await query.get()).docs.map((document) => document.ref.path);
    },
    async listScopes(workspacePath, limit, after) {
      let query = database.collection(workspacePath + '/selectedSync').orderBy(FieldPath.documentId()).limit(limit);
      if (after !== undefined) query = query.startAfter(after.split('/').at(-1));
      return (await query.get()).docs.map((document) => document.ref.path);
    },
    async listSelectedSync(limit, after) {
      let query = database.collectionGroup('selectedSync').orderBy(FieldPath.documentId()).limit(limit);
      if (after !== undefined) query = query.startAfter(after);
      const page = await query.get();
      return page.docs.map((document) => document.ref.path);
    },
    // One workspace's question events with their data, in document order (export only).
    async listQuestionEvents(workspacePath, limit, after) {
      let query = database.collection(workspacePath + '/questionEvents').orderBy(FieldPath.documentId()).limit(limit);
      if (after !== undefined) query = query.startAfter(after.split('/').at(-1));
      return (await query.get()).docs.map((document) => {
        const { deleteAt: _ttl, ...data } = document.data();
        return { ...data, path: document.ref.path };
      });
    },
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
            if (!snapshot.exists) return null;
            const { deleteAt: _ttl, ...data } = snapshot.data();
            return data;
          },
          set(path, data) {
            const copy = structuredClone(data);
            delete copy.deleteAt;
            writes.set(path, { data: Number.isSafeInteger(copy.deleteAfterMs) && copy.deleteAfterMs >= 0
              ? { ...copy, deleteAt: Timestamp.fromMillis(copy.deleteAfterMs) } : copy });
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
