import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { deleteApp as deleteAdminApp, initializeApp as initializeAdminApp } from 'firebase-admin/app';
import { getFirestore as getAdminFirestore } from 'firebase-admin/firestore';
import { deleteApp, initializeApp } from 'firebase/app';
import { connectFirestoreEmulator, doc, getDocFromServer, getFirestore, setDoc, terminate } from 'firebase/firestore';

import { createAuthority } from '../src/authority.mjs';
import { createFirestoreAuthorityStore } from '../src/firestore-store.mjs';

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
