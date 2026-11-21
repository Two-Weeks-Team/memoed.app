import {createHash, randomUUID} from 'node:crypto';
import {workspacePaths} from './authority.mjs';

const maxOriginalBytes = 100 * 1024 * 1024;
const maxManifestBytes = 256 * 1024;
const maxTextBytes = 32_768;
const maxRedactions = 32;
const availableOriginal = new Set(['pending', 'uploaded', 'active']);
const preparedMimes = new Set([
  'text/plain', 'application/pdf', 'application/json', 'image/png', 'image/jpeg', 'audio/wav', 'audio/mp4', 'video/mp4',
]);
const counter = value => Number.isSafeInteger(value) && value > 0;
const opaque = (value, max = 128) =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !/[^A-Za-z0-9._:-]/u.test(value);
const digest = value => typeof value === 'string' && value.length === 64 && !/[^0-9a-f]/u.test(value);
const sha256 = value => createHash('sha256').update(value).digest('hex');

function requireSync(condition, code = 'invalid_request') {
  if (!condition) throw Object.assign(new Error(code), {code});
}

function manifestBytes(value) {
  requireSync(typeof value === 'string' && Buffer.byteLength(value) > 0 && Buffer.byteLength(value) <= maxManifestBytes);
  return value;
}

// Field order mirrors Core's serde representation. Comparing the serialized
// bytes also rejects duplicate keys, alternate escapes, and numeric spellings.
function requireFields(value, fields) {
  requireSync(value && typeof value === 'object' && !Array.isArray(value));
  const keys = Object.keys(value);
  requireSync(keys.length === fields.length && keys.every((key, index) => key === fields[index]));
}

function requireSourceFields(reference) {
  requireFields(reference, ['sourceId', 'version']);
  requireFields(reference.version, ['rowRevision', 'contentRevision', 'sourceEpoch']);
}

function requireRange(range, min, max) {
  requireFields(range, ['startByte', 'endByte']);
  requireSync(Number.isInteger(range.startByte) && Number.isInteger(range.endByte) &&
    range.startByte >= min && range.startByte < range.endByte && range.endByte <= max);
}

