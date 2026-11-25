// Regression tests for the 2026-11-25 server security review (I-1..I-7, M-1..M-9).
// Synthetic data only; no Google endpoint is called.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { createAndroidKeyAttestation, createAttestationStatusList, encodeAttestationChain, validAndroidApps }
  from '../src/android-attestation.mjs';
import { createAndroidQuestionVerifier, receiptBytes } from '../src/android-receipt.mjs';
import { createAuthority, workspacePaths } from '../src/authority.mjs';
import { readTlv } from '../src/der.mjs';
import { createRateLimiter, limitOwnerRoute } from '../src/limits.mjs';
import { createAuthorityHttpServer } from '../src/main.mjs';
import { retentionCollections, sweepRetention } from '../src/maintenance.mjs';
import { createOriginalStore } from '../src/original-store.mjs';
import { createAndroidDeviceEnrollment } from '../src/provisioning.mjs';
import { createSyncRoutes, syncWorkspaceId } from '../src/sync-routes.mjs';
import { createSelectedSync } from '../src/sync.mjs';
import { createAttestationAuthority, keyDescription, signatureKeyUsage } from './attestation-fixture.mjs';

const sha = (value) => createHash('sha256').update(value).digest('hex');
const base64 = (bytes) => Buffer.from(bytes).toString('base64url');
const ownerId = 'owner-synthetic';
const workspaceId = 'workspace-synthetic';
const signing = 'ab'.repeat(32);
const releaseApp = '1:111:android:abc123';
const debugApp = '1:111:android:def456';
const releaseOnly = [{ packageName: 'co.twoweeks.memoedagent', firebaseAppId: releaseApp, signingCertSha256: signing }];
const withDebug = [...releaseOnly,
  { packageName: 'co.twoweeks.memoedagent.debug', firebaseAppId: debugApp, signingCertSha256: 'cd'.repeat(32) }];

const directory = mkdtempSync(join(tmpdir(), 'memoed-review-'));
test.after(() => rmSync(directory, { recursive: true, force: true }));
let rootCounter = 0;
function freshRoot() {
  const root = join(directory, 'root-' + ++rootCounter);
  mkdirSync(root, { mode: 0o700 });
  return root;
}
function files(root) {
  const found = [];
  const walk = (dir) => { for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path); else found.push(path);
  } };
  walk(root);
  return found;
}

function memoryStore() {
  const records = new Map();
  return {
    records,
    runTransaction: (decide) => decide({ get: async (path) => structuredClone(records.get(path) ?? null),
      set: (path, value) => records.set(path, structuredClone(value)), delete: (path) => records.delete(path) }),
    async expiredRetention(collection, nowMs, limit) {
      return [...records.entries()].filter(([path, value]) => path.split('/').at(-2) === collection
        && Number.isSafeInteger(value?.deleteAfterMs) && value.deleteAfterMs <= nowMs).slice(0, limit).map(([path]) => path);
    },
    async listSelectedSync(limit, after) {
      return [...records.keys()].filter((path) => path.split('/').at(-2) === 'selectedSync').sort()
        .filter((path) => after === undefined || path > after).slice(0, limit);
    },
  };
}

// ---------------------------------------------------------------- Key Attestation (I-3, I-4, M-3, M-8)

async function attestationHarness({ apps = releaseOnly, allowDebugPackage, allowUnverifiedBoot, authorityOptions, log } = {}) {
  const store = memoryStore();
  const ca = createAttestationAuthority('Synthetic Attestation Root', authorityOptions);
  const attestation = createAndroidKeyAttestation({ store, apps, clock: () => 10_000, rootPems: [ca.rootPem],
    statusList: { revokedSerials: async () => new Set() }, allowDebugPackage, allowUnverifiedBoot, log });
  const device = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const spki = Buffer.from(await crypto.subtle.exportKey('spki', device.publicKey));
  let sessions = 0;
  async function candidate({ description = {}, firebaseAppId = releaseApp, chain = {} } = {}) {
    const sessionId = 'session-' + ++sessions;
    const { challenge } = await attestation.issueChallenge({ ownerId }, { operation: 'issue_android_enrollment_challenge',
      workspaceId, sessionId });
    const proof = ca.chain({ devicePublicKey: spki, ...chain, description: keyDescription({ challenge: Buffer.from(challenge, 'base64url'),
      signingDigests: [signing], ...description }) });
    return { ownerId, workspaceId, sessionId, firebaseAppId, publicKey: base64(spki), enrollmentProof: encodeAttestationChain(proof) };
  }
  return { store, attestation, candidate, device, spki };
}

