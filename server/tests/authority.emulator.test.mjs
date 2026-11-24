import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { deleteApp as deleteAdminApp, initializeApp as initializeAdminApp } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { getFirestore as getAdminFirestore } from 'firebase-admin/firestore';
import { deleteApp, initializeApp } from 'firebase/app';
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from 'firebase/auth';
import { connectFirestoreEmulator, doc, getDocFromServer, getFirestore, setDoc, terminate } from 'firebase/firestore';

import { createAuthority, workspacePaths } from '../src/authority.mjs';
import { createAuthorityHttpServer, createDemoAuthorityService } from '../src/main.mjs';
import { createFirestoreAuthorityStore } from '../src/firestore-store.mjs';
import { androidTextPolicies, androidVoicePolicies, asrOnlyVoiceRun, planOnlyRun } from './android-text-fixture.mjs';

const endpoint = process.env.FIRESTORE_EMULATOR_HOST;
const projectId = process.env.GCLOUD_PROJECT;
assert.match(endpoint ?? '', /^127\.0\.0\.1:\d+$/u, 'a loopback Firestore Emulator is required');
assert.match(projectId ?? '', /^demo-[a-z0-9-]+$/u, 'only demo projects may be tested');

const owner = { ownerId: 'owner-a', requesterId: 'device-a' };
const peer = { ownerId: 'owner-a', requesterId: 'device-b' };
const stranger = { ownerId: 'owner-b', requesterId: 'device-b' };
const scopeDigest = '1'.repeat(64);
const policyDigest = '2'.repeat(64);
const payloadSha256 = '3'.repeat(64);
const policies = [{
  id: 'plan-v1', digest: policyDigest, workflow: 'text_goal', task: 'plan',
  attempts: 1, cloudAttempts: 1,
}];

async function inWorkspace(run) {
  const workspaceId = randomUUID();
  const apps = ['a', 'b'].map((suffix) => initializeAdminApp({ projectId }, workspaceId + suffix));
  const databases = apps.map((app) => getAdminFirestore(app));
  const execute = databases.map((db) => {
    const authority = createAuthority({ store: createFirestoreAuthorityStore(db), policies, clock: () => 1_000 });
    return (actor, command) => authority.execute(actor, { ...command, workspaceId });
  });
  try {
    return await run({ workspaceId, databases, execute });
  } finally {
    await Promise.all(databases.map((db) => db.terminate()));
    await Promise.all(apps.map(deleteAdminApp));
  }
}

function scope(scopeId) {
  return { operation: 'register_scope', scopeId, scopeDigest, sourceRevision: 1, sourceVersions: [],
    cloudAi: true, sync: false, share: false, policyIds: ['plan-v1'] };
}

function lease(scopeId, runId) {
  return { operation: 'acquire_lease', goalId: 'goal-a', scopeId, runId,
    requestKey: 'explicit-' + runId, workflow: 'text_goal', deadlineMs: 61_000 };
}

function reservation(workspaceId, version) {
  return {
    operation: 'reserve', idempotencyKey: 'reserve-a', coreReservationId: 'run-a:7',
    policyId: 'plan-v1', attempts: 1, cloudAttempts: 1, permitExpiresAtMs: 60_000, sourceVersions: [],
    binding: {
      workspaceId, scopeId: 'scope-a', requestKey: 'explicit-run-a', requesterId: 'device-a',
      runId: 'run-a', effectId: 'run-a:7', stepIndex: 0, leaseGeneration: 1, scopeDigest, epoch: 1,
      sourceRevision: 1, serverSequence: version, payloadSha256, policyDigest, deadlineMs: 61_000,
    },
  };
}

function claim(permit) {
  return {
    operation: 'claim_dispatch', idempotencyKey: 'claim-a', scopeId: 'scope-a', runId: 'run-a',
    reservationId: permit.reservationId, receiptId: permit.receiptId, effectId: 'run-a:8',
    effectSha256: '4'.repeat(64), payloadSha256, policyDigest,
  };
}

