import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {deleteApp, initializeApp} from 'firebase-admin/app';
import {getFirestore} from 'firebase-admin/firestore';
import {createAuthority} from '../src/authority.mjs';
import {createFirestoreAuthorityStore} from '../src/firestore-store.mjs';
import {createSelectedSync} from '../src/sync.mjs';

const projectId = process.env.GCLOUD_PROJECT;
assert.match(process.env.FIRESTORE_EMULATOR_HOST ?? '', /^127\.0\.0\.1:\d+$/u);
assert.match(projectId ?? '', /^demo-[a-z0-9-]+$/u);
const ownerId = 'owner-synthetic';
const sender = {ownerId, requesterId: 'sender', explicitRequest: true};
const recipient = {ownerId, requesterId: 'recipient'};
const unrelated = {ownerId, requesterId: 'unrelated'};
const sha = value => createHash('sha256').update(value).digest('hex');
const bytes = Buffer.from('합성 원본', 'utf8');
const source = {sourceId: 's', version: {rowRevision: 1, contentRevision: 1, sourceEpoch: 1}};
const registered = {
  sourceId: 's', rowRevision: 1, contentRevision: 1, accessEpoch: 1,
  tombstoneGeneration: 1, contentDigest: sha(bytes),
};
const selected = JSON.stringify({
  schemaVersion: 1, policyVersion: 'memoed-transfer@1', ownerId, purpose: 'sync',
  sources: [source], collections: [{id: 'c', body: '선택한 컬렉션', sources: [source]}],
  excerpts: [], originals: [{source, originalSha256: sha(bytes), bytes: bytes.length,
    prepared: {sha256: sha(bytes), bytes: bytes.length, mime: 'text/plain', metadataPolicy: 'memoed-export@1'}}],
});

async function fixture(run, selection = selected) {
  const workspaceId = randomUUID();
  const scope = {workspaceId, scopeId: 'selection'};
  const apps = ['a', 'b'].map(suffix => initializeApp({projectId}, workspaceId + suffix));
  const databases = apps.map(app => getFirestore(app));
  const stores = databases.map(createFirestoreAuthorityStore);
  const [first, second] = stores.map(store => createSelectedSync({store, clock: () => 25}));
  const authority = createAuthority({store: stores[0], policies: [], clock: () => 25});
  const approve = { ...scope, recipientDeviceId: recipient.requesterId, consentEpoch: 1, effectId: 'run1:dispatch', payloadJson: selection };
  const publish = {...scope, effectId: 'run1:dispatch', payloadJson: selection};
  try {
    for (const actor of [sender, recipient, unrelated]) await first.registerDevice(actor, {workspaceId});
    await authority.recordSource(sender, {workspaceId, source: registered, expectedRowRevision: 0, deleted: false});
    await first.approve(sender, approve);
    return await run({first, second, authority, scope, publish, approve});
  } finally {
    await Promise.all(databases.map(database => database.terminate()));
    await Promise.all(apps.map(deleteApp));
  }
}

test('selected Sync commits one exact receipt across two Firestore Admin clients and admits only its recipient', async () => {
  await fixture(async ({first, second, scope, publish}) => {
    assert.equal((await first.receive(recipient, scope)).publication, null);
    const [left, right] = await Promise.all([first.publish(sender, publish), second.publish(sender, publish)]);
    assert.deepEqual(left, right);
    await assert.rejects(second.publish(sender, {...publish, effectId: 'another:dispatch'}), {code: 'sync_commit_conflict'});
    const snapshot = await second.receive(recipient, scope);
    assert.deepEqual(snapshot.authority.commit, {receiptId: left.receiptId, sequence: left.serverSequence});
    assert.equal(snapshot.publication.payloadJson, selected);
    assert.equal(snapshot.authority.sources[0].original, 'pending');
    await assert.rejects(second.receive(unrelated, scope), {code: 'authority_denied'});
    await assert.rejects(second.receive({...recipient, ownerId: 'other'}, scope), {code: 'authority_denied'});
  });
});

test('a source correction racing publication stops the stale receipt and changed old uploads', async () => {
  await fixture(async ({first, second, authority, scope, publish}) => {
    await authority.recordSource(sender, {workspaceId: scope.workspaceId,
      source: {...registered, rowRevision: 2, contentRevision: 2, contentDigest: sha('정정')},
      expectedRowRevision: 1, deleted: false});
    await assert.rejects(second.publish(sender, publish), {code: 'stale_authority'});
    const snapshot = await first.receive(recipient, scope);
    assert.equal(snapshot.authority.sources[0].source.version.contentRevision, 2);
    assert.equal(snapshot.publication, null);
  });
});

