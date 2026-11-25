// Account-based Sync over HTTP on demo Firebase: Auth emulator Google sign-in,
// demo Firestore, and the on-disk original store.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deleteApp, initializeApp } from 'firebase/app';
import { GoogleAuthProvider, connectAuthEmulator, createUserWithEmailAndPassword, getAuth, signInWithCredential } from 'firebase/auth';

import { createDemoAuthorityService } from '../src/main.mjs';

const projectId = process.env.GCLOUD_PROJECT;
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
assert.match(projectId ?? '', /^demo-[a-z0-9-]+$/u);
assert.match(authHost ?? '', /^127\.0\.0\.1:\d+$/u);
const sha = (value) => createHash('sha256').update(value).digest('hex');

function files(root) {
  const found = [];
  const walk = (dir) => { for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path); else found.push(path);
  } };
  walk(root);
  return found;
}

test('a Google account syncs a selected original between its devices and a tombstone deletes the stored file', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memoed-sync-emulator-'));
  const originalsRoot = join(root, 'originals');
  mkdirSync(originalsRoot, { mode: 0o700 });
  const app = initializeApp({ projectId, apiKey: 'demo-only' }, 'sync-' + randomUUID());
  let service;
  try {
    const auth = getAuth(app);
    connectAuthEmulator(auth, 'http://' + authHost, { disableWarnings: true });
    const google = await signInWithCredential(auth, GoogleAuthProvider.credential(JSON.stringify({
      sub: 'synthetic-' + randomUUID(), email: 'sync-synthetic@example.test', email_verified: true })));
    const googleToken = await google.user.getIdToken();
    const ownerId = google.user.uid;
    const password = await createUserWithEmailAndPassword(auth, randomUUID() + '@example.test', 'SyntheticOnly-12345');
    const passwordToken = await password.user.getIdToken();

    service = await createDemoAuthorityService({ projectId, authEmulatorHost: authHost, policies: [],
      verifyDevice: () => null, verifyAppCheck: (token) => token === 'synthetic-app-check', syncOriginalsRoot: originalsRoot });
    const origin = await service.listen();
    const workspaceId = 'workspace-' + randomUUID();
    const headers = (token = googleToken) => ({ authorization: 'Bearer ' + token, 'x-firebase-appcheck': 'synthetic-app-check' });
    const secrets = new Map();
    const secret = (deviceId) => secrets.has(deviceId) ? { 'x-memoed-device-secret': secrets.get(deviceId) } : {};
    const call = async (operation, deviceId, fields = {}, token) => {
      const response = await fetch(origin + '/v0/sync', { method: 'POST', headers: { ...headers(token), ...secret(deviceId),
        'content-type': 'application/json' }, body: JSON.stringify({ operation, workspaceId, deviceId, ...fields }) });
      const body = await response.json();
      if (operation === 'sync_register_device' && body.result?.deviceSecret) secrets.set(deviceId, body.result.deviceSecret);
      return { status: response.status, body };
    };
    const bytes = Buffer.from('합성 원본 동기화', 'utf8');
    const original = { 'x-memoed-workspace': workspaceId, 'x-memoed-scope': 'selection', 'x-memoed-source': 's',
      'x-memoed-sha256': sha(bytes) };
    const source = { sourceId: 's', version: { rowRevision: 1, contentRevision: 1, sourceEpoch: 1 } };
    const payloadJson = JSON.stringify({ schemaVersion: 1, policyVersion: 'memoed-transfer@1', ownerId, purpose: 'sync',
      sources: [source], collections: [], excerpts: [], originals: [{ source, originalSha256: sha(bytes), bytes: bytes.length,
        prepared: { sha256: sha(bytes), bytes: bytes.length, mime: 'text/plain', metadataPolicy: 'memoed-export@1' } }] });

    assert.deepEqual(await call('sync_register_device', 'phone', {}, passwordToken), { status: 403, body: { error: 'account_required' } });
    const noAppCheck = await fetch(origin + '/v0/sync', { method: 'POST', headers: { authorization: 'Bearer ' + googleToken,
      'content-type': 'application/json' }, body: JSON.stringify({ operation: 'sync_register_device', workspaceId, deviceId: 'phone' }) });
    assert.equal(noAppCheck.status, 403);
    await noAppCheck.json();

    for (const device of ['phone', 'chrome']) assert.equal((await call('sync_register_device', device)).status, 200);
    assert.equal((await call('sync_record_source', 'phone', { source: { sourceId: 's', rowRevision: 1, contentRevision: 1,
      accessEpoch: 1, tombstoneGeneration: 1, contentDigest: sha(bytes) }, expectedRowRevision: 0, deleted: false })).status, 200);
    assert.equal((await call('sync_approve', 'phone', { scopeId: 'selection', recipientDeviceId: 'chrome', consentEpoch: 1,
      effectId: 'run1:dispatch', payloadJson, explicitRequest: true })).status, 200);
    assert.equal((await call('sync_publish', 'phone', { scopeId: 'selection', effectId: 'run1:dispatch', payloadJson })).status, 200);
    const uploaded = await fetch(origin + '/v0/sync-original', { method: 'POST', body: bytes,
      headers: { ...headers(), ...original, ...secret('phone'), 'x-memoed-device': 'phone', 'content-type': 'application/octet-stream' } });
    assert.deepEqual(await uploaded.json(), { result: { phase: 'uploaded' } });
    assert.equal((await call('sync_activate_original', 'phone', { scopeId: 'selection', sourceId: 's' })).status, 200);
    const downloaded = await fetch(origin + '/v0/sync-original', { headers: { ...headers(), ...original, ...secret('chrome'), 'x-memoed-device': 'chrome' } });
    assert.equal(downloaded.status, 200);
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes);
    const passwordDownload = await fetch(origin + '/v0/sync-original', { headers: { ...headers(passwordToken), ...original,
      'x-memoed-device': 'chrome' } });
    assert.equal(passwordDownload.status, 403);
    await passwordDownload.json();
    assert.equal(files(originalsRoot).length, 1);

    assert.equal((await call('sync_record_source', 'phone', { source: { sourceId: 's', rowRevision: 2, contentRevision: 1,
      accessEpoch: 2, tombstoneGeneration: 2, contentDigest: sha(bytes) }, expectedRowRevision: 1, deleted: true })).status, 200);
    assert.equal(files(originalsRoot).length, 0);
    const after = await call('sync_receive', 'chrome', { scopeId: 'selection' });
    assert.equal(after.body.result.authority.sources[0].status, 'deleted');
    assert.equal(after.body.result.publication, null);
    assert.deepEqual((await call('sync_purge_originals', 'phone', { scopeId: 'selection' })).body, { result: { purged: ['s'] } });
    const gone = await fetch(origin + '/v0/sync-original', { headers: { ...headers(), ...original, ...secret('chrome'), 'x-memoed-device': 'chrome' } });
    assert.equal(gone.status, 404);
    await gone.json();
  } finally {
    await service?.close();
    await deleteApp(app);
    rmSync(root, { recursive: true, force: true });
  }
});
