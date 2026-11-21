import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {deleteApp, initializeApp} from 'firebase-admin/app';
import {getFirestore} from 'firebase-admin/firestore';
import {readFileSync} from 'node:fs';
import {createAuthority, workspacePaths} from '../src/authority.mjs';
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

async function fixture(run, selection = selected, registeredSources = [registered]) {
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
    for (const source of registeredSources) {
      await authority.recordSource(sender, {workspaceId, source, expectedRowRevision: 0, deleted: false});
    }
    await first.approve(sender, approve);
    return await run({first, second, authority, scope, publish, approve, databases});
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
    assert.equal(snapshot.authority.sources[0].original, 'purging');
    const purged = await second.confirmPurge(sender, {...scope, sourceId: 's'});
    assert.equal(purged.phase, 'removed');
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

function coreRequest(request) {
  const binaryName = process.platform === 'win32' ? 'memoed-cli.exe' : 'memoed-cli';
  const binary = fileURLToPath(new URL('../../target/debug/' + binaryName, import.meta.url));
  const response = JSON.parse(execFileSync(binary, {
    input: JSON.stringify({schemaVersion: 1, ...request}),
    timeout: 5_000,
  }));
  assert.equal(response.ok, true, JSON.stringify(response));
  return response.result;
}

function receiveCore(snapshot, watermark = null, applied = null) {
  return coreRequest({operation: 'source_sync_receive', input: {
    scope: snapshot.authority.scope, nowMs: 25, connectedAtMs: 24, ...snapshot, watermark, applied,
  }});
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

test('the same sender Core effect cannot be approved in another scope or for another device', async () => {
  await fixture(async ({first, second, approve}) => {
    assert.deepEqual(await second.approve(sender, approve), await first.approve(sender, approve));
    await assert.rejects(second.approve(sender, {
      ...approve, scopeId: 'another-selection', recipientDeviceId: unrelated.requesterId,
    }), {code: 'scope_conflict'});
    await assert.rejects(second.approve(sender, {...approve, consentEpoch: 2}), {code: 'scope_conflict'});
  });
});

test('selection approval rejects unknown and ambiguous manifest fields before recipient publication', async t => {
  await fixture(async ({second, approve}) => {
    const hidden = JSON.parse(approve.payloadJson);
    hidden.originals[0].prepared.hiddenExcerpt = '폐기한 발췌';
    const candidates = {
      'unknown nested field': JSON.stringify(hidden),
      'duplicate top-level key': '{"schemaVersion":1,' + approve.payloadJson.slice(1),
      'duplicate nested key': approve.payloadJson.replace('"rowRevision":1', '"rowRevision":1,"rowRevision":1'),
    };
    let id = 0;
    for (const [name, payloadJson] of Object.entries(candidates)) {
      const scopeId = `alternate-${++id}`;
      await t.test(name, async () => {
        await assert.rejects(second.approve(sender, {
          ...approve, scopeId, effectId: `${scopeId}:dispatch`, payloadJson,
        }), {code: 'invalid_request'});
      });
    }
  });
});

test('observing a second stale original after payload cleanup still makes its purge confirmable', async () => {
  const otherSource = {...source, sourceId: 't'};
  const otherRegistration = {...registered, sourceId: 't'};
  const selection = JSON.parse(selected);
  selection.sources.push(otherSource);
  selection.originals.push({...selection.originals[0], source: otherSource});
  await fixture(async ({first, second, authority, scope, publish}) => {
    await first.publish(sender, publish);
    for (const item of [registered, otherRegistration]) {
      await authority.recordSource(sender, {workspaceId: scope.workspaceId,
        source: {...item, rowRevision: 2, contentRevision: 2, contentDigest: sha('정정')},
        expectedRowRevision: 1, deleted: false});
      const snapshot = await second.receive(recipient, scope);
      assert.equal(snapshot.publication, null);
      assert.equal(snapshot.authority.sources.find(control => control.source.sourceId === item.sourceId).original, 'purging');
      assert.equal((await first.confirmPurge(sender, {...scope, sourceId: item.sourceId})).phase, 'removed');
    }
  }, JSON.stringify(selection), [registered, otherRegistration]);
});

test('a withdrawal before publication keeps the independent pending original', async () => {
  const selectedWithExcerpt = JSON.parse(selected);
  const body = '철회 예정 발췌';
  selectedWithExcerpt.excerpts = [{source, body, bodySha256: sha(body), originalSha256: sha(bytes),
    originalRange: {startByte: 0, endByte: bytes.length}, redactions: [], userCorrected: false}];
  await fixture(async ({first, second, scope, publish}) => {
    const original = {...scope, sourceId: source.sourceId};
    await first.withdrawExcerpt(sender, original);
    const senderCommit = await first.publish(sender, publish);
    const received = await second.receive(recipient, scope);
    assert.equal(received.authority.sync, true);
    assert.equal(received.authority.sources[0].original, 'pending');
    assert.doesNotMatch(received.publication.payloadJson, new RegExp(body, 'u'));
    assert.equal(receiveCore(received).plan.originals[0].availability, 'pending');
    assert.deepEqual(await second.publish(sender, publish), senderCommit);
  }, JSON.stringify(selectedWithExcerpt));
});

test('a withdrawal before publication closes a selection containing only the withdrawn excerpt and its collection', async () => {
  const selection = JSON.parse(selected);
  const body = '철회 예정 발췌';
  selection.excerpts = [{source, body, bodySha256: sha(body), originalSha256: sha(bytes),
    originalRange: {startByte: 0, endByte: bytes.length}, redactions: [], userCorrected: false}];
  selection.originals = [];
  await fixture(async ({first, second, scope, publish}) => {
    await first.withdrawExcerpt(sender, {...scope, sourceId: source.sourceId});
    const received = await second.receive(recipient, scope);
    assert.equal(received.authority.sync, false);
    assert.equal(received.publication, null);
    await assert.rejects(first.publish(sender, publish), {code: 'stale_authority'});
  }, JSON.stringify(selection));
});

test('a pre-index scope cannot publish or serve when another scope owns its effect index', async () => {
  await fixture(async ({first, second, scope, approve, publish, databases}) => {
    const path = workspacePaths(sender.ownerId, scope.workspaceId);
    await databases[0].doc(path('selectedSyncEffects', [sender.requesterId, publish.effectId])).delete();
    const alternative = {...scope, scopeId: 'alternate-scope'};
    const newScope = await second.approve(sender, {...approve, ...alternative, recipientDeviceId: unrelated.requesterId});
    await assert.rejects(first.publish(sender, publish), {code: 'stale_authority'});
    const retired = await first.receive(recipient, scope);
    assert.equal(retired.authority.sequence, newScope.serverSequence + 1);
    assert.equal(retired.authority.sync, false);
    assert.equal(retired.publication, null);
    assert.equal(retired.authority.sources[0].original, 'purging');
    assert.deepEqual(await first.receive(recipient, scope), retired);
    const receipt = await second.publish(sender, {...publish, ...alternative});
    assert.equal((await first.receive(unrelated, alternative)).authority.commit.receiptId, receipt.receiptId);
  });
});

test('the real Core sender manifest makes one authorized round trip through demo Firestore', async () => {
  const raw = JSON.parse(readFileSync(new URL('../../fixtures/core/source-flow.json', import.meta.url)));
  const descriptor = {...raw.source, id: source.sourceId, sourceEpoch: source.version.sourceEpoch};
  const intent = {ownerId, purpose: 'sync', selections: [{...source, includeOriginal: false,
    excerpt: {range: {startByte: 0, endByte: 6}, redactions: []}}],
    collections: [{id: 'c', body: '선택된 메모', sources: [source]}]};
  const preview = coreRequest({operation: 'source_transfer_preview', intent, sources: [descriptor]});
  await fixture(async ({first, second, scope, publish}) => {
    const begun = coreRequest({operation: 'source_transfer_begin', spec: {
      runId: 'run1', clockDomain: 'demo', startedAtMs: 10, stopAtMs: 60, consentEpoch: 1,
      intent, sources: [descriptor], reviewedSha256: preview.payloadSha256,
    }});
    const accepted = await second.receive(recipient, scope);
    const authority = {ownerId, scopeDigest: preview.payloadSha256, consentEpoch: 1,
      sourceVersions: [source], sync: true, share: false, cloudAi: false, revoked: false,
      observedAtMs: 25, serverSequence: accepted.authority.sequence};
    const prepared = coreRequest({operation: 'source_transfer_prepare_effect', state: begun.state,
      expectedRevision: begun.state.revision, nowMs: 25, clockDomain: 'demo', authority});
    assert.equal(prepared.effect.payloadJson, publish.payloadJson);
    const receipt = await first.publish(sender, {...scope, effectId: prepared.effect.id, payloadJson: prepared.effect.payloadJson});
    const current = await second.receive(recipient, scope);
    const recorded = coreRequest({operation: 'source_transfer_advance', state: prepared.state,
      expectedRevision: prepared.state.revision, nowMs: 25, clockDomain: 'demo',
      authority: {...authority, serverSequence: current.authority.sequence},
      event: {type: 'sync_committed', effectId: prepared.effect.id,
        payloadSha256: prepared.effect.payloadSha256, ...receipt}});
    assert.equal(recorded.view.phase, 'synced');
    assert.equal(recorded.view.delivered, false);
    assert.equal(receiveCore(current).plan.excerpts[0].body, '합성');
  }, preview.payloadJson);
});

test('an unindexed committed scope can retain its exact historical receipt and finish purge', async () => {
  await fixture(async ({first, second, scope, publish, databases}) => {
    const receipt = await first.publish(sender, publish);
    const original = {...scope, sourceId: source.sourceId};
    await first.recordUpload(sender, {...original, sha256: sha(bytes), bytes: bytes.length});
    await first.activateOriginal(sender, original);
    const previous = await second.receive(recipient, scope);
    const path = workspacePaths(sender.ownerId, scope.workspaceId);
    await databases[0].doc(path('selectedSyncEffects', [sender.requesterId, publish.effectId])).delete();

    const retired = await first.receive(recipient, scope);
    assert.equal(retired.authority.sequence, previous.authority.sequence + 1);
    assert.equal(retired.authority.sync, false);
    assert.equal(retired.publication, null);
    assert.equal(retired.authority.sources[0].original, 'purging');
    assert.deepEqual(await second.receive(recipient, scope), retired);
    assert.deepEqual(await first.publish(sender, publish), receipt);
    assert.deepEqual(await second.confirmPurge(sender, original), {phase: 'removed'});
    assert.equal((await first.receive(recipient, scope)).authority.sources[0].original, 'removed');
    assert.deepEqual(await second.publish(sender, publish), receipt);
  });
});