test('I-3 Key Attestation requires a locked bootloader and Verified boot unless explicitly relaxed', async () => {
  const strict = await attestationHarness();
  const approved = await strict.attestation.verifyEnrollment(await strict.candidate());
  assert.equal(approved.attestation.verifiedBootState, 'verified');
  assert.equal(approved.attestation.deviceLocked, true);
  for (const [rootOfTrust, reason] of [
    [{ locked: false, state: 0 }, 'root_of_trust'], [{ locked: true, state: 1 }, 'root_of_trust'],
    [{ locked: true, state: 2 }, 'root_of_trust'], [{ locked: true, state: 3 }, 'root_of_trust'], [null, 'root_of_trust'],
  ]) {
    await assert.rejects(strict.attestation.verifyEnrollment(await strict.candidate({ description: { rootOfTrust } })),
      { code: 'provisioning_denied', reason }, JSON.stringify(rootOfTrust));
  }
  const relaxed = await attestationHarness({ allowUnverifiedBoot: true });
  const unlocked = await relaxed.attestation.verifyEnrollment(await relaxed.candidate({ description: { rootOfTrust: { locked: false, state: 2 } } }));
  assert.deepEqual([unlocked.attestation.deviceLocked, unlocked.attestation.verifiedBootState], [false, 'unverified']);
  await assert.rejects(relaxed.attestation.verifyEnrollment(await relaxed.candidate({ description: { rootOfTrust: { locked: true, state: 3 } } })),
    { reason: 'root_of_trust' });
  await assert.rejects(relaxed.attestation.verifyEnrollment(await relaxed.candidate({ description: { rootOfTrust: null } })),
    { reason: 'root_of_trust' });
});

test('I-4 the debug package is refused unless explicitly allowed', async () => {
  assert.equal(validAndroidApps(withDebug), false);
  assert.equal(validAndroidApps(withDebug, { allowDebugPackage: true }), true);
  assert.equal(validAndroidApps(releaseOnly), true);
  assert.throws(() => createAndroidKeyAttestation({ store: memoryStore(), apps: withDebug,
    statusList: { revokedSerials: async () => new Set() } }), { message: 'invalid_android_attestation' });
  const allowed = await attestationHarness({ apps: withDebug, allowDebugPackage: true });
  const debug = await allowed.attestation.verifyEnrollment(await allowed.candidate({ firebaseAppId: debugApp,
    description: { packageName: 'co.twoweeks.memoedagent.debug', signingDigests: ['cd'.repeat(32)] } }));
  assert.equal(debug.attestation.packageName, 'co.twoweeks.memoedagent.debug');
});

test('M-3 chain structure: CA intermediates with keyCertSign and path length, a non-CA leaf, extension only on the leaf', async () => {
  const cases = [
    [{ authorityOptions: { intermediateCa: false } }, {}, 'chain_ca'],
    [{ authorityOptions: { intermediateKeyUsage: signatureKeyUsage } }, {}, 'chain_key_usage'],
    [{ authorityOptions: { intermediatePathLen: 0, extraIntermediate: true } }, {}, 'chain_path_length'],
    [{ authorityOptions: { intermediateExtension: Buffer.from('3000', 'hex') } }, {}, 'extension_position'],
    [{}, { leafCa: true }, 'leaf_ca'],
    [{}, { duplicateExtension: true }, 'duplicate_extension'],
  ];
  for (const [options, chain, reason] of cases) {
    const h = await attestationHarness(options);
    await assert.rejects(h.attestation.verifyEnrollment(await h.candidate({ chain })), { code: 'provisioning_denied', reason }, reason);
  }
  const deep = await attestationHarness({ authorityOptions: { intermediatePathLen: 1, extraIntermediate: true } });
  assert.equal((await deep.attestation.verifyEnrollment(await deep.candidate())).attestation.securityLevel, 'trusted_environment');
});

