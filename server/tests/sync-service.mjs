// Multi-account Sync HTTP harness over the in-memory store (tokens "google-<owner>").
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAuthority, workspacePaths } from '../src/authority.mjs';
import { createAuthorityHttpServer } from '../src/main.mjs';
import { createOriginalStore } from '../src/original-store.mjs';
import { createSyncRoutes, syncWorkspaceId } from '../src/sync-routes.mjs';
import { createSelectedSync } from '../src/sync.mjs';
import { memoryStore } from './memory-store.mjs';

export const sha = (value) => createHash('sha256').update(value).digest('hex');
export const workspaceId = 'workspace';
export const ns = syncWorkspaceId(workspaceId);
export const bytes = Buffer.from('synthetic original bytes', 'utf8');
const source = (sourceId = 's') => ({ sourceId, version: { rowRevision: 1, contentRevision: 1, sourceEpoch: 1 } });
export const registered = (sourceId = 's') => ({ sourceId, rowRevision: 1, contentRevision: 1, accessEpoch: 1, tombstoneGeneration: 1,
  contentDigest: sha(bytes) });
export const payload = (ownerId, sourceId = 's') => JSON.stringify({ schemaVersion: 1, policyVersion: 'memoed-transfer@1', ownerId,
  purpose: 'sync', sources: [source(sourceId)], collections: [], excerpts: [], originals: [{ source: source(sourceId),
    originalSha256: sha(bytes), bytes: bytes.length, prepared: { sha256: sha(bytes), bytes: bytes.length, mime: 'text/plain',
      metadataPolicy: 'memoed-export@1' } }] });

const directory = mkdtempSync(join(tmpdir(), 'memoed-sync-service-'));
process.on('exit', () => rmSync(directory, { recursive: true, force: true }));
let roots = 0;
export function freshRoot() {
  const root = join(directory, 'root-' + ++roots);
  mkdirSync(root, { mode: 0o700 });
  return root;
}
export function files(root, filter = () => true) {
  const found = [];
  const walk = (dir) => { for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path); else if (filter(name)) found.push(path);
  } };
  walk(root);
  return found;
}

// Tokens "google-<owner>" authenticate as <owner>.
export async function syncService({ limits = {}, root = freshRoot(), originalsOverride, now = () => 1_000_000, authTimeSec, log } = {}) {
  const store = memoryStore();
  const authority = createAuthority({ store, policies: [], clock: () => 25 });
  const base = await createOriginalStore({ root });
  const originals = originalsOverride ? originalsOverride(base) : base;
  const selected = createSelectedSync({ store, clock: () => 25 });
  const control = { failRecordUpload: false };
  const sync = { ...selected, recordUpload: (...args) => (control.failRecordUpload
    ? Promise.reject(Object.assign(new Error('stale_authority'), { code: 'stale_authority' })) : selected.recordUpload(...args)) };
  const routes = createSyncRoutes({ store, authority, sync, originals, limits: { markGraceMs: 0, uploadMarkGraceMs: 0, ...limits }, clock: now, log });
  const server = createAuthorityHttpServer({ authority: { execute() { throw new Error('unexpected'); } },
    authenticate() { throw new Error('unexpected'); },
    sync: { routes, async authenticateAccount({ authorization, appCheckToken }) {
      const match = /^Bearer google-([a-z0-9-]+)$/u.exec(authorization ?? '');
      if (appCheckToken !== 'app-check' || !match) throw Object.assign(new Error('authentication_required'), { code: 'authentication_required' });
      return { ownerId: match[1], ...(authTimeSec === undefined ? {} : { authTimeSec: authTimeSec() }) };
    } } });
  const origin = await server.listen();
  const secrets = new Map();
  const auth = (owner) => ({ authorization: 'Bearer google-' + owner, 'x-firebase-appcheck': 'app-check' });
  const key = (owner, deviceId) => owner + '/' + deviceId;
  const secretHeader = (owner, deviceId) => secrets.has(key(owner, deviceId)) ? { 'x-memoed-device-secret': secrets.get(key(owner, deviceId)) } : {};
  async function call(owner, operation, deviceId, fields = {}) {
    const response = await fetch(origin + '/v0/sync', { method: 'POST', headers: { ...auth(owner), ...secretHeader(owner, deviceId),
      'content-type': 'application/json' }, body: JSON.stringify({ operation, workspaceId, deviceId, ...fields }) });
    const body = await response.json();
    if (body.result?.deviceSecret) secrets.set(key(owner, deviceId), body.result.deviceSecret);
    return { status: response.status, body };
  }
  const originalHeaders = (owner, scopeId) => ({ ...auth(owner), ...secretHeader(owner, 'sender'), 'x-memoed-workspace': workspaceId,
    'x-memoed-device': 'sender', 'x-memoed-scope': scopeId, 'x-memoed-source': 's', 'x-memoed-sha256': sha(bytes),
    'content-type': 'application/octet-stream', 'content-length': String(bytes.length) });
  async function upload(owner, scopeId, body = bytes) {
    const response = await fetch(origin + '/v0/sync-original', { method: 'POST', body, duplex: 'half', headers: originalHeaders(owner, scopeId) });
    return { status: response.status, body: await response.json() };
  }
  async function scope(owner, scopeId) {
    for (const device of ['sender', 'recipient']) {
      if (!secrets.has(key(owner, device))) assert.equal((await call(owner, 'sync_register_device', device)).status, 200);
    }
    if (!store.records.has(workspacePaths(owner, ns)('sources', 's'))) {
      assert.equal((await call(owner, 'sync_record_source', 'sender', { source: registered(), expectedRowRevision: 0, deleted: false })).status, 200);
    }
    const approved = await call(owner, 'sync_approve', 'sender', { scopeId, recipientDeviceId: 'recipient', consentEpoch: 1,
      effectId: scopeId + ':dispatch', payloadJson: payload(owner), explicitRequest: true });
    if (approved.status !== 200) return approved;
    assert.equal((await call(owner, 'sync_publish', 'sender', { scopeId, effectId: scopeId + ':dispatch', payloadJson: payload(owner) })).status, 200);
    return approved;
  }
  return { store, root, origin, routes, call, upload, scope, secrets, originalHeaders, payloadFor: (owner) => payload(owner),
    set failRecordUpload(value) { control.failRecordUpload = value; }, close: () => server.close() };
}

