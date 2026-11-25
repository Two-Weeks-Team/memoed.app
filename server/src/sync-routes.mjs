// Account-based HTTP connection for selected Sync (createSelectedSync).
//
// Identity is the Firebase account (Google sign-in ID token plus App Check);
// the account owns every Firestore path. deviceId names one of the account's
// registered sync devices and selects the sender or recipient side. Registration
// returns a server-issued device secret once; every later request for that
// device must present it (x-memoed-device-secret). Any client holding the
// account's credentials can still register a new device of its own.
//
// Sync documents live under the workspace ID "sync:<workspaceId>", apart from the
// authority workspace used by Android questions.
//
// recordUpload and confirmPurge are not client operations. The upload route
// calls recordUpload only after it has stored bytes with the declared size and
// SHA-256, and the purge paths call confirmPurge only after deleting the file.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { workspacePaths } from './authority.mjs';
import { createConcurrencyLimit, createKeyedLock, createRateLimiter } from './limits.mjs';
import { maxOriginalBytes } from './original-store.mjs';

export const syncPath = '/v0/sync';
export const syncOriginalPath = '/v0/sync-original';
export const syncMaxBodyBytes = 393_216;

// Sync keeps its Firestore documents apart from the authority (Android question)
// workspace with the same client-chosen ID.
export function syncWorkspaceId(workspaceId) {
  if (typeof workspaceId !== 'string' || workspaceId.length > 123) throw failure('invalid_request');
  return 'sync:' + workspaceId;
}

// Conservative defaults; each is configurable (serve.mjs MEMOED_SYNC_*).
export const defaultSyncLimits = Object.freeze({
  maxUploadBytes: 99_000_000, // below Cloudflare's 100 MB request body limit
  maxConcurrentUploads: 2,
  accountMaxBytes: 1024 * 1024 * 1024,
  accountMaxScopes: 32,
  accountMaxDevices: 8,
  registerRate: Object.freeze({ max: 5, windowMs: 60_000, dailyMax: 20 }),
});
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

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