test('original availability requires verified upload and deletion fences late stages', async () => {
  await fixture(async ({first, second, authority, scope, publish}) => {
    const original = {...scope, sourceId: 's'};
    const upload = {...original, sha256: sha(bytes), bytes: bytes.length};
    await first.publish(sender, publish);
    await assert.rejects(first.activateOriginal(sender, original), {code: 'sync_original_not_uploaded'});
    await assert.rejects(first.recordUpload(sender, {...upload, sha256: sha('different')}), {code: 'sync_original_mismatch'});
    await first.recordUpload(sender, upload);
    assert.equal((await second.receive(recipient, scope)).authority.sources[0].original, 'uploaded');
    await first.activateOriginal(sender, original);
    assert.equal((await second.receive(recipient, scope)).authority.sources[0].original, 'active');

    await second.stopOriginal(sender, original);
    const stopping = await first.receive(recipient, scope);
    assert.equal(stopping.authority.sources[0].original, 'purging');
    assert.equal(stopping.publication.payloadJson, selected);
    await assert.rejects(first.recordUpload(sender, upload), {code: 'stale_authority'});
    await second.confirmPurge(sender, original);
    assert.equal((await first.receive(recipient, scope)).authority.sources[0].original, 'removed');

    await authority.recordSource(sender, {workspaceId: scope.workspaceId,
      source: {...registered, rowRevision: 2, accessEpoch: 2, tombstoneGeneration: 2},
      expectedRowRevision: 1, deleted: true});
    const deleted = await first.receive(recipient, scope);
    assert.equal(deleted.authority.sources[0].status, 'deleted');
    assert.equal(deleted.publication, null);
    await assert.rejects(second.activateOriginal(sender, original), {code: 'stale_authority'});
  });
});

test('Sync consent remains independent of AI and Share and revocation keeps only historical sender receipt', async () => {
  await fixture(async ({first, second, scope, publish, approve}) => {
    await assert.rejects(first.approve({...sender, explicitRequest: false}, {...approve, scopeId: 'no-consent'}), {code: 'authority_denied'});
    await assert.rejects(first.approve(sender, {...approve, scopeId: 'outside-sync',
      payloadJson: JSON.stringify({...JSON.parse(approve.payloadJson), purpose: 'share'})}), {code: 'invalid_request'});
    const receipt = await first.publish(sender, publish);
    await second.revoke(sender, scope);
    const revoked = await first.receive(recipient, scope);
    assert.equal(revoked.authority.sync, false);
    assert.equal(revoked.publication, null);
    assert.deepEqual(await second.publish(sender, publish), receipt);
    await assert.rejects(second.publish(sender, {...publish, effectId: 'new:dispatch'}), {code: 'sync_commit_conflict'});
  });
});

function receiveCore(snapshot, watermark = null, applied = null) {
  const binary = fileURLToPath(new URL('../../target/debug/memoed-cli', import.meta.url));
  const response = JSON.parse(execFileSync(binary, {
    input: JSON.stringify({schemaVersion: 1, operation: 'source_sync_receive', input: {
      scope: snapshot.authority.scope, nowMs: 25, connectedAtMs: 24, ...snapshot, watermark, applied,
    }}),
    timeout: 5_000,
  }));
  assert.equal(response.ok, true, JSON.stringify(response));
  return response.result;
}

test('withdrawing one excerpt sends no retired text to Core and preserves the independently selected original', async () => {
  const body = '폐기할 합성 발췌';
  const withExcerpt = JSON.parse(selected);
  withExcerpt.collections[0].body = body;
  withExcerpt.excerpts = [{source, body, bodySha256: sha(body), originalSha256: sha(bytes),
    originalRange: {startByte: 0, endByte: bytes.length}, redactions: [], userCorrected: false}];
  await fixture(async ({first, second, scope, publish}) => {
    const original = {...scope, sourceId: source.sourceId};
    const senderCommit = await first.publish(sender, publish);
    await first.recordUpload(sender, {...original, sha256: sha(bytes), bytes: bytes.length});
    await first.activateOriginal(sender, original);
    const previous = await second.receive(recipient, scope);
    const installed = receiveCore(previous);
    assert.equal(installed.plan.excerpts[0].body, body);
    assert.equal(installed.plan.originals[0].availability, 'local');

    await first.withdrawExcerpt(sender, original);
    const current = await second.receive(recipient, scope);
    assert.doesNotMatch(current.publication.payloadJson, /폐기할 합성 발췌/u);
    assert.equal(current.authority.sources[0].excerptAllowed, false);
    assert.equal(current.authority.sources[0].original, 'active');
    assert.notEqual(current.authority.payloadSha256, previous.authority.payloadSha256);
    const purged = receiveCore(current, installed.plan.authorityWatermark, installed.plan.receipt);
    assert.equal(purged.state, 'apply_required');
    assert.deepEqual(purged.plan.collections, []);
    assert.deepEqual(purged.plan.excerpts, []);
    assert.equal(purged.plan.originals[0].availability, 'local');
    assert.deepEqual(await second.publish(sender, publish), senderCommit);
  }, JSON.stringify(withExcerpt));
});
