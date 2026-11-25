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
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { PassThrough } from 'node:stream';

import { workspacePaths } from './authority.mjs';
import { createConcurrencyLimit, createKeyedLock, createRateLimiter } from './limits.mjs';
import { maxOriginalBytes } from './original-store.mjs';

export const syncPath = '/v0/sync';
export const syncOriginalPath = '/v0/sync-original';
export const syncMaxBodyBytes = 393_216;

// payloadSha256 of a revocation record: a fixed value instead of the revoked payload's
// hash (Core requires a well-formed SHA-256 there, so it cannot be empty).
export const revokedPayloadSha256 = createHash('sha256').update('memoed-sync-revoked@1').digest('hex');

// Sync keeps its Firestore documents apart from the authority (Android question)
// workspace with the same client-chosen ID.
export function syncWorkspaceId(workspaceId) {
  if (typeof workspaceId !== 'string' || workspaceId.length > 123) throw failure('invalid_request');
  return 'sync:' + workspaceId;
}

// Conservative defaults; each is configurable (serve.mjs MEMOED_SYNC_*).
export const defaultSyncLimits = Object.freeze({
  maxUploadBytes: 99_000_000, // below Cloudflare's 100 MB request body limit
  maxConcurrentUploads: 4, // global; each account holds at most one
  accountMaxBytes: 1024 * 1024 * 1024,
  accountMaxScopes: 32,
  accountMaxDevices: 8,
  accountMaxSources: 200,
  registerRate: Object.freeze({ max: 5, windowMs: 60_000, dailyMax: 20 }),
  // Per account, for every Sync request; writes (everything but receive/download) are tighter.
  readRate: Object.freeze({ max: 240, windowMs: 60_000, dailyMax: 20_000 }),
  writeRate: Object.freeze({ max: 60, windowMs: 60_000, dailyMax: 3_000 }),
  // Uploads end with upload_too_slow when the first body byte takes over 5 s, the body
  // pauses for 30 s, or the whole body averages under 256 KiB/s (plus the 30 s allowance).
  // A failed upload (too slow or mismatched) blocks the account's uploads for 60 s.
  uploadFirstByteMs: 5_000,
  uploadIdleMs: 30_000,
  uploadMinBytesPerSecond: 262_144,
  uploadFailureCooldownMs: 60_000,
  // Dirty marks younger than this belong to requests that may still be running.
  markGraceMs: 300_000,
  // This many uploads in a row aborted after under uploadAbortLowBytes start a short cool-down.
  uploadAbortStreak: 3,
  uploadAbortLowBytes: 65_536,
  uploadAbortCooldownMs: 30_000,
  // ... within this window (a streak older than this starts over).
  uploadAbortWindowMs: 600_000,
  // An upload dirty mark is left alone this long (longer than any upload may run).
  uploadMarkGraceMs: 900_000,
  // A revoked scope keeps a minimal sync:false record this long for its recipient.
  revocationRetentionMs: 30 * 86_400_000,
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

// Waits for a buffered body chunk (upload_too_slow after ms). Keep it in the request
// so pipe forwards the bytes and EOF in order. detach() discards any remaining input
// so a failed body can still be answered (408/409) on this socket.
async function afterFirstChunk(request, ms) {
  // A destroyed request is an abort whether or not its body had fully arrived: the
  // client is gone and nothing should be stored or penalised as slow.
  const disconnected = () => request.destroyed || Boolean(request.socket?.destroyed);
  const earlyAbort = () => Object.assign(failure('upload_aborted'), { received: 0 });
  await new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      request.off('readable', onReadable);
      request.off('end', ready);
      request.off('error', onAbort);
      request.off('close', onClose);
    };
    const ready = () => { cleanup(); resolve(); };
    const onReadable = () => {
      if (request.readableLength > 0) ready();
    };
    // A disconnect before the first byte is an abort with nothing received.
    const onAbort = () => { cleanup(); reject(earlyAbort()); };
    const onClose = () => onAbort();
    const timer = setTimeout(() => { cleanup(); reject(failure('upload_too_slow')); }, ms);
    request.on('readable', onReadable);
    request.on('end', ready);
    request.on('error', onAbort);
    request.on('close', onClose);
    if (disconnected()) onAbort();
    else if (request.readableEnded) ready();
    else onReadable();
  });
  // The connection may have closed while the promise handed control back to us.
  if (disconnected()) throw earlyAbort();
  const body = new PassThrough();
  // The body can be destroyed before anything consumes it (a disconnect while the
  // caller is still preparing the write); without a listener that 'error' would be
  // unhandled and stop the process. The consumer sees the error through pipeline.
  body.on('error', () => {});
  // pipe() does not forward a client disconnect; without this the write would wait for
  // the idle timer while holding the slots.
  const aborted = () => { if (!request.readableEnded) body.destroy(failure('upload_aborted')); };
  const errored = () => body.destroy(failure('upload_aborted'));
  request.on('close', aborted);
  request.on('error', errored);
  if (request.readableEnded) body.end();
  else request.pipe(body);
  return { body, detach() {
    request.off('close', aborted);
    request.off('error', errored);
    request.unpipe(body);
    request.resume();
  } };
}