test('concurrent Firebase Admin clients can commit only one authority lease for the same Goal', async () => {
  await inWorkspace(async ({ execute: [first, second] }) => {
    await first(owner, scope('scope-a'));
    await second(peer, scope('scope-b'));
    const leases = await Promise.allSettled([
      first(owner, lease('scope-a', 'run-a')),
      second(peer, lease('scope-b', 'run-b')),
    ]);
    assert.equal(leases.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(leases.find((result) => result.status === 'rejected').reason.code, 'lease_conflict');
    await assert.rejects(second(stranger, { operation: 'snapshot', scopeId: 'scope-a' }), { code: 'authority_denied' });
  });
});

test('Firestore commits a stable reservation receipt and at most one first dispatch claim', async () => {
  await inWorkspace(async ({ workspaceId, execute: [first, second] }) => {
    const authority = await first(owner, scope('scope-a'));
    await first(owner, lease('scope-a', 'run-a'));
    const command = reservation(workspaceId, authority.serverSequence);
    const [left, right] = await Promise.all([first(owner, command), second(owner, command)]);
    assert.deepEqual(left, right);
    const duplicateClaims = await Promise.all([first(owner, claim(left)), second(owner, claim(right))]);
    assert.equal(duplicateClaims.filter((result) => result.dispatch).length, 1);
    const revoke = { operation: 'revoke', scopeId: 'scope-a', idempotencyKey: 'revoke-a' };
    await second(owner, revoke);
    const replay = await first(owner, claim(left));
    assert.equal(replay.dispatch, false);
  });
});

test('client SDK cannot read or write authority documents through the Firestore Rules', async () => {
  await inWorkspace(async ({ databases: [admin] }) => {
    const path = 'authorities/' + randomUUID();
    await admin.doc(path).set({ sequence: 1 });
    const app = initializeApp({ projectId, apiKey: 'demo-local-only' }, randomUUID());
    const database = getFirestore(app);
    const [host, port] = endpoint.split(':');
    connectFirestoreEmulator(database, host, Number(port), {
      mockUserToken: { sub: owner.ownerId, user_id: owner.ownerId },
    });
    try {
      const record = doc(database, path);
      await assert.rejects(getDocFromServer(record), { code: 'permission-denied' });
      await assert.rejects(setDoc(record, { sequence: 2 }), { code: 'permission-denied' });
      assert.equal((await admin.doc(path).get()).get('sequence'), 1);
    } finally {
      await terminate(database);
      await deleteApp(app);
    }
  });
});

test('revocation and dispatch serialize before network execution', async () => {
  await inWorkspace(async ({ workspaceId, execute: [first, second] }) => {
    const authority = await first(owner, scope('scope-a'));
    await first(owner, lease('scope-a', 'run-a'));
    const permit = await first(owner, reservation(workspaceId, authority.serverSequence));
    const [revocation, dispatch] = await Promise.allSettled([
      first(owner, { operation: 'revoke', scopeId: 'scope-a', idempotencyKey: 'revoke-a' }),
      second(owner, claim(permit)),
    ]);
    assert.equal(revocation.status, 'fulfilled');
    if (dispatch.status === 'rejected') {
      assert.equal(dispatch.reason.code, 'stale_authority');
      return;
    }
    assert.equal(dispatch.value.dispatch, true);
    const released = await second(owner, {
      operation: 'release', idempotencyKey: 'release-a', scopeId: 'scope-a', runId: 'run-a',
      reservationId: permit.reservationId, receiptId: permit.receiptId, disposition: 'verified_unused',
    });
    assert.deepEqual(released, { status: 'unknown_consumption', refunded: 0 });
    assert.equal((await first(owner, claim(permit))).dispatch, false);
  });
});

test('a failed authority decision leaves neither a partial record nor committed output', async () => {
  await inWorkspace(async ({ databases: [admin] }) => {
    const path = 'authorities/' + randomUUID();
    const store = createFirestoreAuthorityStore(admin);
    await assert.rejects(store.runTransaction(async (transaction) => {
      assert.equal(await transaction.get(path), null);
      transaction.set(path, { sequence: 1 });
      throw new Error('synthetic decision rejected');
    }), { message: 'synthetic decision rejected' });
    assert.equal((await admin.doc(path).get()).exists, false);
  });
});

test('the real SDK reevaluates authority after a fault injected between decision and commit', async () => {
  await inWorkspace(async ({ workspaceId, databases: [admin], execute: [first] }) => {
    const scopeSnapshot = await first(owner, scope('scope-a'));
    await first(owner, lease('scope-a', 'run-a'));
    const store = createFirestoreAuthorityStore(admin);
    let now = 1_000;
    let attempts = 0;
    const authority = createAuthority({
      policies,
      clock: () => now,
      store: {
        runTransaction(decide) {
          return store.runTransaction(async (transaction) => {
            attempts += 1;
            const permit = await decide(transaction);
            if (attempts === 1) {
              now = 61_000;
              // SDK retry stimulus only. The underlying store is the running emulator.
              throw Object.assign(new Error('synthetic aborted transaction'), { code: 10 });
            }
            return permit;
          });
        },
      },
    });
    const command = { ...reservation(workspaceId, scopeSnapshot.serverSequence), workspaceId };
    await assert.rejects(authority.execute(owner, command), { code: 'expired' });
    assert.equal(attempts, 2);
    const committed = await admin.collectionGroup('reservations')
      .where('permit.binding.workspaceId', '==', workspaceId).get();
    assert.equal(committed.empty, true);
  });
});

const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
assert.match(authHost ?? '', /^127\.0\.0\.1:\d+$/u);

const workspaceId = 'workspace-fixture';
const scopeId = 'scope-fixture';
const policy = { id: 'plan-v1', digest: '2'.repeat(64), workflow: 'text_goal', task: 'plan', attempts: 1, cloudAttempts: 1 };
const register = { operation: 'register_scope', workspaceId, scopeId, scopeDigest: '1'.repeat(64),
  sourceRevision: 1, sourceVersions: [], cloudAi: true, sync: false, share: false, policyIds: ['plan-v1'] };
const snapshot = { operation: 'snapshot', workspaceId, scopeId };

async function withServer(run, { clock = Date.now, checkDevice = () => true } = {}) {
  const suffix = randomUUID();
  const adminApp = initializeAdminApp({ projectId }, 'admin-' + suffix);
  const auth = getAdminAuth(adminApp);
  const verifyDevice = async ({ proof, ownerId, bodySha256 }) => {
    const devices = new Map([
      [`fixture-proof-${ownerId}`, 'demo-device'],
      [`fixture-proof-${ownerId}-peer`, 'peer-device'],
    ]);
    if (!devices.has(proof) || !/^[0-9a-f]{64}$/u.test(bodySha256)) return null;
    return await checkDevice({ bodySha256, ownerId }) ? { requesterId: devices.get(proof), explicitRequest: false } : null;
  };
  const verifyAppCheck = async (token) => token === 'test-app-check';
  const server = await createDemoAuthorityService({
    projectId, authEmulatorHost: authHost, verifyDevice, verifyAppCheck, clock, policies: [policy],
  });
  const clients = [];
  try {
    const origin = await server.listen();
    const newIdentity = async () => {
      const id = randomUUID();
      const app = initializeApp({ projectId, apiKey: 'demo-only' }, 'client-' + id);
      clients.push(app);
      const auth = getAuth(app);
      connectAuthEmulator(auth, 'http://' + authHost, { disableWarnings: true });
      const { user } = await createUserWithEmailAndPassword(auth, id + '@example.test', 'SyntheticOnly-12345');
      return { token: await user.getIdToken(), uid: user.uid };
    };
    const post = (command, identity, overrides = {}) => {
      const { path = '/v0/authority', appCheck = 'test-app-check', deviceProof = identity && 'fixture-proof-' + identity.uid, body, method = 'POST' } = overrides;
      return fetch(origin + path, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(identity ? { authorization: 'Bearer ' + identity.token } : {}),
          ...(appCheck ? { 'x-firebase-appcheck': appCheck } : {}),
          ...(deviceProof ? { 'x-memoed-requester-proof': deviceProof } : {}),
        },
        body: method === 'POST' ? (body ?? JSON.stringify(command)) : undefined,
      });
    };
    await run({
      newIdentity, post, origin,
      disableIdentity: (identity) => auth.updateUser(identity.uid, { disabled: true }),
    });
  } finally {
    await server.close();
    await Promise.all(clients.map(deleteApp));
    await deleteAdminApp(adminApp);
  }
}