export function createSyncRoutes({ store, authority, sync, originals, limits = {}, clock = Date.now, log = () => {} }) {
  if (typeof store?.runTransaction !== 'function' || typeof authority?.recordSource !== 'function'
    || typeof sync?.approve !== 'function' || typeof originals?.write !== 'function') throw new TypeError('invalid_sync_routes');
  const settings = { ...defaultSyncLimits, ...limits };
  for (const name of ['maxUploadBytes', 'maxConcurrentUploads', 'accountMaxBytes', 'accountMaxScopes', 'accountMaxDevices']) {
    if (!Number.isSafeInteger(settings[name]) || settings[name] <= 0) throw new TypeError('invalid_sync_routes');
  }
  if (settings.maxUploadBytes > maxOriginalBytes) throw new TypeError('invalid_sync_routes');
  const registerLimiter = createRateLimiter({ ...settings.registerRate, clock });
  const uploads = createConcurrencyLimit(settings.maxConcurrentUploads);
  const withAccountLock = createKeyedLock();
  const accountPath = (ownerId) => 'syncAccounts/' + sha256(JSON.stringify(['sync-account', ownerId]));

  const actorFor = (account, command, explicitRequest = false) =>
    ({ ownerId: account.ownerId, requesterId: command.deviceId, explicitRequest });
  const namespaced = (command) => ({ ...command, workspaceId: syncWorkspaceId(command.workspaceId) });

  // Verifies the device secret issued at registration (constant-time on hashes).
  async function registeredDevice(account, workspaceId, deviceId, secret) {
    const paths = workspacePaths(account.ownerId, workspaceId);
    const [device, credential] = await store.runTransaction(async (tx) =>
      [await tx.get(paths('syncDevices', deviceId)), await tx.get(paths('syncDeviceSecrets', deviceId))]);
    const presented = typeof secret === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(secret)
      ? Buffer.from(sha256(secret), 'hex') : Buffer.alloc(32);
    const expected = typeof credential?.secretSha256 === 'string' ? Buffer.from(credential.secretSha256, 'hex') : null;
    const matches = expected?.length === 32 && timingSafeEqual(presented, expected);
    if (device?.ownerId !== account.ownerId || !matches) throw failure('authority_denied');
    return paths;
  }

  async function senderScope(account, workspaceId, deviceId, scopeId, secret) {
    if (!id(scopeId)) throw failure('invalid_request');
    const paths = await registeredDevice(account, workspaceId, deviceId, secret);
    const record = await store.runTransaction((tx) => tx.get(paths('selectedSync', scopeId)));
    if (record?.scope?.ownerId !== account.ownerId || record.scope.senderDeviceId !== deviceId) throw failure('authority_denied');
    return record;
  }

  // Deletes files for every purging (or removed) original of a scope record, then confirms the purge.
  async function purgeRecord(record) {
    const { ownerId, workspaceId, scopeId, senderDeviceId } = record.scope;
    const purged = [];
    for (const control of record.sources ?? []) {
      const phase = control.original?.phase;
      if (phase !== 'purging' && phase !== 'removed') continue;
      const sourceId = control.source.sourceId;
      await originals.removeScope({ ownerId, workspaceId, sourceId, scopeId });
      if (phase === 'purging') await sync.confirmPurge({ ownerId, requesterId: senderDeviceId }, { workspaceId, scopeId, sourceId });
      purged.push(sourceId);
    }
    return purged;
  }

  async function purge(account, command, secret) {
    return purgeRecord(await senderScope(account, command.workspaceId, command.deviceId, command.scopeId, secret));
  }

  // Keeps only the current version's files of a source, or none after a tombstone.
  async function retainCurrent(ownerId, workspaceId, sourceId) {
    const record = await store.runTransaction((tx) => tx.get(workspacePaths(ownerId, workspaceId)('sources', sourceId)));
    const keep = record && !record.deleted && record.version?.accessEpoch
      ? { rowRevision: record.version.rowRevision, contentRevision: record.version.contentRevision,
        sourceEpoch: record.version.accessEpoch } : null;
    await originals.retainSource({ ownerId, workspaceId, sourceId }, keep);
  }

  const scopeInput = (command, extra = {}) => ({ workspaceId: command.workspaceId, scopeId: command.scopeId, ...extra });

  const handlers = {
    // Issues the device secret once. A lost secret means registering a new deviceId.
    async sync_register_device(account, command) {
      return withAccountLock(account.ownerId, async () => {
        registerLimiter.take(account.ownerId);
        const paths = workspacePaths(account.ownerId, command.workspaceId);
        const member = sha256(JSON.stringify([command.workspaceId, command.deviceId]));
        const secret = randomBytes(32).toString('base64url');
        await store.runTransaction(async (tx) => {
          if (await tx.get(paths('syncDeviceSecrets', command.deviceId))) throw failure('device_exists');
          const usage = await tx.get(accountPath(account.ownerId)) ?? { devices: [], scopes: [] };
          if (!usage.devices.includes(member) && usage.devices.length >= settings.accountMaxDevices) throw failure('sync_quota_exceeded');
          tx.set(accountPath(account.ownerId), { ...usage, devices: [...new Set([...usage.devices, member])] });
          tx.set(paths('syncDeviceSecrets', command.deviceId), { secretSha256: sha256(secret) });
        });
        const result = await sync.registerDevice(actorFor(account, command), { workspaceId: command.workspaceId });
        return { ...result, deviceSecret: secret };
      });
    },
    // Correction (new revision) or tombstone (deleted) of a source's metadata.
    // Files of any other source version, or all files on a tombstone, are deleted.
    async sync_record_source(account, command, secret) {
      await registeredDevice(account, command.workspaceId, command.deviceId, secret);
      const sourceId = command.source?.sourceId;
      if (!id(sourceId)) throw failure('invalid_request');
      const result = await authority.recordSource(actorFor(account, command), { workspaceId: command.workspaceId,
        source: command.source, expectedRowRevision: command.expectedRowRevision, deleted: command.deleted });
      await retainCurrent(account.ownerId, command.workspaceId, sourceId);
      return result;
    },
    async sync_approve(account, command, secret) {
      if (command.explicitRequest !== true) throw failure('explicit_request_required');
      await registeredDevice(account, command.workspaceId, command.deviceId, secret);
      if (!id(command.scopeId)) throw failure('invalid_request');
      return withAccountLock(account.ownerId, async () => {
        const member = sha256(JSON.stringify([command.workspaceId, command.scopeId]));
        const usage = await store.runTransaction((tx) => tx.get(accountPath(account.ownerId))) ?? { devices: [], scopes: [] };
        const known = usage.scopes.includes(member);
        if (!known && usage.scopes.length >= settings.accountMaxScopes) throw failure('sync_quota_exceeded');
        const result = await sync.approve(actorFor(account, command, true), scopeInput(command, {
          recipientDeviceId: command.recipientDeviceId, consentEpoch: command.consentEpoch,
          effectId: command.effectId, payloadJson: command.payloadJson }));
        if (!known) {
          await store.runTransaction(async (tx) => {
            const current = await tx.get(accountPath(account.ownerId)) ?? { devices: [], scopes: [] };
            tx.set(accountPath(account.ownerId), { ...current, scopes: [...new Set([...current.scopes, member])] });
          });
        }
        return result;
      });
    },
    async sync_publish(account, command, secret) {
      await registeredDevice(account, command.workspaceId, command.deviceId, secret);
      return sync.publish(actorFor(account, command), scopeInput(command, { effectId: command.effectId, payloadJson: command.payloadJson }));
    },
    async sync_receive(account, command, secret) {
      await registeredDevice(account, command.workspaceId, command.deviceId, secret);
      return sync.receive(actorFor(account, command), scopeInput(command));
    },
    async sync_activate_original(account, command, secret) {
      await registeredDevice(account, command.workspaceId, command.deviceId, secret);
      return sync.activateOriginal(actorFor(account, command), scopeInput(command, { sourceId: command.sourceId }));
    },
    async sync_stop_original(account, command, secret) {
      await registeredDevice(account, command.workspaceId, command.deviceId, secret);
      const result = await sync.stopOriginal(actorFor(account, command), scopeInput(command, { sourceId: command.sourceId }));
      return { ...result, purged: await purge(account, command, secret) };
    },
    async sync_withdraw_excerpt(account, command, secret) {
      await registeredDevice(account, command.workspaceId, command.deviceId, secret);
      const result = await sync.withdrawExcerpt(actorFor(account, command), scopeInput(command, { sourceId: command.sourceId }));
      return { ...result, purged: await purge(account, command, secret) };
    },
    async sync_revoke(account, command, secret) {
      await registeredDevice(account, command.workspaceId, command.deviceId, secret);
      const result = await sync.revoke(actorFor(account, command), scopeInput(command));
      return { ...result, purged: await purge(account, command, secret) };
    },
    async sync_purge_originals(account, command, secret) {
      return { purged: await purge(account, command, secret) };
    },
  };

  function originalTarget(headers) {
    const target = {
      workspaceId: headers['x-memoed-workspace'], deviceId: headers['x-memoed-device'],
      scopeId: headers['x-memoed-scope'], sourceId: headers['x-memoed-source'], sha256: headers['x-memoed-sha256'],
    };
    if (![target.workspaceId, target.deviceId, target.scopeId, target.sourceId].every((value) => id(value))
      || !digest(target.sha256)) throw failure('invalid_request');
    return { ...target, workspaceId: syncWorkspaceId(target.workspaceId) };
  }

  return {
    async execute(account, command, headers = {}) {
      exact(command);
      return handlers[command.operation](account, namespaced(command), headers['x-memoed-device-secret']);
    },
    // Sender upload. The declared original (size, SHA-256, phase), the account
    // quota and the free-space floor are checked before the body is read.
    async upload(account, request) {
      const target = originalTarget(request.headers);
      const secret = request.headers['x-memoed-device-secret'];
      const length = Number(request.headers['content-length']);
      if (!/^application\/octet-stream$/iu.test(request.headers['content-type'] ?? '')) throw failure('invalid_content_type');
      if (!Number.isSafeInteger(length) || length <= 0 || length > settings.maxUploadBytes) throw failure('body_too_large');
      const release = uploads.try();
      try {
        const record = await senderScope(account, target.workspaceId, target.deviceId, target.scopeId, secret);
        const control = record.sources?.find((item) => item.source?.sourceId === target.sourceId);
        const original = control?.original;
        if (!original || original.sha256 !== target.sha256 || original.bytes !== length) throw failure('sync_original_mismatch');
        if (!['pending', 'uploaded', 'active'].includes(original.phase) || !record.sync || !record.commit) throw failure('stale_authority');
        const location = { ownerId: account.ownerId, workspaceId: target.workspaceId, sourceId: target.sourceId,
          scopeId: target.scopeId, version: control.source.version, sha256: target.sha256 };
        await withAccountLock(account.ownerId, async () => {
          if (await originals.usage(account.ownerId) + length > settings.accountMaxBytes) throw failure('sync_quota_exceeded');
          await originals.write(location, request, { bytes: length });
        });
        try {
          return await sync.recordUpload(actorFor(account, target), { workspaceId: target.workspaceId, scopeId: target.scopeId,
            sourceId: target.sourceId, sha256: target.sha256, bytes: length });
        } catch (error) {
          await originals.remove(location);
          throw error;
        }
      } finally { release(); }
    },
    // Recipient download of an active original of a current publication.
    async download(account, request) {
      const target = originalTarget(request.headers);
      await registeredDevice(account, target.workspaceId, target.deviceId, request.headers['x-memoed-device-secret']);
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
    // Finishes deletions the request path could not (crash between commit and
    // file deletion): stale source versions, tombstones and purging originals.
    async reconcile() {
      let after;
      let scanned = 0;
      let purged = 0;
      for (;;) {
        const page = await store.listSelectedSync(100, after);
        for (const path of page) {
          scanned++;
          try {
            const record = await store.runTransaction((tx) => tx.get(path));
            if (!record?.scope?.ownerId) continue;
            const { ownerId, workspaceId } = record.scope;
            for (const control of record.sources ?? []) await retainCurrent(ownerId, workspaceId, control.source.sourceId);
            purged += (await purgeRecord(record)).length;
          } catch (error) {
            log({ event: 'sync_reconcile_failed', at: new Date(clock()).toISOString(),
              error: typeof error?.code === 'string' ? error.code : 'unknown' });
          }
        }
        if (page.length < 100) break;
        after = page.at(-1);
      }
      return { scanned, purged };
    },
  };
}
