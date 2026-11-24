import assert from 'node:assert/strict';
import test from 'node:test';

import { createAuthority } from '../src/authority.mjs';
import { createMailboxRoutes, purgeMailboxes } from '../src/mailbox.mjs';
import { createProvisioning } from '../src/provisioning.mjs';
import { createCapabilityRelay } from '../src/relay.mjs';

import { encryptedSample, p256, policy, setupMailbox } from './mailbox-fixture.mjs';

async function harness() {
  const records = new Map();
  let tail = Promise.resolve();
  const store = {
    runTransaction(decide) {
      const work = tail.then(async () => {
        const writes = new Map();
        const result = await decide({ get: async (path) => structuredClone(records.get(path) ?? null),
          set: (path, data) => writes.set(path, structuredClone(data)), delete: (path) => writes.set(path, null) });
        for (const [path, value] of writes) value === null ? records.delete(path) : records.set(path, value);
        return result;
      });
      tail = work.catch(() => {});
      return work;
    },
    async expiredMailboxes(now) {
      return [...records].filter(([path, value]) => path.includes('/relayMailbox/') && value.expiresAtMs <= now).map(([path]) => path);
    },
  };
  let now = 1000;
  const clock = () => now;
  const ownerId = 'synthetic-owner';
  const signer = await crypto.subtle.generateKey(p256, false, ['sign', 'verify']);
  const keys = new Map([['server', signer.publicKey]]);
  const authority = createAuthority({ store, policies: [policy], clock });
  await authority.allowRelaySigner('server');
  const relay = createCapabilityRelay({ authority, signer: { keyId: 'server', privateKey: signer.privateKey }, keys, clock });
  const routes = createMailboxRoutes({ store, keys, clock, readAuthority: authority.readMailboxAuthority });
  const provisioning = createProvisioning({ store, clock, verifyConfirmation: ({ confirmation, fingerprint }) => confirmation === fingerprint });
  const bind = async (command, actor) => {
    const authenticated = { ownerId, explicitRequest: true, ...actor, key: undefined };
    if (command.operation === 'begin_provisioning') return provisioning.begin(authenticated, command.selection);
    if (command.operation === 'confirm_provisioning') return provisioning.confirm(authenticated, command.proof);
    if (command.operation === 'issue_capability') return { capability: await relay.issue(authenticated, { workspaceId: command.workspaceId, ...command.claim }) };
    if (command.operation === 'consume_capability') return relay.consume(authenticated, command.workspaceId, command.capability);
    if (routes.has(command.operation)) return routes.get(command.operation).execute(authenticated, command);
    return authority.execute(authenticated, command);
  };
  return { ...await setupMailbox(bind), records, store, authority, clock, setTime: (value) => { now = value; } };
}

test('ciphertext only, paired role admission once, and single destructive result acceptance', async () => {
  const { invoke, capability, companion, records } = await harness();
  const request = await encryptedSample('synthetic-sensitive-request');
  const result = await encryptedSample('synthetic-sensitive-result');
  const post = { operation: 'mailbox_post', capability, envelope: request.envelope };
  await assert.rejects(invoke({ ...post, envelope: { ...request.envelope, key: request.key } }), { code: 'invalid_request' });
  await assert.rejects(invoke(post, companion), { code: 'authority_denied' });
  await assert.rejects(invoke({ ...post, capability: { ...capability, effectId: 'tampered' } }), { code: 'authority_denied' });
  assert.deepEqual(await invoke(post), { state: 'queued', expiresAtMs: 301_000 });
  const nonce = capability.nonce;
  assert.deepEqual(await invoke({ operation: 'mailbox_peek' }, companion), { state: 'queued', capability, envelope: request.envelope });
  await assert.rejects(invoke({ operation: 'mailbox_peek' }, { ...companion, companionSessionId: 'other-chrome' }), { code: 'authority_denied' });
  assert.equal(await invoke({ operation: 'consume_capability', capability }, companion), false);
  assert.deepEqual(await invoke({ operation: 'mailbox_return', nonce, envelope: result.envelope }, companion), { state: 'closed' });
  const admitted = await Promise.all([0, 1].map(() => invoke({ operation: 'mailbox_admit', nonce }, companion)));
  assert.deepEqual(admitted.filter((decision) => decision.dispatch), [{ dispatch: true, observedAtMs: 1_000, nonce }]);
  assert.deepEqual(await invoke({ operation: 'mailbox_return', nonce, envelope: result.envelope }, companion), { state: 'ready' });
  const written = JSON.stringify([...records]);
  for (const canary of ['synthetic-sensitive-request', 'synthetic-sensitive-result', request.key, result.key, request.envelope.ciphertext]) {
    assert.equal(written.includes(canary), false);
  }
  assert.ok(written.includes(result.envelope.ciphertext));
  const fetched = await Promise.all([0, 1].map(() => invoke({ operation: 'mailbox_accept', nonce })));
  assert.deepEqual(fetched.filter((answer) => answer.state === 'accepted'), [{ state: 'accepted', envelope: result.envelope }]);
  assert.equal(JSON.stringify([...records]).includes(result.envelope.ciphertext), false);
  assert.deepEqual(await invoke(post), { state: 'closed' });
});