test('emulator service rejects non-demo projects, missing verifiers and non-loopback configuration', async () => {
  const options = { projectId, authEmulatorHost: authHost, policies: [policy], verifyDevice() {}, verifyAppCheck() {} };
  for (const override of [
    { projectId: 'production-fixture' },
    { authEmulatorHost: 'example.test:9099' },
    { firestoreEmulatorHost: 'example.test:8080' },
    { verifyAppCheck: undefined },
  ]) {
    await assert.rejects(createDemoAuthorityService({ ...options, ...override }), { code: 'invalid_emulator_config' });
  }
});

test('loopback authority uses verified Firebase UID and refuses a cross-account snapshot', async () => {
  await withServer(async ({ newIdentity, post, origin }) => {
    assert.equal(new URL(origin).hostname, '127.0.0.1');
    const [owner, other] = await Promise.all([newIdentity(), newIdentity()]);
    const created = await post(register, owner);
    assert.equal(created.status, 200);
    assert.equal((await created.json()).result.ownerId, owner.uid);
    const denied = await post(snapshot, other);
    assert.equal(denied.status, 403);
    assert.deepEqual(await denied.json(), { error: 'authority_denied' });
    const impersonation = await post({ ...snapshot, ownerId: owner.uid }, other);
    assert.equal(impersonation.status, 400);
    await impersonation.json();
  });
});