function selectedManifest(manifest, ownerId) {
  let payload;
  try {
    payload = JSON.parse(manifestBytes(manifest));
  } catch {
    requireSync(false);
  }
  requireFields(payload, ['schemaVersion', 'policyVersion', 'ownerId', 'purpose', 'sources', 'collections', 'excerpts', 'originals']);
  requireSync(payload.schemaVersion === 1 && payload.policyVersion === 'memoed-transfer@1' &&
    payload.ownerId === ownerId && payload.purpose === 'sync');
  requireSync(Array.isArray(payload.sources) && payload.sources.length >= 1 && payload.sources.length <= 8
    && Array.isArray(payload.collections) && payload.collections.length <= 8
    && Array.isArray(payload.excerpts) && payload.excerpts.length <= 8
    && Array.isArray(payload.originals) && payload.originals.length <= 8
    && payload.collections.length + payload.excerpts.length + payload.originals.length > 0);
  const controls = new Map();
  for (const selected of payload.sources) {
    requireSourceFields(selected);
    const {sourceId, version} = selected;
    requireSync(opaque(sourceId) && !controls.has(sourceId) &&
      counter(version.rowRevision) && counter(version.contentRevision) && counter(version.sourceEpoch));
    controls.set(sourceId, {source: {sourceId, version: {
      rowRevision: version.rowRevision, contentRevision: version.contentRevision, sourceEpoch: version.sourceEpoch,
    }}, excerptAllowed: false, original: null});
  }
  const dependency = reference => {
    requireSourceFields(reference);
    const control = controls.get(reference.sourceId);
    requireSync(control && sameVersion(control.source.version, reference.version));
    return control;
  };
  const collectionIds = new Set();
  const collectionDependencies = [];
  for (const collection of payload.collections) {
    requireFields(collection, ['id', 'body', 'sources']);
    requireSync(opaque(collection.id) && !collectionIds.has(collection.id) &&
      typeof collection.body === 'string' && collection.body.isWellFormed() &&
      !/^\p{White_Space}*$/u.test(collection.body) &&
      !/\p{Cc}/u.test(collection.body.replace(/[\r\n\t]/gu, '')) &&
      Buffer.byteLength(collection.body) <= maxTextBytes && Array.isArray(collection.sources) &&
      collection.sources.length > 0 && collection.sources.length <= 8);
    const sources = new Set(collection.sources.map(reference => dependency(reference).source.sourceId));
    requireSync(sources.size === collection.sources.length);
    collectionIds.add(collection.id);
    collectionDependencies.push({sourceIds: [...sources]});
  }
  for (const excerpt of payload.excerpts) {
    requireFields(excerpt, ['source', 'body', 'bodySha256', 'originalSha256', 'originalRange', 'redactions', 'userCorrected']);
    const control = dependency(excerpt.source);
    requireSync(!control.excerptAllowed && typeof excerpt.body === 'string' &&
      excerpt.body.length > 0 && excerpt.body.isWellFormed() &&
      Buffer.byteLength(excerpt.body) <= maxTextBytes + maxRedactions * '[redacted]'.length &&
      sha256(excerpt.body) === excerpt.bodySha256 && digest(excerpt.originalSha256) &&
      typeof excerpt.userCorrected === 'boolean' && Array.isArray(excerpt.redactions) &&
      excerpt.redactions.length <= maxRedactions);
    requireRange(excerpt.originalRange, 0, maxTextBytes);
    let cursor = excerpt.originalRange.startByte;
    for (const redaction of excerpt.redactions) {
      requireRange(redaction, cursor, excerpt.originalRange.endByte);
      cursor = redaction.endByte;
    }
    control.excerptAllowed = true;
  }
  let total = 0;
  for (const original of payload.originals) {
    requireFields(original, ['source', 'originalSha256', 'bytes', 'prepared']);
    const {prepared} = original;
    requireFields(prepared, ['sha256', 'bytes', 'mime', 'metadataPolicy']);
    const control = dependency(original.source);
    requireSync(!control.original && digest(original.originalSha256) && counter(original.bytes) &&
      digest(prepared.sha256) && counter(prepared.bytes) && prepared.bytes <= maxOriginalBytes &&
      preparedMimes.has(prepared.mime) && prepared.metadataPolicy === 'memoed-export@1' &&
      (prepared.mime !== 'text/plain' || (prepared.sha256 === original.originalSha256 && prepared.bytes === original.bytes)));
    total += prepared.bytes;
    requireSync(total <= maxOriginalBytes);
    control.original = {sha256: prepared.sha256, bytes: prepared.bytes, phase: 'pending'};
  }
  requireSync(JSON.stringify(payload) === manifest);
  return {sources: [...controls.values()], collectionDependencies};
}

function reduceManifest(manifest, withdrawnExcerpts) {
  if (!withdrawnExcerpts.length) return manifest;
  const withdrawn = new Set(withdrawnExcerpts);
  const payload = JSON.parse(manifest);
  payload.excerpts = payload.excerpts.filter(excerpt => !withdrawn.has(excerpt.source.sourceId));
  payload.collections = payload.collections.filter(collection =>
    !collection.sources.some(source => withdrawn.has(source.sourceId)));
  return payload.excerpts.length + payload.collections.length + payload.originals.length > 0
    ? manifestBytes(JSON.stringify(payload)) : null;
}

function retireOriginals(sources) {
  return sources.map(control => availableOriginal.has(control.original?.phase)
    ? {...control, original: {...control.original, phase: 'purging'}} : control);
}

function sameVersion(previous, current) {
  return previous.rowRevision === current?.rowRevision && previous.contentRevision === current?.contentRevision
    && previous.sourceEpoch === current?.sourceEpoch;
}

async function liveSources(tx, path, controls) {
  return Promise.all(controls.map(async control => {
    const sourceId = control.source.sourceId;
    const record = await tx.get(path('sources', sourceId));
    const version = {
      rowRevision: record?.version?.rowRevision,
      contentRevision: record?.version?.contentRevision,
      sourceEpoch: record?.version?.accessEpoch,
    };
    requireSync(counter(version.rowRevision) && counter(version.contentRevision) &&
      counter(version.sourceEpoch) && typeof record.deleted === 'boolean', 'stale_authority');
    const unchanged = sameVersion(control.source.version, version);
    const status = record.deleted ? 'deleted' :
      version.sourceEpoch > control.source.version.sourceEpoch ? 'access_revoked' : 'active';
    const original = control.original?.phase ?? 'unselected';
    return {
      current: unchanged && status === 'active',
      projection: {
        source: {sourceId, version}, status, excerptAllowed: control.excerptAllowed,
        original: (!unchanged || status !== 'active') && availableOriginal.has(original) ? 'purging' : original,
      },
    };
  }));
}