test('cancel and return race cannot leave readable ciphertext or reopen a nonce', async () => {
  const { invoke, companion, capability, records } = await harness();
  const { envelope } = await encryptedSample('race');
  const nonce = capability.nonce;
  await invoke({ operation: 'mailbox_post', capability, envelope });
  assert.equal((await invoke({ operation: 'mailbox_admit', nonce }, companion)).dispatch, true);
  await Promise.all([invoke({ operation: 'mailbox_cancel', nonce }), invoke({ operation: 'mailbox_return', nonce, envelope }, companion)]);
  assert.deepEqual(await invoke({ operation: 'mailbox_accept', nonce }), { state: 'closed' });
  assert.deepEqual(await invoke({ operation: 'mailbox_return', nonce, envelope }, companion), { state: 'closed' });
  assert.equal(JSON.stringify([...records]).includes(envelope.ciphertext), false);
});

test('cancel delivered before the upload tombstones the issued nonce', async () => {
  const { invoke, companion, capability, records } = await harness();
  const { envelope } = await encryptedSample('cancel ahead of delayed upload');
  await invoke({ operation: 'mailbox_cancel', nonce: capability.nonce });
  assert.deepEqual(await invoke({ operation: 'mailbox_post', capability, envelope }), { state: 'closed' });
  assert.equal(JSON.stringify([...records]).includes(envelope.ciphertext), false);
  assert.equal(await invoke({ operation: 'consume_capability', capability }, companion), false);
});

test('five-minute time boundary denies lookup and sweeper deletes expired ciphertext', async () => {
  const { invoke, companion, capability, records, store, clock, setTime } = await harness();
  const { envelope } = await encryptedSample('expiry');
  const nonce = capability.nonce;
  await invoke({ operation: 'mailbox_post', capability, envelope });
  assert.equal((await invoke({ operation: 'mailbox_admit', nonce }, companion)).dispatch, true);
  setTime(300_999);
  assert.deepEqual(await invoke({ operation: 'mailbox_return', nonce, envelope }, companion), { state: 'ready' });
  assert.equal(await purgeMailboxes(store, clock), 0);
  setTime(301_000);
  assert.equal(await purgeMailboxes(store, clock), 1);
  assert.equal(JSON.stringify([...records]).includes(envelope.ciphertext), false);
  assert.deepEqual(await invoke({ operation: 'mailbox_accept', nonce }), { state: 'closed' });
});

test('a queued request is withheld at the signed dispatch deadline', async () => {
  const { invoke, companion, capability, records, setTime } = await harness();
  const { envelope } = await encryptedSample('unopened packet');
  await invoke({ operation: 'mailbox_post', capability, envelope });
  setTime(capability.expiresAtMs);
  assert.deepEqual(await invoke({ operation: 'mailbox_peek' }, companion), { state: 'closed' });
  assert.deepEqual(await invoke({ operation: 'mailbox_admit', nonce: capability.nonce }, companion), { dispatch: false });
  assert.equal(JSON.stringify([...records]).includes(envelope.ciphertext), false);
});

test('revocation after admission denies a late result and deletes the slot', async () => {
  const { invoke, companion, capability, records } = await harness();
  const { envelope } = await encryptedSample('revoked');
  const nonce = capability.nonce;
  await invoke({ operation: 'mailbox_post', capability, envelope });
  assert.equal((await invoke({ operation: 'mailbox_admit', nonce }, companion)).dispatch, true);
  await invoke({ operation: 'revoke', scopeId: 'scope', idempotencyKey: 'revoked' });
  assert.deepEqual(await invoke({ operation: 'mailbox_return', nonce, envelope }, companion), { state: 'closed' });
  assert.equal([...records.keys()].some((path) => path.includes('/relayMailbox/')), false);
});