test('missing authorization and missing or wrong App Check and requester proof fail before registration', async () => {
  await withServer(async ({ newIdentity, post }) => {
    const identity = await newIdentity();
    const anonymous = await post(register);
    assert.equal(anonymous.status, 401);
    await anonymous.json();
    for (const overrides of [
      { appCheck: '' }, { appCheck: 'invalid-app-check' }, { deviceProof: '' }, { deviceProof: 'other-device' },
    ]) {
      const response = await post(register, identity, overrides);
      assert.equal(response.status, 403);
      await response.json();
    }
    const unchanged = await post(snapshot, identity);
    assert.equal(unchanged.status, 403);
    await unchanged.json();
  });
});

test('a valid emulator token past the authority clock expiry returns a bounded 401', async () => {
  await withServer(async ({ newIdentity, post }) => {
    const identity = await newIdentity();
    const response = await post(register, identity);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: 'authentication_required' });
  }, { clock: () => Date.now() + 2 * 60 * 60 * 1000 });
});

test('method, route and body size guards reject before using identity', async () => {
  await withServer(async ({ post }) => {
    for (const [attributes, status] of [
      [{ method: 'GET' }, 405],
      [{ path: '/v0/authority?scope=unexpected' }, 404],
      [{ body: JSON.stringify({ padding: 'x'.repeat(70_000) }) }, 413],
      [{ body: 'invalid fixture JSON' }, 400],
    ]) {
      const response = await post(register, undefined, attributes);
      assert.equal(response.status, status);
      await response.json();
    }
  });
});

test('unexpected storage errors do not escape through the HTTP response', async () => {
  const server = createAuthorityHttpServer({
    authenticate: async () => ({ ownerId: 'owner-fixture', requesterId: 'device-fixture' }),
    authority: { execute() {
      throw Object.assign(new Error('synthetic storage error'), { statusCode: 503, code: 'storage_fixture' });
    } },
  });
  try {
    const origin = await server.listen();
    const response = await fetch(origin + '/v0/authority', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(snapshot),
    });
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: 'internal_error' });
  } finally {
    await server.close();
  }
});

test('the Auth Emulator denies an issued token after the account is disabled', async () => {
  await withServer(async ({ newIdentity, disableIdentity, post }) => {
    const identity = await newIdentity();
    const registered = await post(register, identity);
    assert.equal(registered.status, 200);
    await registered.json();
    await disableIdentity(identity);
    const response = await post(snapshot, identity);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: 'authentication_required' });
  });
});

test('the authenticator rejects a token that expires while requester proof is verified', async () => {
  let offset = 0;
  await withServer(async ({ newIdentity, post }) => {
    const identity = await newIdentity();
    const response = await post(register, identity);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: 'authentication_required' });
  }, {
    clock: () => Date.now() + offset,
    checkDevice: () => { offset = 2 * 60 * 60 * 1000; return true; },
  });
});

test('requester proof receives the exact HTTP body digest', async () => {
  const body = JSON.stringify(register, null, 2);
  const digest = createHash('sha256').update(body).digest('hex');
  await withServer(async ({ newIdentity, post }) => {
    const identity = await newIdentity();
    const rejected = await post(register, identity);
    assert.equal(rejected.status, 403);
    await rejected.json();
    const accepted = await post(register, identity, { body });
    assert.equal(accepted.status, 200);
    await accepted.json();
  }, { checkDevice: ({ bodySha256 }) => bodySha256 === digest });
});

