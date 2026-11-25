// Account-based HTTP connection for selected Sync (createSelectedSync).
//
// Identity is the Firebase account (Google sign-in ID token plus App Check);
// the account owns every Firestore path. deviceId names one of the account's
// registered sync devices and selects the sender or recipient side. It is not a
// cryptographic device proof: any client holding the account's credentials can
// act as any device of that same account.
//
// recordUpload and confirmPurge are not client operations. The upload route
// calls recordUpload only after it has stored bytes with the declared size and
// SHA-256, and the purge paths call confirmPurge only after deleting the file.
import { workspacePaths } from './authority.mjs';
import { maxOriginalBytes } from './original-store.mjs';

export const syncPath = '/v0/sync';
export const syncOriginalPath = '/v0/sync-original';
export const syncMaxBodyBytes = 393_216;

const id = (value, limit = 128) => typeof value === 'string' && value.length > 0 && value.length <= limit
  && !/[^A-Za-z0-9._:-]/u.test(value);
const digest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const common = ['operation', 'workspaceId', 'deviceId'];
const shapes = new Map([
  ['sync_register_device', []],
  ['sync_record_source', ['source', 'expectedRowRevision', 'deleted']],
  ['sync_approve', ['scopeId', 'recipientDeviceId', 'consentEpoch', 'effectId', 'payloadJson', 'explicitRequest']],
  ['sync_publish', ['scopeId', 'effectId', 'payloadJson']],
  ['sync_receive', ['scopeId']],
  ['sync_activate_original', ['scopeId', 'sourceId']],
  ['sync_stop_original', ['scopeId', 'sourceId']],
  ['sync_withdraw_excerpt', ['scopeId', 'sourceId']],
  ['sync_revoke', ['scopeId']],
  ['sync_purge_originals', ['scopeId']],
]);
export const syncOperations = new Set(shapes.keys());

function failure(code) {
  return Object.assign(new Error(code), { code });
}

function exact(command) {
  const fields = shapes.get(command?.operation);
  if (!fields) throw failure('invalid_request');
  const expected = [...common, ...fields];
  if (Object.keys(command).length !== expected.length || !expected.every((field) => Object.hasOwn(command, field))
    || !id(command.workspaceId) || !id(command.deviceId)) throw failure('invalid_request');
}

