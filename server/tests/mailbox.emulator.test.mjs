import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { deleteApp as deleteAdmin, initializeApp as initializeAdmin } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { deleteApp, initializeApp } from 'firebase/app';
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from 'firebase/auth';

import { workspacePaths } from '../src/authority.mjs';
import { proofBytes } from '../src/device-proof.mjs';
import { createFirestoreAuthorityStore } from '../src/firestore-store.mjs';
import { createDemoAuthorityService } from '../src/main.mjs';
import { purgeMailboxes } from '../src/mailbox.mjs';
import { base64, digest, encryptedSample, p256, policy, setupMailbox, signatureAlgorithm } from './mailbox-fixture.mjs';

const projectId = process.env.GCLOUD_PROJECT;
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
assert.match(projectId ?? '', /^demo-[a-z0-9-]+$/u);
assert.match(authHost ?? '', /^127\.0\.0\.1:\d+$/u);
assert.match(process.env.FIRESTORE_EMULATOR_HOST ?? '', /^127\.0\.0\.1:\d+$/u);

async function inService(run) {
  const start = Date.now();
  let now = start;
  const clock = () => now;
  const signer = await crypto.subtle.generateKey(p256, false, ['sign', 'verify']);
  const keyId = randomUUID();
  const options = { projectId, policies: [policy], clock, verifyAppCheck: (value) => value === 'synthetic-app-check',
    relay: { signer: { keyId, privateKey: signer.privateKey }, keys: new Map([[keyId, signer.publicKey]]),
      verifyConfirmation: ({ confirmation, fingerprint }) => confirmation === fingerprint } };
  const services = [];
  const apps = [];
  const admin = initializeAdmin({ projectId }, randomUUID());
  const database = getFirestore(admin);
  try {
    for (let index = 0; index < 2; index++) services.push(await createDemoAuthorityService(options));
    const origins = await Promise.all(services.map((service) => service.listen()));
    async function user() {
      const id = randomUUID();
      const app = initializeApp({ apiKey: 'demo-only', projectId }, id);
      apps.push(app);
      const auth = getAuth(app);
      connectAuthEmulator(auth, 'http://' + authHost, { disableWarnings: true });
      return (await createUserWithEmailAndPassword(auth, id + '@example.test', 'SyntheticOnly-12345')).user;
    }
    const owner = await user();
    async function send(origin, body, authorization, proof, path = '/v0/authority') {
      const response = await fetch(origin + path, { method: 'POST', body, headers: {
        'content-type': 'application/json', 'x-firebase-appcheck': 'synthetic-app-check',
        authorization: 'Bearer ' + authorization, ...(proof ? { 'x-memoed-requester-proof': proof } : {}),
      } });
      const payload = await response.json();
      assert.equal(response.headers.get('cache-control'), 'no-store');
      if (!response.ok) throw Object.assign(new Error(payload.error), { status: response.status });
      return payload.result;
    }
    async function call(command, actor, endpoint = 0) {
      const origin = origins[endpoint];
      const token = await owner.getIdToken();
      const body = JSON.stringify(command);
      let proof;
      if (actor) {
        const { workspaceId } = command;
        const { role, sessionId } = actor;
        const challenge = await send(origin, JSON.stringify({ operation: 'issue_device_challenge', workspaceId, role, sessionId }), token);
        const claim = { ...challenge, ownerId: owner.uid, workspaceId, role, sessionId, bodySha256: digest(body), explicitRequest: role === 'requester' };
        const signature = base64(await crypto.subtle.sign(signatureAlgorithm, actor.key, proofBytes(claim)));
        proof = base64(JSON.stringify({ ...claim, signature }));
      }
      return send(origin, body, token, proof);
    }
    const fixture = await setupMailbox(call, start, !!process.env.MEMOED_DOTNET_MAILBOX_TEST);
    const { workspaceId, sessionId } = fixture.companion;
    const slot = database.doc(workspacePaths(owner.uid, workspaceId)('relayMailbox', sessionId));
    await run({ ...fixture, slot, database, clock, start, at: (value) => { now = value; },
      async native(command) {
        const child = spawn(process.env.MEMOED_DOTNET_HOST, [process.env.MEMOED_DOTNET_MAILBOX_TEST, '--relay-probe'],
          { stdio: ['pipe', 'pipe', 'ignore'] });
        const closed = new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('close', resolve);
          child.stdin.once('error', reject);
        });
        const payload = { endpoint: origins[0] + '/v0/authority', owner: owner.uid, workspace: workspaceId,
          session: fixture.request.sessionId, command, auth: await owner.getIdToken(),
          syntheticPkcs8: base64(await crypto.subtle.exportKey('pkcs8', fixture.request.key)) };
        child.stdin.end(JSON.stringify(payload));
        let result = '';
        for await (const chunk of child.stdout) result += chunk;
        assert.equal(await closed, 0);
        return JSON.parse(result);
      },
      other: (command, actor = fixture.request) => call({ workspaceId, ...command }, actor, 1),
      wrongUrl: async (canary) => send(origins[0], '{}', await owner.getIdToken(), null, '/v0/authority?secret=' + canary),
    });
  } finally {
    await Promise.all(services.map((service) => service.close()));
    await Promise.all(apps.map(deleteApp));
    await database.terminate();
    await deleteAdmin(admin);
  }
}