function start(authenticated, command) {
  const actor = structuredClone(authenticated);
  const input = structuredClone(command);
  requireSync(opaque(actor?.requesterId) && (actor.workspaceId === undefined || actor.workspaceId === input?.workspaceId),
    'authority_denied');
  return {actor, input, path: workspacePaths(actor.ownerId, input.workspaceId)};
}

async function ownsEffectIndex(tx, path, record) {
  const binding = await tx.get(path('selectedSyncEffects', [record.scope.senderDeviceId, record.effectId]));
  return binding?.scopeId === record.scope.scopeId && binding.recipientDeviceId === record.scope.recipientDeviceId &&
    binding.consentEpoch === record.consentEpoch && binding.payloadSha256 === record.payloadSha256;
}

function nextSequence(tx, path, sequence) {
  requireSync(counter(sequence + 1), 'stale_authority');
  tx.set(path(), {sequence: sequence + 1});
  return sequence + 1;
}

// Caller is the verified device/consent boundary. These functions are trusted
// ports and are not routes on the demo authority HTTP server. Blob observation
// and deletion happen in a separate storage port before reporting a receipt.
export function createSelectedSync({store, clock = Date.now, newId = randomUUID}) {
  function forScope(authenticated, command, side, decide) {
    const {actor, input, path} = start(authenticated, command);
    requireSync(opaque(input.scopeId));
    return store.runTransaction(async tx => {
      const scopeKey = path('selectedSync', input.scopeId);
      const record = await tx.get(scopeKey);
      const deviceId = side === 'sender' ? record?.scope.senderDeviceId : record?.scope.recipientDeviceId;
      requireSync(actor.requesterId === deviceId && record.scope.ownerId === actor.ownerId, 'authority_denied');
      const device = await tx.get(path('syncDevices', actor.requesterId));
      const workspace = await tx.get(path());
      requireSync(device?.ownerId === actor.ownerId && counter(workspace?.sequence), 'authority_denied');
      const persist = updated => {
        const sequence = nextSequence(tx, path, workspace.sequence);
        tx.set(scopeKey, {...record, ...updated});
        return sequence;
      };
      return decide({tx, input, path, record, workspace, persist, scopeKey});
    });
  }

  function originalChange(authenticated, command, checkSources, transform) {
    return forScope(authenticated, command, 'sender', async ({tx, input, path, record, persist}) => {
      requireSync(opaque(input.sourceId));
      const index = record.sources.findIndex(control => control.source.sourceId === input.sourceId);
      const original = record.sources[index]?.original;
      requireSync(original, 'sync_original_mismatch');
      if (checkSources) {
        requireSync(record.sync && record.commit && await ownsEffectIndex(tx, path, record), 'stale_authority');
        const observed = await liveSources(tx, path, record.sources);
        requireSync(observed[index].current, 'stale_authority');
      }
      const phase = transform(original, input);
      if (phase !== original.phase) {
        const sources = record.sources.slice();
        sources[index] = {...sources[index], original: {...original, phase}};
        persist({sources});
      }
      return {phase};
    });
  }

  return {
    async registerDevice(authenticated, command) {
      const {actor, path} = start(authenticated, command);
      return store.runTransaction(async tx => {
        const document = path('syncDevices', actor.requesterId);
        if (!await tx.get(document)) tx.set(document, {ownerId: actor.ownerId, deviceId: actor.requesterId});
        return {deviceId: actor.requesterId};
      });
    },
    async approve(authenticated, command) {
      const {actor, input, path} = start(authenticated, command);
      requireSync(actor.explicitRequest === true, 'authority_denied');
      requireSync(opaque(input.scopeId) && opaque(input.recipientDeviceId) &&
        input.recipientDeviceId !== actor.requesterId && counter(input.consentEpoch) && opaque(input.effectId, 160));
      const {sources, collectionDependencies} = selectedManifest(input.payloadJson, actor.ownerId);
      const payloadSha256 = sha256(input.payloadJson);
      const scope = {ownerId: actor.ownerId, workspaceId: input.workspaceId, scopeId: input.scopeId,
        senderDeviceId: actor.requesterId, recipientDeviceId: input.recipientDeviceId};
      const effectKey = path('selectedSyncEffects', [scope.senderDeviceId, input.effectId]);
      const binding = {scopeId: scope.scopeId, recipientDeviceId: scope.recipientDeviceId,
        consentEpoch: input.consentEpoch, payloadSha256};
      return store.runTransaction(async tx => {
        const [sender, recipient, workspace] = await Promise.all([
          tx.get(path('syncDevices', scope.senderDeviceId)),
          tx.get(path('syncDevices', scope.recipientDeviceId)),
          tx.get(path()),
        ]);
        requireSync(sender?.ownerId === actor.ownerId && recipient?.ownerId === actor.ownerId &&
          counter(workspace?.sequence), 'authority_denied');
        const scopeKey = path('selectedSync', scope.scopeId);
        const [previous, previousEffect] = await Promise.all([tx.get(scopeKey), tx.get(effectKey)]);
        if (previousEffect) {
          requireSync(Object.entries(binding).every(([key, value]) => previousEffect[key] === value), 'scope_conflict');
        }
        if (previous) {
          requireSync(previous.scope.senderDeviceId === scope.senderDeviceId &&
            previous.scope.recipientDeviceId === scope.recipientDeviceId &&
            previous.payloadSha256 === payloadSha256 && previous.consentEpoch === input.consentEpoch &&
            previous.effectId === input.effectId, 'scope_conflict');
          if (!previousEffect) tx.set(effectKey, binding);
          return {scope, payloadSha256, serverSequence: previous.approvedSequence};
        }
        const observed = await liveSources(tx, path, sources);
        requireSync(observed.every(item => item.current), 'stale_authority');
        const sequence = nextSequence(tx, path, workspace.sequence);
        tx.set(effectKey, binding);
        tx.set(scopeKey, {scope, payloadSha256, consentEpoch: input.consentEpoch, sources, sync: true,
          effectId: input.effectId, approvedSequence: sequence, commit: null, payloadJson: null,
          collectionDependencies, withdrawnExcerpts: [], deliveryCommit: null, deliverySha256: null});
        return {scope, payloadSha256, serverSequence: sequence};
      });
    },
    async publish(authenticated, command) {
      const receiptId = newId();
      requireSync(opaque(receiptId));
      const result = await forScope(authenticated, command, 'sender', async ({tx, input, path, record, workspace, persist}) => {
        requireSync(input.effectId === record.effectId && sha256(manifestBytes(input.payloadJson)) === record.payloadSha256,
          'sync_commit_conflict');
        if (record.commit) {
          requireSync(record.commit.effectId === input.effectId, 'sync_commit_conflict');
          return {receiptId: record.commit.receiptId, serverSequence: record.commit.sequence};
        }
        requireSync(record.sync && await ownsEffectIndex(tx, path, record), 'stale_authority');
        const observed = await liveSources(tx, path, record.sources);
        requireSync(observed.every(item => item.current), 'stale_authority');
        if (!Array.isArray(record.collectionDependencies)) selectedManifest(input.payloadJson, record.scope.ownerId);
        const payloadJson = reduceManifest(input.payloadJson, record.withdrawnExcerpts ?? []);
        if (payloadJson === null) {
          persist({sync: false});
          return null;
        }
        const commit = {effectId: input.effectId, receiptId, sequence: workspace.sequence + 1};
        const deliverySha256 = payloadJson === input.payloadJson ? null : sha256(payloadJson);
        persist({commit, payloadJson, deliverySha256});
        return {receiptId, serverSequence: commit.sequence};
      });
      requireSync(result, 'stale_authority');
      return result;
    },
    async receive(authenticated, command) {
      return forScope(authenticated, command, 'recipient', async ({tx, path, record, workspace, scopeKey, persist}) => {
        const indexed = await ownsEffectIndex(tx, path, record);
        const observed = await liveSources(tx, path, record.sources);
        const observedAtMs = clock();
        requireSync(counter(observedAtMs));
        const sync = record.sync && indexed;
        const current = sync && observed.every(item => item.current);
        let sequence = workspace.sequence;
        const commit = current && record.payloadJson !== null
          ? record.deliveryCommit ?? {receiptId: record.commit.receiptId, sequence: record.commit.sequence}
          : null;
        if (commit && !Array.isArray(record.collectionDependencies)) {
          selectedManifest(record.payloadJson, record.scope.ownerId);
        }
        if (!indexed && record.sync) {
          sequence = persist({sync: false, sources: retireOriginals(record.sources), payloadJson: null,
            deliveryCommit: null, deliverySha256: null});
        } else if (!current) {
          const sources = record.sources.map((control, index) => !observed[index].current &&
            availableOriginal.has(control.original?.phase)
            ? {...control, original: {...control.original, phase: 'purging'}} : control);
          if (record.payloadJson !== null || sources.some((control, index) => control !== record.sources[index])) {
            tx.set(scopeKey, {...record, sources, payloadJson: null});
          }
        }
        return {
          authority: {scope: record.scope, sequence, observedAtMs, consentEpoch: record.consentEpoch,
            sync, payloadSha256: indexed ? record.deliverySha256 ?? record.payloadSha256 : record.payloadSha256,
            commit, sources: observed.map(({projection}) => !sync && availableOriginal.has(projection.original)
              ? {...projection, original: 'purging'} : projection)},
          publication: commit ? {...commit, consentEpoch: record.consentEpoch, payloadJson: record.payloadJson} : null,
        };
      });
    },
    async recordUpload(authenticated, command) {
      return originalChange(authenticated, command, true, (original, input) => {
        requireSync(availableOriginal.has(original.phase), 'stale_authority');
        requireSync(original.sha256 === input.sha256 && original.bytes === input.bytes, 'sync_original_mismatch');
        return original.phase === 'pending' ? 'uploaded' : original.phase;
      });
    },
    async activateOriginal(authenticated, command) {
      return originalChange(authenticated, command, true, original => {
        requireSync(availableOriginal.has(original.phase), 'stale_authority');
        requireSync(original.phase !== 'pending', 'sync_original_not_uploaded');
        return 'active';
      });
    },
    async stopOriginal(authenticated, command) {
      return originalChange(authenticated, command, false, original =>
        original.phase === 'removed' ? 'removed' : 'purging');
    },
    async confirmPurge(authenticated, command) {
      return originalChange(authenticated, command, false, original => {
        requireSync(original.phase === 'purging' || original.phase === 'removed', 'stale_authority');
        return 'removed';
      });
    },
    async withdrawExcerpt(authenticated, command) {
      const receiptId = newId();
      requireSync(opaque(receiptId));
      return forScope(authenticated, command, 'sender', ({input, record, workspace, persist}) => {
        requireSync(opaque(input.sourceId));
        const index = record.sources.findIndex(control => control.source.sourceId === input.sourceId);
        requireSync(index >= 0, 'invalid_request');
        if (!record.sync || !record.sources[index].excerptAllowed) return {withdrawn: true};
        const sources = record.sources.slice();
        sources[index] = {...sources[index], excerptAllowed: false};
        const withdrawnExcerpts = [...(record.withdrawnExcerpts ?? []), input.sourceId];
        const collectionDependencies = record.collectionDependencies?.filter(collection =>
          !collection.sourceIds.includes(input.sourceId)) ?? null;
        const payloadJson = record.payloadJson === null ? null : reduceManifest(record.payloadJson, withdrawnExcerpts);
        // A pre-publication record has only selection controls and dependency IDs.
        // Older approvals without dependency IDs can decide from the exact bytes on publish.
        const sync = record.commit ? payloadJson !== null :
          sources.some(control => control.excerptAllowed || control.original) || (collectionDependencies?.length ?? 1) > 0;
        const sequence = workspace.sequence + 1;
        persist({
          sync, payloadJson, collectionDependencies, withdrawnExcerpts,
          sources: sync ? sources : retireOriginals(sources),
          deliverySha256: payloadJson === null ? null : sha256(payloadJson),
          deliveryCommit: payloadJson === null ? null : {receiptId, sequence},
        });
        return {withdrawn: true};
      });
    },
    async revoke(authenticated, command) {
      return forScope(authenticated, command, 'sender', ({record, persist}) => {
        if (record.sync) {
          persist({sync: false, sources: retireOriginals(record.sources), payloadJson: null,
            deliveryCommit: null, deliverySha256: null});
        }
        return {revoked: true};
      });
    },
  };
}