export function createSyncRoutes({ store, authority, sync, originals }) {
  if (typeof store?.runTransaction !== 'function' || typeof authority?.recordSource !== 'function'
    || typeof sync?.approve !== 'function' || typeof originals?.write !== 'function') throw new TypeError('invalid_sync_routes');

  const actorFor = (account, command, explicitRequest = false) =>
    ({ ownerId: account.ownerId, requesterId: command.deviceId, explicitRequest });

  async function registeredDevice(account, workspaceId, deviceId) {
    const paths = workspacePaths(account.ownerId, workspaceId);
    const device = await store.runTransaction((tx) => tx.get(paths('syncDevices', deviceId)));
    if (device?.ownerId !== account.ownerId) throw failure('authority_denied');
    return paths;
  }

  // Reads a scope for its sender. Mutations still go through createSelectedSync.
  async function senderScope(account, workspaceId, deviceId, scopeId) {
    if (!id(scopeId)) throw failure('invalid_request');
    const paths = await registeredDevice(account, workspaceId, deviceId);
    const record = await store.runTransaction((tx) => tx.get(paths('selectedSync', scopeId)));
    if (record?.scope?.ownerId !== account.ownerId || record.scope.senderDeviceId !== deviceId) throw failure('authority_denied');
    return record;
  }

  // Deletes the files of every original that is purging (or already removed)
  // and only then confirms the purge.
  async function purge(account, command) {
    const record = await senderScope(account, command.workspaceId, command.deviceId, command.scopeId);
    const purged = [];
    for (const control of record.sources ?? []) {
      const phase = control.original?.phase;
      if (phase !== 'purging' && phase !== 'removed') continue;
      const sourceId = control.source.sourceId;
      await originals.removeScope({ ownerId: account.ownerId, workspaceId: command.workspaceId, sourceId, scopeId: command.scopeId });
      if (phase === 'purging') {
        await sync.confirmPurge(actorFor(account, command), { workspaceId: command.workspaceId, scopeId: command.scopeId, sourceId });
      }
      purged.push(sourceId);
    }
    return purged;
  }

  const scopeInput = (command, extra = {}) => ({ workspaceId: command.workspaceId, scopeId: command.scopeId, ...extra });

  const handlers = {
    sync_register_device: (account, command) => sync.registerDevice(actorFor(account, command), { workspaceId: command.workspaceId }),
    // Correction (new revision) or tombstone (deleted) of a source's metadata.
    // Files of any other source version, or all files on a tombstone, are deleted.
    async sync_record_source(account, command) {
      const paths = await registeredDevice(account, command.workspaceId, command.deviceId);
      const sourceId = command.source?.sourceId;
      if (!id(sourceId)) throw failure('invalid_request');
      const result = await authority.recordSource(actorFor(account, command), { workspaceId: command.workspaceId,
        source: command.source, expectedRowRevision: command.expectedRowRevision, deleted: command.deleted });
      const record = await store.runTransaction((tx) => tx.get(paths('sources', sourceId)));
      const keep = record && !record.deleted && record.version?.accessEpoch
        ? { rowRevision: record.version.rowRevision, contentRevision: record.version.contentRevision,
          sourceEpoch: record.version.accessEpoch } : null;
      await originals.retainSource({ ownerId: account.ownerId, workspaceId: command.workspaceId, sourceId }, keep);
      return result;
    },
    sync_approve(account, command) {
      if (command.explicitRequest !== true) throw failure('explicit_request_required');
      return sync.approve(actorFor(account, command, true), scopeInput(command, {
        recipientDeviceId: command.recipientDeviceId, consentEpoch: command.consentEpoch,
        effectId: command.effectId, payloadJson: command.payloadJson }));
    },
    sync_publish: (account, command) => sync.publish(actorFor(account, command),
      scopeInput(command, { effectId: command.effectId, payloadJson: command.payloadJson })),
    sync_receive: (account, command) => sync.receive(actorFor(account, command), scopeInput(command)),
    sync_activate_original: (account, command) => sync.activateOriginal(actorFor(account, command),
      scopeInput(command, { sourceId: command.sourceId })),
    async sync_stop_original(account, command) {
      const result = await sync.stopOriginal(actorFor(account, command), scopeInput(command, { sourceId: command.sourceId }));
      return { ...result, purged: await purge(account, command) };
    },
    async sync_withdraw_excerpt(account, command) {
      const result = await sync.withdrawExcerpt(actorFor(account, command), scopeInput(command, { sourceId: command.sourceId }));
      return { ...result, purged: await purge(account, command) };
    },
    async sync_revoke(account, command) {
      const result = await sync.revoke(actorFor(account, command), scopeInput(command));
      return { ...result, purged: await purge(account, command) };
    },
    async sync_purge_originals(account, command) {
      return { purged: await purge(account, command) };
    },
  };

  function originalTarget(headers) {
    const target = {
      workspaceId: headers['x-memoed-workspace'], deviceId: headers['x-memoed-device'],
      scopeId: headers['x-memoed-scope'], sourceId: headers['x-memoed-source'], sha256: headers['x-memoed-sha256'],
    };
    if (![target.workspaceId, target.deviceId, target.scopeId, target.sourceId].every((value) => id(value))
      || !digest(target.sha256)) throw failure('invalid_request');
    return target;
  }

  return {
    async execute(account, command) {
      exact(command);
      return handlers[command.operation](account, command);
    },
    // Sender upload. The declared original (size, SHA-256, phase) is checked
    // before the body is read; the body is hashed while it streams.
    async upload(account, request) {
      const target = originalTarget(request.headers);
      const length = Number(request.headers['content-length']);
      if (!/^application\/octet-stream$/iu.test(request.headers['content-type'] ?? '')) throw failure('invalid_content_type');
      if (!Number.isSafeInteger(length) || length <= 0 || length > maxOriginalBytes) throw failure('body_too_large');
      const record = await senderScope(account, target.workspaceId, target.deviceId, target.scopeId);
      const control = record.sources?.find((item) => item.source?.sourceId === target.sourceId);
      const original = control?.original;
      if (!original || original.sha256 !== target.sha256 || original.bytes !== length) throw failure('sync_original_mismatch');
      if (!['pending', 'uploaded', 'active'].includes(original.phase) || !record.sync || !record.commit) throw failure('stale_authority');
      const location = { ownerId: account.ownerId, workspaceId: target.workspaceId, sourceId: target.sourceId,
        scopeId: target.scopeId, version: control.source.version, sha256: target.sha256 };
      await originals.write(location, request, { bytes: length });
      try {
        return await sync.recordUpload(actorFor(account, target), { workspaceId: target.workspaceId, scopeId: target.scopeId,
          sourceId: target.sourceId, sha256: target.sha256, bytes: length });
      } catch (error) {
        await originals.remove(location);
        throw error;
      }
    },
    // Recipient download of an active original of a current publication.
    async download(account, request) {
      const target = originalTarget(request.headers);
      await registeredDevice(account, target.workspaceId, target.deviceId);
      const snapshot = await sync.receive(actorFor(account, target), { workspaceId: target.workspaceId, scopeId: target.scopeId });
      const projection = snapshot.authority.sources.find((item) => item.source.sourceId === target.sourceId);
      if (!snapshot.publication || !snapshot.authority.sync || projection?.original !== 'active') {
        throw failure('sync_original_unavailable');
      }
      const payload = JSON.parse(snapshot.publication.payloadJson);
      const selected = payload.originals.find((item) => item.source.sourceId === target.sourceId);
      if (selected?.prepared.sha256 !== target.sha256) throw failure('sync_original_unavailable');
      const opened = await originals.read({ ownerId: account.ownerId, workspaceId: target.workspaceId,
        sourceId: target.sourceId, scopeId: target.scopeId, version: selected.source.version, sha256: target.sha256 },
      { bytes: selected.prepared.bytes });
      return { ...opened, sha256: target.sha256, mime: selected.prepared.mime };
    },
  };
}
