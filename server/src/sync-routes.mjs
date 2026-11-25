// Account-based HTTP connection for selected Sync (createSelectedSync).
//
// Identity is the Firebase account (Google sign-in ID token plus App Check);
// the account owns every Firestore path. deviceId names one of the account's
// registered sync devices and selects the sender or recipient side. Registration
// returns a server-issued device secret once; every later request for that
// device must present it (x-memoed-device-secret). Any client holding the
// account's credentials can still register a new device of its own, rotate a
// secret after a recent sign-in, or revoke a device of the account.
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
  accountMaxSources: 200,
  registerRate: Object.freeze({ max: 5, windowMs: 60_000, dailyMax: 20 }),
  // Per account, for every Sync request; writes (everything but receive/download) are tighter.
  readRate: Object.freeze({ max: 240, windowMs: 60_000, dailyMax: 20_000 }),
  writeRate: Object.freeze({ max: 60, windowMs: 60_000, dailyMax: 3_000 }),
  // Uploads end with upload_too_slow after 30 s without data or below 256 KiB/s overall.
  uploadIdleMs: 30_000,
  uploadMinBytesPerSecond: 262_144,
  // Rotating a lost device secret needs a Google sign-in within this many seconds.
  recentLoginSeconds: 300,
});
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

const id = (value, limit = 128) => typeof value === 'string' && value.length > 0 && value.length <= limit
  && !/[^A-Za-z0-9._:-]/u.test(value);