export function createSyncRoutes({ store, authority, sync, originals, limits = {}, clock = Date.now, log = () => {} }) {
  if (typeof store?.runTransaction !== 'function' || typeof authority?.recordSource !== 'function'
    || typeof sync?.approve !== 'function' || typeof originals?.write !== 'function') throw new TypeError('invalid_sync_routes');
  const settings = { ...defaultSyncLimits, ...limits };
  for (const name of ['maxUploadBytes', 'maxConcurrentUploads', 'accountMaxBytes', 'accountMaxScopes', 'accountMaxDevices',
    'accountMaxSources', 'uploadIdleMs', 'uploadMinBytesPerSecond', 'recentLoginSeconds', 'uploadFirstByteMs',
    'uploadFailureCooldownMs', 'revocationRetentionMs', 'uploadAbortStreak', 'uploadAbortLowBytes', 'uploadAbortCooldownMs',
    'uploadAbortWindowMs']) {
    if (!Number.isSafeInteger(settings[name]) || settings[name] <= 0) throw new TypeError('invalid_sync_routes');
  }
  for (const name of ['markGraceMs', 'uploadMarkGraceMs']) {
    if (!Number.isSafeInteger(settings[name]) || settings[name] < 0) throw new TypeError('invalid_sync_routes');
  }
  if (settings.maxUploadBytes > maxOriginalBytes) throw new TypeError('invalid_sync_routes');
  const registerLimiter = createRateLimiter({ ...settings.registerRate, clock });
  const readLimiter = createRateLimiter({ ...settings.readRate, clock });
  const writeLimiter = createRateLimiter({ ...settings.writeRate, clock });
  const uploads = createConcurrencyLimit(settings.maxConcurrentUploads);
  const accountUploads = new Set();
  const uploadCooldowns = new Map();
  const abortStreaks = new Map();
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

  // Dirty marks: one document per request, written before a mutation that may leave
  // files to delete and removed only after the deletion is done. Concurrent requests
  // never clear each other's marks; the reconciler leaves marks younger than markGraceMs.
  async function markDirty(mark) {
    const path = 'syncDirty/' + member('sync-dirty', randomUUID());
    await store.runTransaction(async (tx) => { tx.set(path, { ...mark, markedAtMs: clock() }); });
    return path;
  }
  async function clearDirty(path) {
    await store.runTransaction(async (tx) => { tx.delete(path); });
  }
  // For paths where a failed mark must not fail the request: logged, returns null.
  async function tryMark(mark) {
    try { return await markDirty(mark); }
    catch (error) {
      log({ event: 'sync_mark_failed', at: at(), kind: mark.kind, error: typeof error?.code === 'string' ? error.code : 'unknown' });
      return null;
    }
  }
  async function tryClear(path) {
    if (!path) return;
    try { await clearDirty(path); }
    catch (error) { log({ event: 'sync_mark_clear_failed', at: at(), error: typeof error?.code === 'string' ? error.code : 'unknown' }); }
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
    const keep = record && !record.deleted && record.version?.accessEpoch
      ? { rowRevision: record.version.rowRevision, contentRevision: record.version.contentRevision,
        sourceEpoch: record.version.accessEpoch } : null;
    await originals.retainSource({ ownerId, workspaceId, sourceId }, keep);
    // Cached only after the deletion succeeded, so a failed attempt is retried in the same run.
    versions.set(key, true);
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

  // A scope that is no longer synced and holds no stored original is reduced to a minimal
  // revocation record: sync:false with no sources, payload, original controls or bodies,
  // kept for revocationRetentionMs so the recipient's next receive still returns sync:false
  // (Core then clears its projection). Its effect binding is deleted and it stops counting
  // toward accountMaxScopes. Callers hold the account lock.
  async function releaseIfFinished(ownerId, workspaceId, scopeId) {
    const paths = workspacePaths(ownerId, workspaceId);
    const scope = member(workspaceId, scopeId);
    return store.runTransaction(async (tx) => {
      const record = await tx.get(paths('selectedSync', scopeId));
      const finished = record && record.sync === false && record.revokedAtMs === undefined
        && (record.sources ?? []).every((control) => !control.original || control.original.phase === 'removed');
      if (!finished) return false;
      const usage = { ...emptyUsage(), ...(await tx.get(accountPath(ownerId)) ?? {}) };
      // The reduction is an authority change, so the workspace sequence advances with it.
      const workspace = await tx.get(paths());
      const now = clock();
      if (Number.isSafeInteger(workspace?.sequence) && Number.isSafeInteger(workspace.sequence + 1)) {
        tx.set(paths(), { ...workspace, sequence: workspace.sequence + 1 });
      }
      tx.set(paths('selectedSync', scopeId), { scope: record.scope, payloadSha256: revokedPayloadSha256,
        consentEpoch: record.consentEpoch, approvedSequence: record.approvedSequence, sync: false, sources: [],
        effectId: null, commit: null, payloadJson: null, collectionDependencies: null, withdrawnExcerpts: [],
        deliveryCommit: null, deliverySha256: null, revokedAtMs: now, deleteAfterMs: now + settings.revocationRetentionMs });
      if (record.scope?.senderDeviceId && record.effectId) tx.delete(paths('selectedSyncEffects', [record.scope.senderDeviceId, record.effectId]));
      tx.set(accountPath(ownerId), { ...usage, scopes: usage.scopes.filter((item) => item !== scope) });
      return true;
    });
  }

  // Runs a scope mutation that may leave files behind: mark, mutate, delete, unmark.
  async function withScopeCleanup(account, workspaceId, scopeId, mutate) {
    const mark = await markDirty({ kind: 'scope', ownerId: account.ownerId, workspaceId, scopeId });
    const result = await mutate();
    const record = await store.runTransaction((tx) => tx.get(workspacePaths(account.ownerId, workspaceId)('selectedSync', scopeId)));
    const purged = record ? await purgeRecord(record) : [];
    await releaseIfFinished(account.ownerId, workspaceId, scopeId);
    await clearDirty(mark);
    return { ...result, purged };
  }

  async function reconcileScope(record, versions) {
    if (record.revokedAtMs !== undefined) return 0; // a revocation record holds no files
    const { ownerId, workspaceId, scopeId } = record.scope;
    for (const control of record.sources ?? []) await retainCurrent(ownerId, workspaceId, control.source.sourceId, versions);
    const purged = await purgeRecord(record);
    await withAccountLock(ownerId, () => releaseIfFinished(ownerId, workspaceId, scopeId));
    return purged.length;
  }

  async function issueSecret(tx, paths, deviceId) {
    const secret = randomBytes(32).toString('base64url');
    tx.set(paths('syncDeviceSecrets', deviceId), { secretSha256: sha256(secret) });
    return secret;
  }

  async function rotateSecret(account, command, secret) {
    const current = await verifySecret(account, command.workspaceId, command.deviceId, secret);
    // auth_time must be in the past (60 s skew allowed) and within recentLoginSeconds.
    const nowSec = clock() / 1000;
    const recent = Number.isSafeInteger(account.authTimeSec) && account.authTimeSec <= nowSec + 60
      && nowSec - account.authTimeSec <= settings.recentLoginSeconds;
    if (!current && !recent) throw failure('recent_login_required');
    const paths = workspacePaths(account.ownerId, command.workspaceId);
    const issued = await store.runTransaction(async (tx) => {
      const device = await tx.get(paths('syncDevices', command.deviceId));
      if (device?.ownerId !== account.ownerId) throw failure('authority_denied');
      return issueSecret(tx, paths, command.deviceId);
    });
    return { deviceId: command.deviceId, deviceSecret: issued };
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
      return withAccountLock(account.ownerId, () => rotateSecret(account, command, secret));
    },
    // Account-level recovery (Google sign-in and App Check, no device secret). The secret
    // is deleted first so the device can make no further request; then every scope it
    // sends or receives (two equality queries) is revoked and its files deleted; then the
    // device and its quota slot are removed. An audit line records the revocation.
    async sync_revoke_device(account, command) {
      return withAccountLock(account.ownerId, async () => {
        const paths = workspacePaths(account.ownerId, command.workspaceId);
        const known = await store.runTransaction(async (tx) => {
          const device = await tx.get(paths('syncDevices', command.deviceId));
          const credential = await tx.get(paths('syncDeviceSecrets', command.deviceId));
          if (device?.ownerId !== account.ownerId && !credential) return false;
          tx.delete(paths('syncDeviceSecrets', command.deviceId));
          return true;
        });
        if (!known) throw failure('authority_denied');
        const scopes = new Set();
        for (const field of ['senderDeviceId', 'recipientDeviceId']) {
          let after;
          for (;;) {
            const page = await store.findScopesByDevice(paths(), field, command.deviceId, 100, after);
            for (const path of page) {
              const record = await store.runTransaction((tx) => tx.get(path));
              if (record?.scope?.ownerId !== account.ownerId || record.revokedAtMs !== undefined
                || scopes.has(record.scope.scopeId)) continue;
              const { senderDeviceId, scopeId } = record.scope;
              await withScopeCleanup(account, command.workspaceId, scopeId, async () => {
                if (record.sync) await sync.revoke({ ownerId: account.ownerId, requesterId: senderDeviceId }, { workspaceId: command.workspaceId, scopeId });
                return {};
              });
              scopes.add(scopeId);
            }
            if (page.length < 100) break;
            after = page.at(-1);
          }
        }
        const slot = member(command.workspaceId, command.deviceId);
        await store.runTransaction(async (tx) => {
          const usage = { ...emptyUsage(), ...(await tx.get(accountPath(account.ownerId)) ?? {}) };
          // Deleted again: a secret recreated while the scopes were being revoked must not survive.
          tx.delete(paths('syncDeviceSecrets', command.deviceId));
          tx.delete(paths('syncDevices', command.deviceId));
          tx.set(accountPath(account.ownerId), { ...usage, devices: usage.devices.filter((item) => item !== slot) });
        });
        log({ event: 'sync_device_revoked', at: at(), account: sha256(JSON.stringify(['audit', account.ownerId])).slice(0, 16),
          device: sha256(JSON.stringify(['audit', command.workspaceId, command.deviceId])).slice(0, 16), scopes: scopes.size });
        return { revoked: true, scopes: [...scopes] };
      });
    },
    // Correction (new revision) or tombstone (deleted) of a source's metadata.
    // Files of any other source version, or all files on a tombstone, are deleted.
    // Sources count toward accountMaxSources for life (a tombstoned source keeps its
    // document and slot); a tombstone for a source that was never recorded is refused.
    async sync_record_source(account, command, secret) {
      const sourceId = command.source?.sourceId;
      if (!id(sourceId)) throw failure('invalid_request');
      return withAccountLock(account.ownerId, async () => {
        await registeredDevice(account, command.workspaceId, command.deviceId, secret);
        const slot = member(command.workspaceId, sourceId);
        const [usageRecord, existing] = await store.runTransaction(async (tx) =>
          [await tx.get(accountPath(account.ownerId)), await tx.get(workspacePaths(account.ownerId, command.workspaceId)('sources', sourceId))]);
        const usage = { ...emptyUsage(), ...(usageRecord ?? {}) };
        if (command.deleted && !existing) throw failure('invalid_request');
        const known = usage.sources.includes(slot);
        if (!known && usage.sources.length >= settings.accountMaxSources) throw failure('sync_quota_exceeded');
        const mark = await markDirty({ kind: 'source', ownerId: account.ownerId, workspaceId: command.workspaceId, sourceId });
        const result = await authority.recordSource(actorFor(account, command), { workspaceId: command.workspaceId,
          source: command.source, expectedRowRevision: command.expectedRowRevision, deleted: command.deleted });
        if (!known) await updateUsage(account.ownerId, (current) => ({ ...current, sources: [...new Set([...current.sources, slot])] }));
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
        // Check and reserve the slot in one transaction; release it if the approval fails.
        const reserved = await store.runTransaction(async (tx) => {
          const usage = { ...emptyUsage(), ...(await tx.get(accountPath(account.ownerId)) ?? {}) };
          if (usage.scopes.includes(scope)) return false;
          if (usage.scopes.length >= settings.accountMaxScopes) throw failure('sync_quota_exceeded');
          tx.set(accountPath(account.ownerId), { ...usage, scopes: [...usage.scopes, scope] });
          return true;
        });
        try {
          return await sync.approve(actorFor(account, command, true), scopeInput(command, {
            recipientDeviceId: command.recipientDeviceId, consentEpoch: command.consentEpoch,
            effectId: command.effectId, payloadJson: command.payloadJson }));
        } catch (error) {
          if (reserved) await updateUsage(account.ownerId, (current) => ({ ...current, scopes: current.scopes.filter((item) => item !== scope) }));
          throw error;
        }
      });
    },
    async sync_publish(account, command, secret) {
      await registeredDevice(account, command.workspaceId, command.deviceId, secret);
      return sync.publish(actorFor(account, command), scopeInput(command, { effectId: command.effectId, payloadJson: command.payloadJson }));
    },
    // A receive can move originals to purging (source changed). The mark is written
    // before the receive commits, and removed once the files are deleted (here, or by
    // the next reconcile).
    async sync_receive(account, command, secret) {
      if (!id(command.scopeId)) throw failure('invalid_request');
      const paths = await registeredDevice(account, command.workspaceId, command.deviceId, secret);
      // Only an existing scope this device receives gets a dirty mark.
      const existing = await store.runTransaction((tx) => tx.get(paths('selectedSync', command.scopeId)));
      if (existing?.scope?.ownerId !== account.ownerId || existing.scope.recipientDeviceId !== command.deviceId) {
        throw failure('authority_denied');
      }
      const mark = await markDirty({ kind: 'scope', ownerId: account.ownerId, workspaceId: command.workspaceId, scopeId: command.scopeId });
      const result = await sync.receive(actorFor(account, command), scopeInput(command));
      try {
        if (result.authority.sources.some((projection) => projection.original === 'purging')) {
          const record = await store.runTransaction((tx) => tx.get(workspacePaths(account.ownerId, command.workspaceId)('selectedSync', command.scopeId)));
          if (record) await reconcileScope(record, new Map());
        }
        await clearDirty(mark);
      } catch (error) {
        log({ event: 'sync_purge_deferred', at: at(), error: typeof error?.code === 'string' ? error.code : 'unknown' });
      }
      return result;
    },
    async sync_activate_original(account, command, secret) {
      await registeredDevice(account, command.workspaceId, command.deviceId, secret);
      return sync.activateOriginal(actorFor(account, command), scopeInput(command, { sourceId: command.sourceId }));
    },
    async sync_stop_original(account, command, secret) {
      await senderScope(account, command.workspaceId, command.deviceId, command.scopeId, secret);
      return withAccountLock(account.ownerId, () => withScopeCleanup(account, command.workspaceId, command.scopeId,
        () => sync.stopOriginal(actorFor(account, command), scopeInput(command, { sourceId: command.sourceId }))));
    },
    async sync_withdraw_excerpt(account, command, secret) {
      await senderScope(account, command.workspaceId, command.deviceId, command.scopeId, secret);
      return withAccountLock(account.ownerId, () => withScopeCleanup(account, command.workspaceId, command.scopeId,
        () => sync.withdrawExcerpt(actorFor(account, command), scopeInput(command, { sourceId: command.sourceId }))));
    },
    async sync_revoke(account, command, secret) {
      await senderScope(account, command.workspaceId, command.deviceId, command.scopeId, secret);
      return withAccountLock(account.ownerId, () => withScopeCleanup(account, command.workspaceId, command.scopeId,
        () => sync.revoke(actorFor(account, command), scopeInput(command))));
    },
    async sync_purge_originals(account, command, secret) {
      const record = await senderScope(account, command.workspaceId, command.deviceId, command.scopeId, secret);
      const purged = await purgeRecord(record);
      await withAccountLock(account.ownerId, () => releaseIfFinished(account.ownerId, command.workspaceId, command.scopeId));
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
    const grace = mark.kind === 'upload' ? settings.uploadMarkGraceMs : settings.markGraceMs;
    if (!(clock() - mark.markedAtMs >= grace)) return 0;
    let scanned = 0;
    if (mark.kind === 'source') {
      await retainCurrent(mark.ownerId, mark.workspaceId, mark.sourceId, versions);
    } else if (mark.kind === 'upload') {
      // A stored file whose upload was never recorded: remove it while the original is still pending.
      await withAccountLock(mark.ownerId, async () => {
        const record = await store.runTransaction((tx) => tx.get(workspacePaths(mark.ownerId, mark.workspaceId)('selectedSync', mark.scopeId)));
        const control = record?.sources?.find((item) => item.source?.sourceId === mark.sourceId);
        if (!control?.original || control.original.phase === 'pending') {
          await originals.removeScope({ ownerId: mark.ownerId, workspaceId: mark.workspaceId, sourceId: mark.sourceId, scopeId: mark.scopeId });
        }
      });
      scanned = 1;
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
    // Sender upload. The account holds one upload at a time and none during a cool-down
    // after a failed upload. The declared original (size, SHA-256, phase), the account
    // quota and the free-space floor are checked before the body is read. A global slot
    // is taken only after the first body byte arrives (within uploadFirstByteMs), so
    // header-only connections cannot hold it; the body must then keep the minimum rate.
    async upload(account, request) {
      const target = originalTarget(request.headers);
      const secret = request.headers['x-memoed-device-secret'];
      const length = Number(request.headers['content-length']);
      if (!/^application\/octet-stream$/iu.test(request.headers['content-type'] ?? '')) throw failure('invalid_content_type');
      if (!Number.isSafeInteger(length) || length <= 0 || length > settings.maxUploadBytes) throw failure('body_too_large');
      writeLimiter.take(account.ownerId);
      if ((uploadCooldowns.get(account.ownerId) ?? 0) > clock()) throw failure('rate_limited');
      if (accountUploads.has(account.ownerId)) throw failure('rate_limited');
      accountUploads.add(account.ownerId);
      let release;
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
        });
        // Free-space check and directories before the body, so nothing slow sits between the
        // first chunk and the pipeline that consumes it.
        await originals.prepare(location, { bytes: length });
        const { body, detach } = await afterFirstChunk(request, settings.uploadFirstByteMs);
        // Marked before any byte is stored, so a crash between storing and recording leaves
        // the file to the reconciler (which removes it only while the original is pending).
        const uploadMark = await tryMark({ kind: 'upload', ownerId: account.ownerId, workspaceId: target.workspaceId,
          scopeId: target.scopeId, sourceId: target.sourceId });
        try {
          release = uploads.try();
          await originals.write(location, body, { bytes: length, idleMs: settings.uploadIdleMs,
            minBytesPerSecond: settings.uploadMinBytesPerSecond, skipPrepare: true });
        } catch (error) {
          await tryClear(uploadMark); // a failed write leaves no file
          throw error;
        } finally {
          detach();
        }
        try {
          const recorded = await sync.recordUpload(actorFor(account, target), { workspaceId: target.workspaceId, scopeId: target.scopeId,
            sourceId: target.sourceId, sha256: target.sha256, bytes: length });
          await tryClear(uploadMark);
          abortStreaks.delete(account.ownerId);
          return recorded;
        } catch (error) {
          // Not recorded. Decided by the original's phase, not by whether the file existed:
          // a pending original has no recorded file, so whatever is stored for it goes; an
          // uploaded or active original keeps its (identical) recorded file.
          if (original.phase === 'pending') {
            try {
              await originals.remove(location);
              await tryClear(uploadMark);
            } catch {
              if (!uploadMark) await tryMark({ kind: 'upload', ownerId: account.ownerId, workspaceId: target.workspaceId,
                scopeId: target.scopeId, sourceId: target.sourceId });
            }
          } else await tryClear(uploadMark);
          throw error;
        }
      } catch (error) {
        if (error?.code === 'upload_aborted' && (error.received ?? 0) < settings.uploadAbortLowBytes) {
          // Disconnects are not penalised one by one, but a run of near-empty ones within
          // uploadAbortWindowMs is.
          const now = clock();
          const previous = abortStreaks.get(account.ownerId);
          const streak = previous && now - previous.firstAtMs <= settings.uploadAbortWindowMs
            ? { ...previous, count: previous.count + 1 } : { count: 1, firstAtMs: now };
          if (streak.count >= settings.uploadAbortStreak) {
            uploadCooldowns.set(account.ownerId, now + settings.uploadAbortCooldownMs);
            abortStreaks.delete(account.ownerId);
          } else abortStreaks.set(account.ownerId, streak);
        } else {
          // Any other outcome ends the streak.
          abortStreaks.delete(account.ownerId);
          if (error?.code === 'upload_too_slow' || error?.code === 'sync_original_mismatch') {
            uploadCooldowns.set(account.ownerId, clock() + settings.uploadFailureCooldownMs);
          }
        }
        for (const map of [uploadCooldowns, abortStreaks]) {
          while (map.size > 100_000) map.delete(map.keys().next().value);
        }
        throw error;
      } finally {
        // Releasing must never replace the upload's own error.
        try { release?.(); } catch (error) { log({ event: 'upload_slot_release_failed', at: at(), error: typeof error?.code === 'string' ? error.code : 'unknown' }); }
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