test('M-8 attestation application ID with several packages is refused', async () => {
  const h = await attestationHarness();
  await assert.rejects(h.attestation.verifyEnrollment(await h.candidate({ description: {
    packageName: ['co.twoweeks.memoedagent', 'co.example.shared'] } })), { reason: 'package' });
});

test('M-8 the DER reader refuses malicious encodings', () => {
  for (const hex of [
    '3080', // indefinite length
    '30850000000001', // length field longer than 4 bytes
    '300500', // length beyond the buffer
    '3081050102030405', // long form for a short length
    '1f8080808001', // tag number with too many continuation bytes
    '1f8001', // non-minimal tag number
    '30', // truncated header
  ]) {
    assert.throws(() => readTlv(Buffer.from(hex, 'hex')), { code: 'invalid_der' }, hex);
  }
});

test('M-4 a failed status list refresh is logged', async () => {
  const events = [];
  const list = createAttestationStatusList({ fetchImpl: async () => { throw new Error('offline'); }, log: (event) => events.push(event) });
  await assert.rejects(list.revokedSerials(), { reason: 'status_list_unavailable' });
  assert.equal(events[0].event, 'attestation_status_refresh_failed');
  assert.equal(typeof events[0].at, 'string');
});

// ---------------------------------------------------------------- Android receipts (M-8)

test('M-8 a receipt observed exactly 30 s before admission is accepted and 30.001 s is refused', async () => {
  const store = memoryStore();
  const paths = workspacePaths(ownerId, workspaceId);
  const device = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  store.records.set(paths('androidDeviceSessions', 'session'), { requesterId: 'device', generation: 1, revoked: false,
    firebaseAppId: releaseApp, publicKey: base64(await crypto.subtle.exportKey('spki', device.publicKey)),
    attestation: { securityLevel: 'trusted_environment', packageName: 'co.twoweeks.memoedagent' } });
  store.records.set(paths('androidQuestionScopes', 'run'), { requesterSessionId: 'session', generation: 1,
    scopeDigest: 'd'.repeat(64), pttAudioSha256: 'a'.repeat(64) });
  const verifier = createAndroidQuestionVerifier({ store, apps: releaseOnly, clock: () => 100_000 });
  const binding = { ownerId, workspaceId, requesterId: 'device', requesterSessionId: 'session', generation: 1, runId: 'run',
    scopeDigest: 'd'.repeat(64), effectId: 'e', effectSha256: 'b'.repeat(64), kind: 'measure_input', admittedAtMs: 90_000,
    deadlineMs: 120_000, bindingSha256: 'c'.repeat(64) };
  async function receipt(observedAtMs) {
    const signed = { ownerId, workspaceId, requesterSessionId: 'session', generation: 1, runId: 'run', scopeDigest: binding.scopeDigest,
      effectId: 'e', effectSha256: binding.effectSha256, kind: 'measure_input', inputSha256: 'a'.repeat(64), outcome: 'input_measured',
      observedAtMs };
    const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, device.privateKey, receiptBytes(signed));
    return base64(Buffer.from(JSON.stringify({ ...signed, signature: base64(signature) })));
  }
  const edge = await receipt(60_000);
  assert.equal((await verifier.readObservation({ ...binding, receiptSha256: sha(edge) }, edge)).kind, 'measure_input');
  const early = await receipt(59_999);
  assert.equal(await verifier.readObservation({ ...binding, receiptSha256: sha(early) }, early), null);
});

// ---------------------------------------------------------------- Limits (I-2)

test('I-2 owner rate limits cap challenges and device registrations per window and per day', async () => {
  let now = 0;
  const limiter = createRateLimiter({ max: 2, windowMs: 60_000, dailyMax: 3, clock: () => now });
  const route = limitOwnerRoute(limiter, async () => 'issued');
  assert.equal(await route({ ownerId: 'a' }, {}), 'issued');
  assert.equal(await route({ ownerId: 'a' }, {}), 'issued');
  await assert.rejects(route({ ownerId: 'a' }, {}), { code: 'rate_limited' });
  assert.equal(await route({ ownerId: 'b' }, {}), 'issued');
  now = 61_000;
  assert.equal(await route({ ownerId: 'a' }, {}), 'issued');
  now = 130_000;
  await assert.rejects(route({ ownerId: 'a' }, {}), { code: 'rate_limited' }, 'daily cap');
  now = 86_400_000 + 1;
  assert.equal(await route({ ownerId: 'a' }, {}), 'issued');
});