const digest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const common = ['operation', 'workspaceId', 'deviceId'];
const shapes = new Map([
  ['sync_register_device', []],
  ['sync_rotate_device_secret', []],
  ['sync_revoke_device', []],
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
const readOperations = new Set(['sync_receive']);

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
  for (const name of ['maxUploadBytes', 'maxConcurrentUploads', 'accountMaxBytes', 'accountMaxScopes', 'accountMaxDevices',
    'accountMaxSources', 'uploadIdleMs', 'uploadMinBytesPerSecond', 'recentLoginSeconds']) {
    if (!Number.isSafeInteger(settings[name]) || settings[name] <= 0) throw new TypeError('invalid_sync_routes');
  }
  if (settings.maxUploadBytes > maxOriginalBytes) throw new TypeError('invalid_sync_routes');
  const registerLimiter = createRateLimiter({ ...settings.registerRate, clock });
  const readLimiter = createRateLimiter({ ...settings.readRate, clock });
  const writeLimiter = createRateLimiter({ ...settings.writeRate, clock });
  const uploads = createConcurrencyLimit(settings.maxConcurrentUploads);
  const accountUploads = new Set();
  const withAccountLock = createKeyedLock();
  const accountPath = (ownerId) => 'syncAccounts/' + sha256(JSON.stringify(['sync-account', ownerId]));
  const emptyUsage = () => ({ devices: [], scopes: [], sources: [] });
  const member = (...parts) => sha256(JSON.stringify(parts));
  const at = () => new Date(clock()).toISOString();

  const actorFor = (account, command, explicitRequest = false) =>
    ({ ownerId: account.ownerId, requesterId: command.deviceId, explicitRequest });
  const namespaced = (command) => ({ ...command, workspaceId: syncWorkspaceId(command.workspaceId) });

  async function updateUsage(ownerId, change) {
    await store.runTransaction(async (tx) => {
      const usage = { ...emptyUsage(), ...(await tx.get(accountPath(ownerId)) ?? {}) };
      tx.set(accountPath(ownerId), change(usage));
    });
  }

  // Dirty marks: written before a mutation that leaves files to delete, cleared
  // only after the deletion is done. The periodic reconcile reads only these.
  const dirtyPath = (mark) => 'syncDirty/' + member('sync-dirty', mark.kind, mark.ownerId, mark.workspaceId, mark.scopeId ?? null,
    mark.sourceId ?? null);
  async function markDirty(mark) {
    await store.runTransaction(async (tx) => { tx.set(dirtyPath(mark), { ...mark, markedAtMs: clock() }); });
  }
  async function clearDirty(mark) {
    await store.runTransaction(async (tx) => { tx.delete(dirtyPath(mark)); });
  }

  // Verifies the device secret issued at registration (constant-time on hashes).
  async function verifySecret(account, workspaceId, deviceId, secret) {
    const paths = workspacePaths(account.ownerId, workspaceId);
    const [device, credential] = await store.runTransaction(async (tx) =>
      [await tx.get(paths('syncDevices', deviceId)), await tx.get(paths('syncDeviceSecrets', deviceId))]);
    const presented = typeof secret === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(secret)
      ? Buffer.from(sha256(secret), 'hex') : Buffer.alloc(32);
    const expected = typeof credential?.secretSha256 === 'string' ? Buffer.from(credential.secretSha256, 'hex') : null;
    return device?.ownerId === account.ownerId && expected?.length === 32 && timingSafeEqual(presented, expected);
  }
  async function registeredDevice(account, workspaceId, deviceId, secret) {
    if (!await verifySecret(account, workspaceId, deviceId, secret)) throw failure('authority_denied');
    return workspacePaths(account.ownerId, workspaceId);
  }

  async function senderScope(account, workspaceId, deviceId, scopeId, secret) {
    if (!id(scopeId)) throw failure('invalid_request');
    const paths = await registeredDevice(account, workspaceId, deviceId, secret);
    const record = await store.runTransaction((tx) => tx.get(paths('selectedSync', scopeId)));
    if (record?.scope?.ownerId !== account.ownerId || record.scope.senderDeviceId !== deviceId) throw failure('authority_denied');
    return record;
  }

  // Keeps only the current version's files of a source, or none after a tombstone.
  // versions caches source records for one reconcile run.
  async function retainCurrent(ownerId, workspaceId, sourceId, versions = new Map()) {
    const key = JSON.stringify([ownerId, workspaceId, sourceId]);
    if (versions.has(key)) return;
    const record = await store.runTransaction((tx) => tx.get(workspacePaths(ownerId, workspaceId)('sources', sourceId)));
    versions.set(key, true);
    const keep = record && !record.deleted && record.version?.accessEpoch
      ? { rowRevision: record.version.rowRevision, contentRevision: record.version.contentRevision,
        sourceEpoch: record.version.accessEpoch } : null;
    await originals.retainSource({ ownerId, workspaceId, sourceId }, keep);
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

  // A scope that is no longer synced and holds no stored original stops counting toward accountMaxScopes.
  async function releaseIfFinished(ownerId, workspaceId, scopeId) {
    const record = await store.runTransaction((tx) => tx.get(workspacePaths(ownerId, workspaceId)('selectedSync', scopeId)));
    const finished = record && record.sync === false
      && (record.sources ?? []).every((control) => !control.original || control.original.phase === 'removed');
    if (!finished) return false;
    const scope = member(workspaceId, scopeId);
    await updateUsage(ownerId, (usage) => ({ ...usage, scopes: usage.scopes.filter((item) => item !== scope) }));
    return true;
  }

  // Runs a scope mutation that may leave files behind: mark, mutate, delete, unmark.
  async function withScopeCleanup(account, workspaceId, scopeId, mutate) {
    const mark = { kind: 'scope', ownerId: account.ownerId, workspaceId, scopeId };
    await markDirty(mark);
    const result = await mutate();
    const record = await store.runTransaction((tx) => tx.get(workspacePaths(account.ownerId, workspaceId)('selectedSync', scopeId)));
    const purged = record ? await purgeRecord(record) : [];
    await releaseIfFinished(account.ownerId, workspaceId, scopeId);
    await clearDirty(mark);
    return { ...result, purged };
  }

  async function reconcileScope(record, versions) {
    const { ownerId, workspaceId, scopeId } = record.scope;
    for (const control of record.sources ?? []) await retainCurrent(ownerId, workspaceId, control.source.sourceId, versions);
    const purged = await purgeRecord(record);
    await releaseIfFinished(ownerId, workspaceId, scopeId);
    return purged.length;
  }

  async function issueSecret(tx, paths, deviceId) {
    const secret = randomBytes(32).toString('base64url');
    tx.set(paths('syncDeviceSecrets', deviceId), { secretSha256: sha256(secret) });
    return secret;
  }

  const scopeInput = (command, extra = {}) => ({ workspaceId: command.workspaceId, scopeId: command.scopeId, ...extra });

  const handlers = {
    // One transaction creates the device, its secret and its quota slot. The secret
    // is returned once; a lost secret is replaced by rotation or by revoking the device.
    async sync_register_device(account, command) {
      return withAccountLock(account.ownerId, async () => {
        registerLimiter.take(account.ownerId);
        const paths = workspacePaths(account.ownerId, command.workspaceId);
        const slot = member(command.workspaceId, command.deviceId);
        const secret = await store.runTransaction(async (tx) => {
          if (await tx.get(paths('syncDeviceSecrets', command.deviceId))) throw failure('device_exists');
          const usage = { ...emptyUsage(), ...(await tx.get(accountPath(account.ownerId)) ?? {}) };
          if (!usage.devices.includes(slot) && usage.devices.length >= settings.accountMaxDevices) throw failure('sync_quota_exceeded');
          tx.set(accountPath(account.ownerId), { ...usage, devices: [...new Set([...usage.devices, slot])] });
          tx.set(paths('syncDevices', command.deviceId), { ownerId: account.ownerId, deviceId: command.deviceId });
          return issueSecret(tx, paths, command.deviceId);
        });
        return { deviceId: command.deviceId, deviceSecret: secret };
      });
    },
    // Needs the current secret, or a sign-in within recentLoginSeconds when the secret is lost.
    async sync_rotate_device_secret(account, command, secret) {
      const current = await verifySecret(account, command.workspaceId, command.deviceId, secret);
      const recent = Number.isSafeInteger(account.authTimeSec) && clock() / 1000 - account.authTimeSec <= settings.recentLoginSeconds;
      if (!current && !recent) throw failure('recent_login_required');
      const paths = workspacePaths(account.ownerId, command.workspaceId);
      const issued = await store.runTransaction(async (tx) => {
        const device = await tx.get(paths('syncDevices', command.deviceId));
        if (device?.ownerId !== account.ownerId) throw failure('authority_denied');
        return issueSecret(tx, paths, command.deviceId);
      });
      return { deviceId: command.deviceId, deviceSecret: issued };
    },
    // Account-level recovery (Google sign-in and App Check, no device secret): stops every
    // scope the device sends or receives, deletes their files, then removes the device,
    // its secret and its quota slot.
    async sync_revoke_device(account, command) {
      return withAccountLock(account.ownerId, async () => {
        const paths = workspacePaths(account.ownerId, command.workspaceId);
        const [device, credential] = await store.runTransaction(async (tx) =>
          [await tx.get(paths('syncDevices', command.deviceId)), await tx.get(paths('syncDeviceSecrets', command.deviceId))]);
        if (device?.ownerId !== account.ownerId && !credential) throw failure('authority_denied');
        const scopes = [];
        let after;
        for (;;) {
          const page = await store.listScopes(paths(), 100, after);
          for (const path of page) {
            const record = await store.runTransaction((tx) => tx.get(path));
            const { senderDeviceId, recipientDeviceId, scopeId } = record?.scope ?? {};
            if (record?.scope?.ownerId !== account.ownerId
              || (senderDeviceId !== command.deviceId && recipientDeviceId !== command.deviceId)) continue;
            await withScopeCleanup(account, command.workspaceId, scopeId, async () => {
              if (record.sync) await sync.revoke({ ownerId: account.ownerId, requesterId: senderDeviceId }, { workspaceId: command.workspaceId, scopeId });
              return {};
            });
            scopes.push(scopeId);
          }
          if (page.length < 100) break;
          after = page.at(-1);
        }
        const slot = member(command.workspaceId, command.deviceId);
        await store.runTransaction(async (tx) => {
          const usage = { ...emptyUsage(), ...(await tx.get(accountPath(account.ownerId)) ?? {}) };
          tx.delete(paths('syncDeviceSecrets', command.deviceId));
          tx.delete(paths('syncDevices', command.deviceId));
          tx.set(accountPath(account.ownerId), { ...usage, devices: usage.devices.filter((item) => item !== slot) });
        });
        return { revoked: true, scopes };
      });
    },
    // Correction (new revision) or tombstone (deleted) of a source's metadata.
    // Files of any other source version, or all files on a tombstone, are deleted.
    async sync_record_source(account, command, secret) {
      await registeredDevice(account, command.workspaceId, command.deviceId, secret);
      const sourceId = command.source?.sourceId;
      if (!id(sourceId)) throw failure('invalid_request');
      return withAccountLock(account.ownerId, async () => {
        const slot = member(command.workspaceId, sourceId);
        const usage = { ...emptyUsage(), ...(await store.runTransaction((tx) => tx.get(accountPath(account.ownerId))) ?? {}) };
        const known = usage.sources.includes(slot);
        if (!known && !command.deleted && usage.sources.length >= settings.accountMaxSources) throw failure('sync_quota_exceeded');
        const mark = { kind: 'source', ownerId: account.ownerId, workspaceId: command.workspaceId, sourceId };
        await markDirty(mark);
        const result = await authority.recordSource(actorFor(account, command), { workspaceId: command.workspaceId,
          source: command.source, expectedRowRevision: command.expectedRowRevision, deleted: command.deleted });
        if (command.deleted ? known : !known) {
          await updateUsage(account.ownerId, (current) => ({ ...current, sources: command.deleted
            ? current.sources.filter((item) => item !== slot) : [...new Set([...current.sources, slot])] }));
        }
        await retainCurrent(account.ownerId, command.workspaceId, sourceId);
        await clearDirty(mark);
        return result;
      });
    },
    async sync_approve(account, command, secret) {
      if (command.explicitRequest !== true) throw failure('explicit_request_required');
      await registeredDevice(account, command.workspaceId, command.deviceId, secret);
      if (!id(command.scopeId)) throw failure('invalid_request');
      return withAccountLock(account.ownerId, async () => {
        const scope = member(command.workspaceId, command.scopeId);
        const usage = { ...emptyUsage(), ...(await store.runTransaction((tx) => tx.get(accountPath(account.ownerId))) ?? {}) };
        const known = usage.scopes.includes(scope);
        if (!known && usage.scopes.length >= settings.accountMaxScopes) throw failure('sync_quota_exceeded');
        const result = await sync.approve(actorFor(account, command, true), scopeInput(command, {
          recipientDeviceId: command.recipientDeviceId, consentEpoch: command.consentEpoch,
          effectId: command.effectId, payloadJson: command.payloadJson }));
        if (!known) await updateUsage(account.ownerId, (current) => ({ ...current, scopes: [...new Set([...current.scopes, scope])] }));
        return result;
      });
    },
    async sync_publish(account, command, secret) {
      await registeredDevice(account, command.workspaceId, command.deviceId, secret);
      return sync.publish(actorFor(account, command), scopeInput(command, { effectId: command.effectId, payloadJson: command.payloadJson }));
    },
    // A receive can move originals to purging (source changed); those files are deleted
    // here, or by the next reconcile if that fails.
    async sync_receive(account, command, secret) {
      await registeredDevice(account, command.workspaceId, command.deviceId, secret);
      const result = await sync.receive(actorFor(account, command), scopeInput(command));
      if (result.authority.sources.some((projection) => projection.original === 'purging')) {
        const mark = { kind: 'scope', ownerId: account.ownerId, workspaceId: command.workspaceId, scopeId: command.scopeId };
        await markDirty(mark);
        try {
          const record = await store.runTransaction((tx) => tx.get(workspacePaths(account.ownerId, command.workspaceId)('selectedSync', command.scopeId)));
          if (record) await reconcileScope(record, new Map());
          await clearDirty(mark);
        } catch (error) {
          log({ event: 'sync_purge_deferred', at: at(), error: typeof error?.code === 'string' ? error.code : 'unknown' });
        }
      }
      return result;
    },
    async sync_activate_original(account, command, secret) {
      await registeredDevice(account, command.workspaceId, command.deviceId, secret);
      return sync.activateOriginal(actorFor(account, command), scopeInput(command, { sourceId: command.sourceId }));
    },
    async sync_stop_original(account, command, secret) {
      await senderScope(account, command.workspaceId, command.deviceId, command.scopeId, secret);
      return withScopeCleanup(account, command.workspaceId, command.scopeId,
        () => sync.stopOriginal(actorFor(account, command), scopeInput(command, { sourceId: command.sourceId })));
    },
    async sync_withdraw_excerpt(account, command, secret) {
      await senderScope(account, command.workspaceId, command.deviceId, command.scopeId, secret);
      return withScopeCleanup(account, command.workspaceId, command.scopeId,
        () => sync.withdrawExcerpt(actorFor(account, command), scopeInput(command, { sourceId: command.sourceId })));
    },
    async sync_revoke(account, command, secret) {
      await senderScope(account, command.workspaceId, command.deviceId, command.scopeId, secret);
      return withScopeCleanup(account, command.workspaceId, command.scopeId,
        () => sync.revoke(actorFor(account, command), scopeInput(command)));
    },
    async sync_purge_originals(account, command, secret) {
      const record = await senderScope(account, command.workspaceId, command.deviceId, command.scopeId, secret);
      const purged = await purgeRecord(record);
      await releaseIfFinished(account.ownerId, command.workspaceId, command.scopeId);
      return { purged };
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

  async function reconcileMark(path, versions) {
    const mark = await store.runTransaction((tx) => tx.get(path));
    if (!mark) return 0;
    let scanned = 0;
    if (mark.kind === 'source') {
      await retainCurrent(mark.ownerId, mark.workspaceId, mark.sourceId, versions);
    } else if (mark.kind === 'scope') {
      const record = await store.runTransaction((tx) => tx.get(workspacePaths(mark.ownerId, mark.workspaceId)('selectedSync', mark.scopeId)));
      if (record?.scope?.ownerId) await reconcileScope(record, versions);
      scanned = 1;
    }
    await store.runTransaction(async (tx) => { tx.delete(path); });
    return scanned;
  }

  return {
    async execute(account, command, headers = {}) {
      exact(command);
      // Per-account budget; writes are tighter than reads.
      (readOperations.has(command.operation) ? readLimiter : writeLimiter).take(account.ownerId);
      return handlers[command.operation](account, namespaced(command), headers['x-memoed-device-secret']);
    },
    // Sender upload: one slot per account, then a global slot. The declared original
    // (size, SHA-256, phase), the account quota and the free-space floor are checked
    // before the body is read; the body must keep the minimum transfer rate.
    async upload(account, request) {
      const target = originalTarget(request.headers);
      const secret = request.headers['x-memoed-device-secret'];
      const length = Number(request.headers['content-length']);
      if (!/^application\/octet-stream$/iu.test(request.headers['content-type'] ?? '')) throw failure('invalid_content_type');
      if (!Number.isSafeInteger(length) || length <= 0 || length > settings.maxUploadBytes) throw failure('body_too_large');
      writeLimiter.take(account.ownerId);
      if (accountUploads.has(account.ownerId)) throw failure('rate_limited');
      accountUploads.add(account.ownerId);
      let release;
      try {
        release = uploads.try();
        const record = await senderScope(account, target.workspaceId, target.deviceId, target.scopeId, secret);
        const control = record.sources?.find((item) => item.source?.sourceId === target.sourceId);
        const original = control?.original;
        if (!original || original.sha256 !== target.sha256 || original.bytes !== length) throw failure('sync_original_mismatch');
        if (!['pending', 'uploaded', 'active'].includes(original.phase) || !record.sync || !record.commit) throw failure('stale_authority');
        const location = { ownerId: account.ownerId, workspaceId: target.workspaceId, sourceId: target.sourceId,
          scopeId: target.scopeId, version: control.source.version, sha256: target.sha256 };
        await withAccountLock(account.ownerId, async () => {
          if (await originals.usage(account.ownerId) + length > settings.accountMaxBytes) throw failure('sync_quota_exceeded');
        });
        await originals.write(location, request, { bytes: length, idleMs: settings.uploadIdleMs,
          minBytesPerSecond: settings.uploadMinBytesPerSecond });
        try {
          return await sync.recordUpload(actorFor(account, target), { workspaceId: target.workspaceId, scopeId: target.scopeId,
            sourceId: target.sourceId, sha256: target.sha256, bytes: length });
        } catch (error) {
          await originals.remove(location);
          throw error;
        }
      } finally {
        release?.();
        accountUploads.delete(account.ownerId);
      }
    },
    // Recipient download of an active original of a current publication.
    async download(account, request) {
      const target = originalTarget(request.headers);
      readLimiter.take(account.ownerId);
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
    // Finishes deletions the request path could not (crash between commit and file
    // deletion). The periodic pass reads only dirty marks; a full pass (daily)
    // also walks every scope. Source versions are cached within one run.
    async reconcile({ full = true } = {}) {
      const versions = new Map();
      let scanned = 0;
      let purged = 0;
      const each = async (list, work) => {
        let after;
        for (;;) {
          const page = await list(100, after);
          for (const path of page) {
            try { await work(path); }
            catch (error) {
              log({ event: 'sync_reconcile_failed', at: at(), error: typeof error?.code === 'string' ? error.code : 'unknown' });
            }
          }
          if (page.length < 100) break;
          after = page.at(-1);
        }
      };
      await each((limit, after) => store.listDirty(limit, after), async (path) => { scanned += await reconcileMark(path, versions); });
      if (full) {
        await each((limit, after) => store.listSelectedSync(limit, after), async (path) => {
          const record = await store.runTransaction((tx) => tx.get(path));
          if (!record?.scope?.ownerId) return;
          scanned++;
          purged += await reconcileScope(record, versions);
        });
      }
      return { scanned, purged, full };
    },
  };
}