test('two demo Auth HTTP services race to admit and accept one encrypted mailbox', async () => {
  await inService(async ({ invoke, other, companion, capability, slot, wrongUrl, start }) => {
    const nonce = capability.nonce;
    const request = await encryptedSample('request-canary-secret');
    const result = await encryptedSample('result-canary-secret');
    const post = { operation: 'mailbox_post', capability, envelope: request.envelope };
    await assert.rejects(wrongUrl('synthetic-canary'), { status: 404, message: 'route_not_found' });
    assert.deepEqual(await invoke(post), { state: 'queued', expiresAtMs: start + 300_000 });
    const persisted = (await slot.get()).data();
    assert.deepEqual(persisted.envelope, request.envelope);
    for (const value of ['request-canary-secret', request.key, result.key]) assert.equal(JSON.stringify(persisted).includes(value), false);
    assert.deepEqual(await invoke({ operation: 'mailbox_peek' }, companion), { state: 'queued', capability, envelope: request.envelope });
    const admit = { operation: 'mailbox_admit', nonce };
    const accepted = await Promise.all([invoke(admit, companion), other(admit, companion)]);
    assert.equal(accepted.filter((entry) => entry.dispatch).length, 1);
    assert.equal((await slot.get()).data().envelope, undefined);
    assert.deepEqual(await other({ operation: 'mailbox_return', nonce, envelope: result.envelope }, companion), { state: 'ready' });
    const take = { operation: 'mailbox_accept', nonce };
    const results = await Promise.all([invoke(take), other(take)]);
    assert.deepEqual(results.filter((entry) => entry.state === 'accepted'), [{ state: 'accepted', envelope: result.envelope }]);
    assert.equal((await slot.get()).exists, false);
    assert.deepEqual(await invoke(post), { state: 'closed' });
  });
});

test('demo Firestore cancellation removes the document under a late return race', async () => {
  await inService(async ({ invoke, other, companion, capability, slot }) => {
    const nonce = capability.nonce;
    const { envelope } = await encryptedSample('cancel-canary-secret');
    await invoke({ operation: 'mailbox_post', capability, envelope });
    assert.equal((await invoke({ operation: 'mailbox_admit', nonce }, companion)).dispatch, true);
    await Promise.all([invoke({ operation: 'mailbox_cancel', nonce }), other({ operation: 'mailbox_return', nonce, envelope }, companion)]);
    assert.equal((await slot.get()).exists, false);
    assert.deepEqual(await other({ operation: 'mailbox_return', nonce, envelope }, companion), { state: 'closed' });
  });
});

test('demo Firestore expiry sweeps an unpolled encrypted result', async () => {
  await inService(async ({ invoke, companion, capability, slot, database, clock, start, at }) => {
    const nonce = capability.nonce;
    const { envelope } = await encryptedSample('expiry-canary-secret');
    await invoke({ operation: 'mailbox_post', capability, envelope });
    assert.equal((await invoke({ operation: 'mailbox_admit', nonce }, companion)).dispatch, true);
    at(start + 299_999);
    assert.deepEqual(await invoke({ operation: 'mailbox_return', nonce, envelope }, companion), { state: 'ready' });
    // Test files share one emulator project and run in parallel. This sweep's clock is five minutes ahead, so the
    // project-wide query would also return other files' live mailboxes; purge only this workspace's candidates.
    const shared = createFirestoreAuthorityStore(database);
    const workspace = slot.path.slice(0, slot.path.indexOf('/relayMailbox/') + 1);
    const store = { ...shared, async expiredMailboxes(nowMs, limit) {
      return (await shared.expiredMailboxes(nowMs, 1_000)).filter((path) => path.startsWith(workspace)).slice(0, limit);
    } };
    assert.equal(await purgeMailboxes(store, clock), 0);
    at(start + 300_000);
    await purgeMailboxes(store, clock);
    assert.equal((await slot.get()).exists, false);
    assert.deepEqual(await invoke({ operation: 'mailbox_accept', nonce }), { state: 'closed' });
  });
});

if (process.env.MEMOED_DOTNET_MAILBOX_TEST) {
  test('the .NET requester authenticates its mailbox upload with the provisioned device key', async () => {
    await inService(async ({ native, invoke, companion, capability, slot }) => {
      const { envelope } = await encryptedSample('native transport canary');
      const queued = await native({ operation: 'mailbox_post', capability, envelope });
      assert.equal(queued.state, 'queued');
      assert.deepEqual(await invoke({ operation: 'mailbox_peek' }, companion), { state: 'queued', capability, envelope });
      assert.equal((await native({ operation: 'mailbox_cancel', nonce: capability.nonce })).state, 'closed');
      assert.equal((await slot.get()).exists, false);
    });
  });
}