// ---------------------------------------------------------------- Sync service harness

const bytes = Buffer.from('synthetic original bytes', 'utf8');
const source = { sourceId: 's', version: { rowRevision: 1, contentRevision: 1, sourceEpoch: 1 } };
const registered = { sourceId: 's', rowRevision: 1, contentRevision: 1, accessEpoch: 1, tombstoneGeneration: 1, contentDigest: sha(bytes) };
const payload = (scope = source, original = bytes) => JSON.stringify({ schemaVersion: 1, policyVersion: 'memoed-transfer@1', ownerId,
  purpose: 'sync', sources: [scope], collections: [], excerpts: [], originals: [{ source: scope, originalSha256: sha(original),
    bytes: original.length, prepared: { sha256: sha(original), bytes: original.length, mime: 'text/plain', metadataPolicy: 'memoed-export@1' } }] });

async function syncService({ limits = {}, statfs, log, root = freshRoot() } = {}) {
  const store = memoryStore();
  const authority = createAuthority({ store, policies: [], clock: () => 25 });
  const originals = await createOriginalStore({ root, minFreeBytes: limits.minFreeBytes ?? 0, statfsImpl: statfs });
  const sync = createSelectedSync({ store, clock: () => 25 });
  const routes = createSyncRoutes({ store, authority, sync, originals, limits, clock: () => 25 });
  const server = createAuthorityHttpServer({ authority: { execute() { throw new Error('unexpected'); } },
    authenticate() { throw new Error('unexpected'); }, log,
    sync: { routes, async authenticateAccount({ authorization, appCheckToken }) {
      if (appCheckToken !== 'app-check' || authorization !== 'Bearer google') {
        throw Object.assign(new Error('authentication_required'), { code: 'authentication_required' });
      }
      return { ownerId };
    } } });
  const origin = await server.listen();
  const secrets = new Map();
  const auth = { authorization: 'Bearer google', 'x-firebase-appcheck': 'app-check' };
  const secretHeader = (deviceId) => secrets.has(deviceId) ? { 'x-memoed-device-secret': secrets.get(deviceId) } : {};
  async function call(operation, deviceId, fields = {}, headers = {}) {
    const response = await fetch(origin + '/v0/sync', { method: 'POST', headers: { ...auth, ...secretHeader(deviceId),
      'content-type': 'application/json', ...headers }, body: JSON.stringify({ operation, workspaceId, deviceId, ...fields }) });
    const body = await response.json();
    if (operation === 'sync_register_device' && body.result?.deviceSecret) secrets.set(deviceId, body.result.deviceSecret);
    return { status: response.status, body };
  }
  const originalHeaders = (deviceId, scopeId = 'selection', original = bytes) => ({ ...auth, ...secretHeader(deviceId),
    'x-memoed-workspace': workspaceId, 'x-memoed-device': deviceId, 'x-memoed-scope': scopeId, 'x-memoed-source': 's',
    'x-memoed-sha256': sha(original) });
  async function upload(deviceId, body = bytes, scopeId = 'selection') {
    const response = await fetch(origin + '/v0/sync-original', { method: 'POST', body, duplex: 'half',
      headers: { ...originalHeaders(deviceId, scopeId), 'content-type': 'application/octet-stream', 'content-length': String(bytes.length) } });
    return { status: response.status, body: await response.json() };
  }
  async function prepare(scopeId = 'selection', original = bytes) {
    for (const device of ['sender', 'recipient']) if (!secrets.has(device)) assert.equal((await call('sync_register_device', device)).status, 200);
    if (!store.records.has(workspacePaths(ownerId, syncWorkspaceId(workspaceId))('sources', 's'))) {
      assert.equal((await call('sync_record_source', 'sender', { source: registered, expectedRowRevision: 0, deleted: false })).status, 200);
    }
    const approved = await call('sync_approve', 'sender', { scopeId, recipientDeviceId: 'recipient', consentEpoch: 1,
      effectId: scopeId + ':dispatch', payloadJson: payload(source, original), explicitRequest: true });
    if (approved.status !== 200) return approved;
    assert.equal((await call('sync_publish', 'sender', { scopeId, effectId: scopeId + ':dispatch', payloadJson: payload(source, original) })).status, 200);
    return approved;
  }
  return { store, root, origin, routes, sync, authority, originals, call, upload, prepare, originalHeaders, secrets,
    close: () => server.close() };
}

