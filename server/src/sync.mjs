import {createHash, randomUUID} from 'node:crypto';
import {workspacePaths} from './authority.mjs';

const maxOriginalBytes = 100 * 1024 * 1024;
const maxManifestBytes = 256 * 1024;
const availableOriginal = new Set(['pending', 'uploaded', 'active']);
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

function selectedSources(manifest, ownerId) {
  let payload;
  try {
    payload = JSON.parse(manifestBytes(manifest));
  } catch {
    requireSync(false);
  }
  requireSync(payload?.schemaVersion === 1 && payload.policyVersion === 'memoed-transfer@1' &&
    payload.ownerId === ownerId && payload.purpose === 'sync');
  requireSync(Array.isArray(payload.sources) && payload.sources.length >= 1 && payload.sources.length <= 8
    && Array.isArray(payload.collections) && payload.collections.length <= 8
    && Array.isArray(payload.excerpts) && payload.excerpts.length <= 8
    && Array.isArray(payload.originals) && payload.originals.length <= 8
    && payload.collections.length + payload.excerpts.length + payload.originals.length > 0);
  const controls = new Map();
  for (const selected of payload.sources) {
    const {sourceId, version} = selected ?? {};
    requireSync(opaque(sourceId) && !controls.has(sourceId) &&
      counter(version?.rowRevision) && counter(version.contentRevision) && counter(version.sourceEpoch));
    controls.set(sourceId, {source: {sourceId, version: {
      rowRevision: version.rowRevision, contentRevision: version.contentRevision, sourceEpoch: version.sourceEpoch,
    }}, excerptAllowed: false, original: null});
  }
  const dependency = reference => {
    const control = controls.get(reference?.sourceId);
    requireSync(control && sameVersion(control.source.version, reference?.version));
    return control;
  };
  const collections = new Set();
  for (const collection of payload.collections) {
    requireSync(opaque(collection?.id) && !collections.has(collection.id) &&
      typeof collection.body === 'string' && collection.body.trim().length > 0 &&
      Buffer.byteLength(collection.body) <= 32_768 && Array.isArray(collection.sources) &&
      collection.sources.length > 0 && collection.sources.length <= 8);
    const sources = new Set(collection.sources.map(reference => dependency(reference).source.sourceId));
    requireSync(sources.size === collection.sources.length);
    collections.add(collection.id);
  }
  for (const excerpt of payload.excerpts) {
    const control = dependency(excerpt?.source);
    requireSync(!control.excerptAllowed && typeof excerpt.body === 'string' &&
      sha256(excerpt.body) === excerpt.bodySha256 && digest(excerpt.originalSha256));
    control.excerptAllowed = true;
  }
  let total = 0;
  for (const original of payload.originals) {
    const control = dependency(original?.source);
    const prepared = original.prepared;
    requireSync(!control.original && digest(original.originalSha256) &&
      digest(prepared?.sha256) && counter(prepared.bytes) && prepared.bytes <= maxOriginalBytes &&
      prepared.metadataPolicy === 'memoed-export@1');
    total += prepared.bytes;
    requireSync(total <= maxOriginalBytes);
    control.original = {sha256: prepared.sha256, bytes: prepared.bytes, phase: 'pending'};
  }
  return [...controls.values()];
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
        requireSync(record.sync && record.commit, 'stale_authority');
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
      const sources = selectedSources(input.payloadJson, actor.ownerId);
      const payloadSha256 = sha256(input.payloadJson);
      const scope = {ownerId: actor.ownerId, workspaceId: input.workspaceId, scopeId: input.scopeId,
        senderDeviceId: actor.requesterId, recipientDeviceId: input.recipientDeviceId};
      return store.runTransaction(async tx => {
        const [sender, recipient, workspace] = await Promise.all([
          tx.get(path('syncDevices', scope.senderDeviceId)),
          tx.get(path('syncDevices', scope.recipientDeviceId)),
          tx.get(path()),
        ]);
        requireSync(sender?.ownerId === actor.ownerId && recipient?.ownerId === actor.ownerId &&
          counter(workspace?.sequence), 'authority_denied');
        const scopeKey = path('selectedSync', scope.scopeId);
        const previous = await tx.get(scopeKey);
        if (previous) {
          requireSync(previous.scope.senderDeviceId === scope.senderDeviceId &&
            previous.scope.recipientDeviceId === scope.recipientDeviceId &&
            previous.payloadSha256 === payloadSha256 && previous.consentEpoch === input.consentEpoch &&
            previous.effectId === input.effectId, 'scope_conflict');
          return {scope, payloadSha256, serverSequence: previous.approvedSequence};
        }
        const observed = await liveSources(tx, path, sources);
        requireSync(observed.every(item => item.current), 'stale_authority');
        const sequence = nextSequence(tx, path, workspace.sequence);
        tx.set(scopeKey, {scope, payloadSha256, consentEpoch: input.consentEpoch, sources, sync: true,
          effectId: input.effectId, approvedSequence: sequence, commit: null, payloadJson: null,
          deliveryCommit: null, deliverySha256: null});
        return {scope, payloadSha256, serverSequence: sequence};
      });
    },
    async publish(authenticated, command) {
      const receiptId = newId();
      requireSync(opaque(receiptId));
      return forScope(authenticated, command, 'sender', async ({tx, input, path, record, workspace, persist}) => {
        requireSync(input.effectId === record.effectId && sha256(manifestBytes(input.payloadJson)) === record.payloadSha256,
          'sync_commit_conflict');
        if (record.commit) {
          requireSync(record.commit.effectId === input.effectId, 'sync_commit_conflict');
          return {receiptId: record.commit.receiptId, serverSequence: record.commit.sequence};
        }
        requireSync(record.sync, 'stale_authority');
        const observed = await liveSources(tx, path, record.sources);
        requireSync(observed.every(item => item.current), 'stale_authority');
        const commit = {effectId: input.effectId, receiptId, sequence: workspace.sequence + 1};
        persist({commit, payloadJson: input.payloadJson});
        return {receiptId, serverSequence: commit.sequence};
      });
    },
    async receive(authenticated, command) {
      return forScope(authenticated, command, 'recipient', async ({tx, path, record, workspace, scopeKey}) => {
        const observed = await liveSources(tx, path, record.sources);
        const observedAtMs = clock();
        requireSync(counter(observedAtMs));
        const current = record.sync && observed.every(item => item.current);
        const commit = current && record.payloadJson !== null
          ? record.deliveryCommit ?? {receiptId: record.commit.receiptId, sequence: record.commit.sequence}
          : null;
        if (!current && record.payloadJson !== null) {
          const sources = record.sources.map((control, index) => !observed[index].current &&
            availableOriginal.has(control.original?.phase)
            ? {...control, original: {...control.original, phase: 'purging'}} : control);
          tx.set(scopeKey, {...record, sources, payloadJson: null});
        }
        return {
          authority: {scope: record.scope, sequence: workspace.sequence, observedAtMs, consentEpoch: record.consentEpoch,
            sync: record.sync, payloadSha256: record.deliverySha256 ?? record.payloadSha256,
            commit, sources: observed.map(item => item.projection)},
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
        const payload = record.payloadJson === null ? null : JSON.parse(record.payloadJson);
        let payloadJson = null;
        if (payload) {
          payload.excerpts = payload.excerpts.filter(excerpt => excerpt.source.sourceId !== input.sourceId);
          payload.collections = payload.collections.filter(collection =>
            !collection.sources.some(source => source.sourceId === input.sourceId));
          if (payload.excerpts.length + payload.collections.length + payload.originals.length > 0) {
            payloadJson = manifestBytes(JSON.stringify(payload));
          }
        }
        const sync = payloadJson !== null;
        const sequence = workspace.sequence + 1;
        persist({
          sync, payloadJson, sources: sync ? sources : retireOriginals(sources),
          deliverySha256: sync ? sha256(payloadJson) : null,
          deliveryCommit: sync ? {receiptId, sequence} : null,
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