test('a different verified device under the same UID cannot read or revoke the registered scope', async () => {
  await withServer(async ({ newIdentity, post }) => {
    const identity = await newIdentity();
    const registered = await post(register, identity);
    assert.equal(registered.status, 200);
    await registered.json();
    const peer = { deviceProof: 'fixture-proof-' + identity.uid + '-peer' };
    for (const command of [snapshot, { ...snapshot, operation: 'revoke', idempotencyKey: 'peer-call' }]) {
      const response = await post(command, identity, peer);
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), { error: 'authority_denied' });
    }
    const unchanged = await post(snapshot, identity);
    assert.equal(unchanged.status, 200);
    assert.equal((await unchanged.json()).result.cloudAi, true);
  });
});

test('closing during startup waits for the loopback socket to close', async () => {
  const server = createAuthorityHttpServer({ authority: { execute() {} }, authenticate() {} });
  const starting = server.listen();
  try {
    await server.close();
    const origin = await starting;
    await assert.rejects(fetch(origin, { signal: AbortSignal.timeout(1000) }),
      (error) => error.cause?.code === 'ECONNREFUSED');
  } finally {
    await server.close();
  }
});

test('demo Firestore restores an Android typed run after its deadline only when every opened step is reconciled', async () => {
  const workspaceId = randomUUID();
  const app = initializeAdminApp({ projectId }, 'android-text-' + workspaceId);
  const db = getAdminFirestore(app);
  try {
    const actor = { ownerId: 'owner-android', workspaceId, requesterSessionId: 'android-session', requesterId: 'android-device',
      generation: 1, role: 'android_requester', explicitRequest: true };
    await db.doc(workspacePaths(actor.ownerId, workspaceId)('androidDeviceSessions', actor.requesterSessionId))
      .set({ requesterId: actor.requesterId, generation: 1, revoked: false });
    let now = 1_000;
    const authority = createAuthority({ store: createFirestoreAuthorityStore(db), policies: androidTextPolicies, clock: () => now });
    const settled = await planOnlyRun({ authority, actor, workspaceId, runId: 'plan-reconciled', now: () => now });
    const open = await planOnlyRun({ authority, actor, workspaceId, runId: 'plan-claimed', now: () => now, reconcile: false });
    await assert.rejects(authority.execute(actor, settled.read), { code: 'authority_denied' });
    now = settled.deadlineMs;
    assert.equal((await authority.execute(actor, settled.read)).cloudAi, true);
    await assert.rejects(authority.execute(actor, open.read), { code: 'authority_denied' });
  } finally {
    await db.terminate();
    await deleteAdminApp(app);
  }
});

test('demo Firestore keeps a voice run and a typed run with a measured unsettled step closed after the deadline', async () => {
  const workspaceId = randomUUID();
  const app = initializeAdminApp({ projectId }, 'android-deadline-' + workspaceId);
  const db = getAdminFirestore(app);
  try {
    const actor = { ownerId: 'owner-android', workspaceId, requesterSessionId: 'android-session', requesterId: 'android-device',
      generation: 1, role: 'android_requester', explicitRequest: true };
    const paths = workspacePaths(actor.ownerId, workspaceId);
    await db.doc(paths('androidDeviceSessions', actor.requesterSessionId))
      .set({ requesterId: actor.requesterId, generation: 1, revoked: false });
    let now = 1_000;
    const authority = createAuthority({ store: createFirestoreAuthorityStore(db),
      policies: [...androidTextPolicies, ...androidVoicePolicies], clock: () => now });
    // Observation evidence ids are global, so these runs do not reuse another test's run ids.
    const [planRun, explainRun, voiceRun] = ['plan', 'explain', 'voice'].map((name) => 'deadline-' + name + '-' + workspaceId);
    const settled = await planOnlyRun({ authority, actor, workspaceId, runId: planRun, now: () => now });
    const measured = await planOnlyRun({ authority, actor, workspaceId, runId: explainRun, now: () => now,
      measureExplanation: true });
    const voice = await asrOnlyVoiceRun({ authority, actor, workspaceId, runId: voiceRun, now: () => now });
    now = settled.deadlineMs;
    assert.equal((await authority.execute(actor, settled.read)).cloudAi, true);
    await assert.rejects(authority.execute(actor, measured.read), { code: 'authority_denied' });
    await assert.rejects(authority.execute(actor, voice.read), { code: 'authority_denied' });
    for (const runId of [explainRun, voiceRun]) {
      assert.equal((await db.doc(paths('runs', runId)).get()).data().complete, false, runId);
    }
  } finally {
    await db.terminate();
    await deleteAdminApp(app);
  }
});