// ---------------------------------------------------------------- I-1 / M-8 download abort

test('I-1 an aborted download destroys the source stream', async () => {
  let destroyed = false;
  const stream = new Readable({ read() { setTimeout(() => this.push(Buffer.alloc(16_384)), 5); },
    destroy(error, callback) { destroyed = true; callback(error); } });
  const server = createAuthorityHttpServer({ authority: { execute() {} }, authenticate() {},
    sync: { authenticateAccount: async () => ({ ownerId }), routes: { execute() {}, upload() {},
      download: async () => ({ size: 100 * 1024 * 1024, stream, sha256: 'a'.repeat(64), mime: 'text/plain' }) } } });
  const origin = await server.listen();
  try {
    const controller = new AbortController();
    const response = await fetch(origin + '/v0/sync-original', { signal: controller.signal });
    const reader = response.body.getReader();
    await reader.read();
    controller.abort();
    const deadline = Date.now() + 3_000;
    while (!destroyed && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(destroyed, true);
  } finally { await server.close(); }
});

// ---------------------------------------------------------------- I-2 storage limits

test('I-2 uploads stop below the free-space floor, past the account byte quota and above the concurrency cap', async () => {
  const low = await syncService({ limits: { minFreeBytes: 1_000_000 }, statfs: async () => ({ bavail: 10, bsize: 4096 }) });
  try {
    await low.prepare();
    assert.deepEqual((await low.upload('sender')).body, { error: 'sync_storage_unavailable' });
    assert.equal(files(low.root).length, 0);
  } finally { await low.close(); }

  const quota = await syncService({ limits: { accountMaxBytes: bytes.length + 4 } });
  try {
    await quota.prepare('one');
    assert.equal((await quota.upload('sender', bytes, 'one')).status, 200);
    await quota.prepare('two');
    assert.deepEqual((await quota.upload('sender', bytes, 'two')).body, { error: 'sync_quota_exceeded' });
  } finally { await quota.close(); }

  const busy = await syncService({ limits: { maxConcurrentUploads: 1 } });
  try {
    await busy.prepare();
    let release;
    const slow = new ReadableStream({ start(controller) { controller.enqueue(bytes.subarray(0, 4)); release = () => {
      controller.enqueue(bytes.subarray(4)); controller.close(); }; } });
    const first = fetch(busy.origin + '/v0/sync-original', { method: 'POST', body: slow, duplex: 'half',
      headers: { ...busy.originalHeaders('sender'), 'content-type': 'application/octet-stream', 'content-length': String(bytes.length) } });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual((await busy.upload('sender')).body, { error: 'rate_limited' });
    release();
    assert.equal((await first).status, 200);
  } finally { await busy.close(); }

  const capped = await syncService({ limits: { maxUploadBytes: bytes.length - 1 } });
  try {
    await capped.prepare();
    assert.deepEqual((await capped.upload('sender')).body, { error: 'body_too_large' });
  } finally { await capped.close(); }
});

test('I-2 accounts are capped in devices, scopes and registration rate', async () => {
  const s = await syncService({ limits: { accountMaxDevices: 2, accountMaxScopes: 1, registerRate: { max: 10, windowMs: 60_000, dailyMax: 100 } } });
  try {
    await s.prepare('one');
    assert.deepEqual((await s.call('sync_register_device', 'third')).body, { error: 'sync_quota_exceeded' });
    const second = await s.prepare('two');
    assert.deepEqual(second.body, { error: 'sync_quota_exceeded' });
    // Re-approving the existing scope is not a new scope.
    assert.equal((await s.call('sync_approve', 'sender', { scopeId: 'one', recipientDeviceId: 'recipient', consentEpoch: 1,
      effectId: 'one:dispatch', payloadJson: payload(), explicitRequest: true })).status, 200);
  } finally { await s.close(); }
  const rated = await syncService({ limits: { registerRate: { max: 2, windowMs: 60_000, dailyMax: 100 } } });
  try {
    assert.equal((await rated.call('sync_register_device', 'a')).status, 200);
    assert.equal((await rated.call('sync_register_device', 'b')).status, 200);
    assert.deepEqual((await rated.call('sync_register_device', 'c')).body, { error: 'rate_limited' });
  } finally { await rated.close(); }
});

// ---------------------------------------------------------------- I-5 reconciler, temp cleanup

test('I-5 the reconciler finishes deletions interrupted after a correction, a tombstone or a revoke', async () => {
  const s = await syncService();
  try {
    await s.prepare();
    await s.upload('sender');
    await s.call('sync_activate_original', 'sender', { scopeId: 'selection', sourceId: 's' });
    assert.equal(files(s.root).length, 1);
    const actor = { ownerId, requesterId: 'sender' };
    const ns = syncWorkspaceId(workspaceId);
    // Correction committed, then the process died before deleting files.
    await s.authority.recordSource(actor, { workspaceId: ns, expectedRowRevision: 1, deleted: false,
      source: { ...registered, rowRevision: 2, contentRevision: 2, contentDigest: sha('corrected') } });
    assert.equal(files(s.root).length, 1);
    await s.routes.reconcile();
    assert.equal(files(s.root).length, 0);
    assert.equal((await s.call('sync_receive', 'recipient', { scopeId: 'selection' })).body.result.authority.sources[0].original, 'purging');
    await s.routes.reconcile();
    assert.equal((await s.call('sync_receive', 'recipient', { scopeId: 'selection' })).body.result.authority.sources[0].original, 'removed');
  } finally { await s.close(); }

  const revoked = await syncService();
  try {
    await revoked.prepare();
    await revoked.upload('sender');
    // Revoke committed without the purge step.
    await revoked.sync.revoke({ ownerId, requesterId: 'sender' }, { workspaceId: syncWorkspaceId(workspaceId), scopeId: 'selection' });
    assert.equal(files(revoked.root).length, 1);
    await revoked.routes.reconcile();
    assert.equal(files(revoked.root).length, 0);
    const record = revoked.store.records.get(workspacePaths(ownerId, syncWorkspaceId(workspaceId))('selectedSync', 'selection'));
    assert.equal(record.sources[0].original.phase, 'removed');
  } finally { await revoked.close(); }

  const tombstone = await syncService();
  try {
    await tombstone.prepare();
    await tombstone.upload('sender');
    await tombstone.authority.recordSource({ ownerId, requesterId: 'sender' }, { workspaceId: syncWorkspaceId(workspaceId),
      expectedRowRevision: 1, deleted: true, source: { ...registered, rowRevision: 2, accessEpoch: 2, tombstoneGeneration: 2 } });
    await tombstone.routes.reconcile();
    assert.equal(files(tombstone.root).length, 0);
  } finally { await tombstone.close(); }
});

test('I-5 / M-8 stale upload temporaries are removed at start and an interrupted upload leaves none', async () => {
  const root = freshRoot();
  const stale = join(root, 'a'.repeat(64));
  mkdirSync(stale, { recursive: true });
  writeFileSync(join(stale, '.upload-old'), 'x');
  writeFileSync(join(stale, '.upload-new'), 'x');
  const old = new Date(Date.now() - 2 * 60 * 60_000);
  utimesSync(join(stale, '.upload-old'), old, old);
  const originals = await createOriginalStore({ root });
  assert.equal(await originals.cleanTemporary(60 * 60_000), 1);
  assert.deepEqual(readdirSync(stale), ['.upload-new']);
  rmSync(stale, { recursive: true });

  const target = { ownerId, workspaceId, sourceId: 's', scopeId: 'scope', version: source.version, sha256: sha(bytes) };
  const broken = new Readable({ read() { this.push(bytes.subarray(0, 4)); this.destroy(new Error('aborted')); } });
  await assert.rejects(originals.write(target, broken, { bytes: bytes.length }));
  assert.equal(files(root).length, 0);
});

// ---------------------------------------------------------------- I-6 retention sweep

test('I-6 the retention sweep deletes only documents past deleteAfterMs in the listed collections', async () => {
  const store = memoryStore();
  const paths = workspacePaths(ownerId, workspaceId);
  store.records.set(paths('deviceNonces', 'old'), { deleteAfterMs: 10 });
  store.records.set(paths('deviceNonces', 'new'), { deleteAfterMs: 1_000 });
  store.records.set(paths('androidQuestionScopes', 'old'), { deleteAfterMs: 10 });
  store.records.set(paths('scopes', 'kept'), { deleteAfterMs: 10 });
  assert.ok(retentionCollections.includes('deviceNonces') && !retentionCollections.includes('scopes'));
  const removed = await sweepRetention(store, () => 500);
  assert.equal(removed, 2);
  assert.deepEqual([...store.records.keys()].sort(), [paths('deviceNonces', 'new'), paths('scopes', 'kept')].sort());
});

// ---------------------------------------------------------------- I-7 namespace and device secret

test('I-7 Sync uses its own namespace and requires the server-issued device secret', async () => {
  const s = await syncService();
  try {
    await s.prepare();
    const authorityPrefix = workspacePaths(ownerId, workspaceId)() + '/';
    assert.equal([...s.store.records.keys()].some((path) => path.startsWith(authorityPrefix)), false);
    assert.equal(syncWorkspaceId(workspaceId), 'sync:' + workspaceId);
    assert.deepEqual((await s.call('sync_register_device', 'sender')).body, { error: 'device_exists' });
    const secret = s.secrets.get('recipient');
    s.secrets.delete('recipient');
    assert.deepEqual((await s.call('sync_receive', 'recipient', { scopeId: 'selection' })).body, { error: 'authority_denied' });
    assert.deepEqual((await s.call('sync_receive', 'recipient', { scopeId: 'selection' },
      { 'x-memoed-device-secret': randomBytes(32).toString('base64url') })).body, { error: 'authority_denied' });
    // The sender's secret does not let a client act as the recipient.
    assert.deepEqual((await s.call('sync_receive', 'recipient', { scopeId: 'selection' },
      { 'x-memoed-device-secret': s.secrets.get('sender') })).body, { error: 'authority_denied' });
    s.secrets.set('recipient', secret);
    assert.equal((await s.call('sync_receive', 'recipient', { scopeId: 'selection' })).status, 200);
    s.secrets.set('sender', 'x'.repeat(43));
    assert.deepEqual((await s.upload('sender')).body, { error: 'authority_denied' });
  } finally { await s.close(); }
});

// ---------------------------------------------------------------- M-1, M-5, M-8, M-9 HTTP

test('M-1 / M-8 / M-9 Sync authenticates before parsing, limits JSON bodies and names the methods it allows', async () => {
  const events = [];
  const s = await syncService({ log: (event) => events.push(event) });
  try {
    const unauthenticated = await fetch(s.origin + '/v0/sync', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' });
    assert.equal(unauthenticated.status, 401);
    await unauthenticated.json();
    const large = await fetch(s.origin + '/v0/sync', { method: 'POST', headers: { authorization: 'Bearer google',
      'x-firebase-appcheck': 'app-check', 'content-type': 'application/json' }, body: JSON.stringify({ pad: 'x'.repeat(400_000) }) });
    assert.equal(large.status, 413);
    await large.json();
    const put = await fetch(s.origin + '/v0/sync-original', { method: 'PUT' });
    assert.equal(put.status, 405);
    assert.equal(put.headers.get('allow'), 'GET, POST');
    await put.json();
    const request = events.find((event) => event.event === 'request' && event.status === 401);
    assert.equal(request.path, '/v0/sync');
    assert.equal(request.error, 'authentication_required');
    assert.equal(typeof request.at, 'string');
    assert.equal(JSON.stringify(events).includes('Bearer'), false);
    assert.equal(JSON.stringify(events).includes('app-check'), false);
  } finally { await s.close(); }
});
