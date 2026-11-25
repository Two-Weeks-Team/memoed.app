// Production entrypoint checks. Every Firebase identity here is synthetic: the
// project ID does not exist and the service account key is generated per run.
// No case sends a request that reaches Google (the SDK clients are lazy and
// every probed request is rejected before token verification).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createAppCheckVerifiers, createProductionFirebasePorts, firebaseEmulatorVariables } from '../src/auth.mjs';
import { createAuthorityHttpServer } from '../src/main.mjs';
import { loadPolicyCatalog } from '../src/policy-catalog.mjs';
import { loadRelaySigner } from '../src/relay.mjs';
import { readServeConfig } from '../src/serve.mjs';

const projectId = 'memoed-synthetic-test';
const webApp = '1:111:web:abc123';
const androidApp = '1:111:android:def456';
const plan = { id: 'synthetic-plan', digest: 'a'.repeat(64), attempts: 1, cloudAttempts: 1, workflow: 'text_goal', task: 'plan' };
const serveEntry = fileURLToPath(new URL('../src/serve.mjs', import.meta.url));

const directory = mkdtempSync(join(tmpdir(), 'memoed-serve-'));
test.after(() => rmSync(directory, { recursive: true, force: true }));

function file(name, content) {
  const path = join(directory, name);
  writeFileSync(path, content, { mode: 0o600 });
  return path;
}
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

function serviceAccount(name, overrides = {}) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return file(name, JSON.stringify({
    type: 'service_account', project_id: projectId, private_key_id: 'synthetic',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    client_email: 'synthetic@' + projectId + '.iam.gserviceaccount.com', client_id: '0',
    token_uri: 'https://oauth2.googleapis.com/token', ...overrides,
  }));
}

function catalog(name, policies = [plan], extra = {}) {
  const text = JSON.stringify({ schemaVersion: 1, policies, ...extra });
  return { file: file(name, text), sha256: sha256(text) };
}

const credentials = serviceAccount('service-account.json');
const policies = catalog('policies.json');
const originalsRoot = join(directory, 'originals');
mkdirSync(originalsRoot, { mode: 0o700 });
const signing = 'ab'.repeat(32);
const androidApps = 'co.twoweeks.memoedagent=' + androidApp + '=' + signing;

function baseEnv(overrides = {}) {
  return {
    MEMOED_AUTHORITY_HOST: '127.0.0.1', MEMOED_AUTHORITY_PORT: '2630', MEMOED_FIREBASE_PROJECT_ID: projectId,
    GOOGLE_APPLICATION_CREDENTIALS: credentials, MEMOED_APP_CHECK_APP_IDS: webApp + ',' + androidApp,
    MEMOED_POLICY_CATALOG_FILE: policies.file, MEMOED_POLICY_CATALOG_SHA256: policies.sha256,
    MEMOED_ANDROID_APPS: androidApps, MEMOED_SYNC_ORIGINALS_DIR: originalsRoot, ...overrides,
  };
}

function without(env, name) {
  const copy = { ...env };
  delete copy[name];
  return copy;
}

test('serve configuration parses a complete production environment', () => {
  const config = readServeConfig(baseEnv());
  assert.deepEqual(config, {
    host: '127.0.0.1', port: 2630, projectId, credentialsFile: credentials, appCheckAppIds: [webApp, androidApp],
    androidApps: [{ packageName: 'co.twoweeks.memoedagent', firebaseAppId: androidApp, signingCertSha256: signing }],
    originalsRoot, policyCatalog: { file: policies.file, sha256: policies.sha256 }, relaySigner: null,
    allowDebugPackage: false, allowUnverifiedBoot: false, syncLimits: {}, minFreeBytes: 2 * 1024 ** 3,
    deviceChallengeRate: { max: 60, windowMs: 60_000, dailyMax: 3_000 },
  });
  assert.equal(readServeConfig(baseEnv({ MEMOED_AUTHORITY_HOST: '0.0.0.0' })).host, '0.0.0.0');
  assert.equal(readServeConfig(baseEnv({ GOOGLE_CLOUD_PROJECT: projectId })).projectId, projectId);
});

test('I-2 / I-3 / I-4 serve configuration: explicit relaxation flags, debug package gate and Sync limits', () => {
  const debugEntry = 'co.twoweeks.memoedagent.debug=' + androidApp + '=' + signing;
  assert.throws(() => readServeConfig(baseEnv({ MEMOED_ANDROID_APPS: debugEntry })), { field: 'MEMOED_ANDROID_APPS' });
  const debug = readServeConfig(baseEnv({ MEMOED_ANDROID_APPS: debugEntry, MEMOED_ALLOW_DEBUG_ANDROID_APP: '1' }));
  assert.equal(debug.allowDebugPackage, true);
  assert.equal(readServeConfig(baseEnv({ MEMOED_ALLOW_DEBUG_ANDROID_APP: '0' })).allowDebugPackage, false);
  assert.equal(readServeConfig(baseEnv({ MEMOED_ANDROID_ALLOW_UNVERIFIED_BOOT: '1' })).allowUnverifiedBoot, true);
  for (const [name, value] of [['MEMOED_ALLOW_DEBUG_ANDROID_APP', 'true'], ['MEMOED_ANDROID_ALLOW_UNVERIFIED_BOOT', '2'],
    ['MEMOED_SYNC_ACCOUNT_MAX_BYTES', '0'], ['MEMOED_SYNC_MAX_UPLOAD_BYTES', String(100 * 1024 * 1024 + 1)],
    ['MEMOED_SYNC_MAX_CONCURRENT_UPLOADS', '-1'], ['MEMOED_SYNC_MIN_FREE_BYTES', '1e9']]) {
    assert.throws(() => readServeConfig(baseEnv({ [name]: value })), { code: 'invalid_serve_config', field: name }, name);
  }
  const limited = readServeConfig(baseEnv({ MEMOED_SYNC_ACCOUNT_MAX_BYTES: '1048576', MEMOED_SYNC_ACCOUNT_MAX_SCOPES: '4',
    MEMOED_SYNC_ACCOUNT_MAX_DEVICES: '3', MEMOED_SYNC_MAX_CONCURRENT_UPLOADS: '1', MEMOED_SYNC_MAX_UPLOAD_BYTES: '1000',
    MEMOED_SYNC_MIN_FREE_BYTES: '5000' }));
  assert.deepEqual(limited.syncLimits, { accountMaxBytes: 1048576, accountMaxScopes: 4, accountMaxDevices: 3,
    maxConcurrentUploads: 1, maxUploadBytes: 1000 });
  assert.equal(limited.minFreeBytes, 5000);
});

test('serve configuration refuses missing, malformed, unknown and mixed settings by name', () => {
  const required = ['MEMOED_AUTHORITY_HOST', 'MEMOED_AUTHORITY_PORT', 'MEMOED_FIREBASE_PROJECT_ID',
    'GOOGLE_APPLICATION_CREDENTIALS', 'MEMOED_APP_CHECK_APP_IDS', 'MEMOED_POLICY_CATALOG_FILE', 'MEMOED_POLICY_CATALOG_SHA256',
    'MEMOED_ANDROID_APPS', 'MEMOED_SYNC_ORIGINALS_DIR'];
  for (const name of required) {
    assert.throws(() => readServeConfig(without(baseEnv(), name)), { code: 'invalid_serve_config', field: name });
  }
  const cases = [
    ['MEMOED_AUTHORITY_HOST', { MEMOED_AUTHORITY_HOST: 'localhost' }],
    ['MEMOED_AUTHORITY_HOST', { MEMOED_AUTHORITY_HOST: '' }],
    ['MEMOED_AUTHORITY_PORT', { MEMOED_AUTHORITY_PORT: '0' }],
    ['MEMOED_AUTHORITY_PORT', { MEMOED_AUTHORITY_PORT: '65536' }],
    ['MEMOED_AUTHORITY_PORT', { MEMOED_AUTHORITY_PORT: '02630' }],
    ['MEMOED_AUTHORITY_PORT', { MEMOED_AUTHORITY_PORT: '2630 ' }],
    ['MEMOED_FIREBASE_PROJECT_ID', { MEMOED_FIREBASE_PROJECT_ID: 'demo-memoed-authority' }],
    ['MEMOED_FIREBASE_PROJECT_ID', { MEMOED_FIREBASE_PROJECT_ID: 'Memoed_Prod' }],
    ['GOOGLE_CLOUD_PROJECT', { GOOGLE_CLOUD_PROJECT: 'other-project-123' }],
    ['GCLOUD_PROJECT', { GCLOUD_PROJECT: 'other-project-123' }],
    ['GOOGLE_APPLICATION_CREDENTIALS', { GOOGLE_APPLICATION_CREDENTIALS: 'secrets/firebase-admin.json' }],
    ['MEMOED_APP_CHECK_APP_IDS', { MEMOED_APP_CHECK_APP_IDS: '' }],
    ['MEMOED_APP_CHECK_APP_IDS', { MEMOED_APP_CHECK_APP_IDS: webApp + ', ' + androidApp }],
    ['MEMOED_APP_CHECK_APP_IDS', { MEMOED_APP_CHECK_APP_IDS: webApp + ',' + webApp }],
    ['MEMOED_APP_CHECK_APP_IDS', { MEMOED_APP_CHECK_APP_IDS: webApp + ',1:222:android:def456' }],
    ['MEMOED_APP_CHECK_APP_IDS', { MEMOED_APP_CHECK_APP_IDS: '1:111:windows:abc' }],
    ['MEMOED_POLICY_CATALOG_FILE', { MEMOED_POLICY_CATALOG_FILE: 'policies.json' }],
    ['MEMOED_POLICY_CATALOG_SHA256', { MEMOED_POLICY_CATALOG_SHA256: 'A'.repeat(64) }],
    ['MEMOED_RELAY_SIGNER_KEY_ID', { MEMOED_RELAY_SIGNING_KEY_FILE: '/run/secrets/relay' }],
    ['MEMOED_RELAY_SIGNING_KEY_FILE', { MEMOED_RELAY_SIGNER_KEY_ID: 'relay-1' }],
    ['MEMOED_RELAY_SIGNING_KEY_FILE', { MEMOED_RELAY_SIGNING_KEY_FILE: 'relay.pem', MEMOED_RELAY_SIGNER_KEY_ID: 'relay-1' }],
    ['MEMOED_ANDROID_APPS', { MEMOED_ANDROID_APPS: 'co.example.other=' + androidApp + '=' + signing }],
    ['MEMOED_ANDROID_APPS', { MEMOED_ANDROID_APPS: 'co.twoweeks.memoedagent=1:111:android:999=' + signing }],
    ['MEMOED_ANDROID_APPS', { MEMOED_ANDROID_APPS: 'co.twoweeks.memoedagent=' + webApp + '=' + signing }],
    ['MEMOED_ANDROID_APPS', { MEMOED_ANDROID_APPS: 'co.twoweeks.memoedagent=' + androidApp + '=' + 'AB'.repeat(32) }],
    ['MEMOED_ANDROID_APPS', { MEMOED_ANDROID_APPS: androidApps + ',' + androidApps }],
    ['MEMOED_ANDROID_APPS', { MEMOED_ANDROID_APPS: androidApps + '=extra' }],
    ['MEMOED_SYNC_ORIGINALS_DIR', { MEMOED_SYNC_ORIGINALS_DIR: 'originals' }],
    ['MEMOED_APPCHECK_APP_IDS', { MEMOED_APPCHECK_APP_IDS: webApp }],
    ['MEMOED_WINDOWS_QUESTION', { MEMOED_WINDOWS_QUESTION: 'enabled' }],
  ];
  for (const [field, overrides] of cases) {
    assert.throws(() => readServeConfig(baseEnv(overrides)), { code: 'invalid_serve_config', field }, field);
  }
  for (const name of firebaseEmulatorVariables) {
    assert.throws(() => readServeConfig(baseEnv({ [name]: '127.0.0.1:9099' })), { code: 'invalid_serve_config', field: name });
    assert.throws(() => readServeConfig(baseEnv({ [name]: '' })), { code: 'invalid_serve_config', field: name });
  }
});

test('the policy catalog is pinned by SHA-256 and refuses lanes the production entrypoint does not serve', () => {
  assert.deepEqual(loadPolicyCatalog(policies), { policies: [plan], sha256: policies.sha256 });
  assert.throws(() => loadPolicyCatalog({ ...policies, sha256: 'b'.repeat(64) }), { reason: 'sha256_mismatch' });
  assert.throws(() => loadPolicyCatalog({ file: join(directory, 'missing.json'), sha256: policies.sha256 }), { reason: 'unreadable' });
  assert.throws(() => loadPolicyCatalog({ file: 'policies.json', sha256: policies.sha256 }), { reason: 'path' });
  const broken = file('broken.json', '{');
  assert.throws(() => loadPolicyCatalog({ file: broken, sha256: sha256('{') }), { reason: 'json' });
  const rejected = [
    ['shape', catalog('empty.json', [])],
    ['shape', catalog('extra.json', [plan], { note: 'x' })],
    ['policy_fields', catalog('field.json', [{ ...plan, model: 'x' }])],
    ['policy_fields', catalog('flag.json', [{ ...plan, countTokens: 'true' }])],
    ['windows_question_disabled', catalog('windows.json', [{ ...plan, countTokens: true, windowsQuestion: true,
      relay: { requestedMode: 'only_in_cloud', transportId: 'chrome-document-companion-v1' } }])],
    ['relay_disabled', catalog('relay.json', [{ ...plan, relay: { requestedMode: 'only_in_cloud' } }])],
    ['policy_rejected', catalog('duplicate.json', [plan, plan])],
    ['policy_rejected', catalog('attempts.json', [{ ...plan, attempts: 0 }])],
    ['policy_rejected', catalog('workflow.json', [{ ...plan, workflow: 'windows' }])],
  ];
  for (const [reason, input] of rejected) {
    assert.throws(() => loadPolicyCatalog(input), { code: 'invalid_policy_catalog', reason }, reason);
  }
  const android = ['ptt_asr', 'plan', 'explain'].map((task, index) => ({ id: 'android-' + task, digest: String(index + 1).repeat(64),
    attempts: 1, cloudAttempts: 1, workflow: 'ptt_goal', task, countTokens: true, androidQuestion: true }));
  assert.equal(loadPolicyCatalog(catalog('android.json', android)).policies.length, 3);
});

test('the relay signer loads only an unencrypted P-256 PKCS#8 key and names no content on failure', async () => {
  const p256 = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const keyFile = file('relay.pem', p256);
  const { signer, keys } = await loadRelaySigner({ keyFile, keyId: 'relay-2026-11' });
  assert.equal(signer.keyId, 'relay-2026-11');
  assert.equal(signer.privateKey.extractable, false);
  assert.deepEqual([...keys.keys()], ['relay-2026-11']);
  const p384 = file('p384.pem', generateKeyPairSync('ec', { namedCurve: 'P-384' }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const rsa = file('rsa.pem', generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const encrypted = file('encrypted.pem', generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
    .export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'synthetic' }));
  for (const input of [
    { keyFile: p384, keyId: 'relay' }, { keyFile: rsa, keyId: 'relay' }, { keyFile: encrypted, keyId: 'relay' },
    { keyFile, keyId: 'relay key' }, { keyFile: 'relay.pem', keyId: 'relay' }, { keyFile: join(directory, 'none.pem'), keyId: 'relay' },
  ]) {
    await assert.rejects(loadRelaySigner(input), (error) => error.message === 'invalid_relay_signer' && !error.message.includes('PRIVATE'));
  }
});

test('App Check verification accepts only allowlisted apps and binds Android tokens to the enrolled app', async () => {
  const tokens = new Map([
    ['web', { appId: webApp, token: { app_id: webApp, sub: webApp } }],
    ['android', { appId: androidApp, token: { app_id: androidApp, sub: androidApp } }],
    ['unlisted', { appId: '1:111:ios:999', token: { app_id: '1:111:ios:999', sub: '1:111:ios:999' } }],
    ['mismatch', { appId: webApp, token: { app_id: webApp, sub: androidApp } }],
  ]);
  const seen = [];
  const appCheck = { async verifyToken(token) {
    seen.push(token);
    if (!tokens.has(token)) throw new Error('invalid App Check token');
    return tokens.get(token);
  } };
  const { verifyAppCheck, verifyAndroidAppCheck } = createAppCheckVerifiers({ appCheck, appIds: [webApp, androidApp] });
  assert.equal(await verifyAppCheck('web'), true);
  assert.equal(await verifyAppCheck('android'), true);
  assert.equal(await verifyAppCheck('unlisted'), false);
  assert.equal(await verifyAppCheck('mismatch'), false);
  assert.equal(await verifyAppCheck(''), false);
  assert.equal(await verifyAppCheck(undefined), false);
  await assert.rejects(verifyAppCheck('forged'));
  assert.equal(await verifyAndroidAppCheck('android', { firebaseAppId: androidApp }), true);
  assert.equal(await verifyAndroidAppCheck('android', { firebaseAppId: '1:111:android:other' }), false);
  assert.equal(await verifyAndroidAppCheck('web', { firebaseAppId: webApp }), false);
  assert.deepEqual(seen.includes(''), false);
  assert.throws(() => createAppCheckVerifiers({ appCheck, appIds: [] }), { code: 'invalid_firebase_config' });
  assert.throws(() => createAppCheckVerifiers({ appCheck: {}, appIds: [webApp] }), { code: 'invalid_firebase_config' });
});

test('the production Firebase port refuses demo projects, emulator hosts and mismatched credentials', async () => {
  const options = { projectId, credentialsFile: credentials, appCheckAppIds: [webApp], createDeviceVerifier: () => () => null, env: {} };
  for (const override of [
    { projectId: 'demo-memoed-authority' }, { projectId: 'x' }, { appCheckAppIds: [] }, { createDeviceVerifier: undefined },
    ...firebaseEmulatorVariables.map((name) => ({ env: { [name]: '127.0.0.1:8080' } })),
  ]) {
    await assert.rejects(createProductionFirebasePorts({ ...options, ...override }), { code: 'invalid_firebase_config' });
  }
  for (const credentialsFile of [
    'service-account.json', join(directory, 'missing.json'), file('not-json.json', 'x'),
    serviceAccount('other-project.json', { project_id: 'other-project-123' }),
    serviceAccount('user-credential.json', { type: 'authorized_user' }),
    serviceAccount('bad-key.json', { private_key: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n' }),
  ]) {
    await assert.rejects(createProductionFirebasePorts({ ...options, credentialsFile }), { code: 'invalid_firebase_credentials' });
  }
});

test('the production Firebase port rechecks the emulator environment on every request', async () => {
  const env = {};
  let verifierStore;
  const ports = await createProductionFirebasePorts({ projectId, credentialsFile: credentials, appCheckAppIds: [webApp],
    createDeviceVerifier(store) { verifierStore = store; return () => null; }, env });
  try {
    assert.equal(typeof verifierStore.runTransaction, 'function');
    await assert.rejects(ports.authenticate({ authorization: undefined, appCheckToken: 'x' }), { code: 'authentication_required' });
    await assert.rejects(ports.authenticateOwner({ authorization: 'Basic abc', appCheckToken: 'x' }), { code: 'authentication_required' });
    env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
    // The Auth SDK would skip signature checks in this state; the port refuses first.
    await assert.rejects(ports.authenticate({ authorization: 'Bearer a.b.c', appCheckToken: 'x' }), { code: 'invalid_firebase_config' });
    await assert.rejects(ports.authenticateOwner({ authorization: 'Bearer a.b.c', appCheckToken: 'x' }), { code: 'invalid_firebase_config' });
  } finally { await ports.close(); }
});

test('the HTTP layer serves a stateless health route and can leave the Windows verifier unrouted', async () => {
  const deny = (code) => () => { throw Object.assign(new Error(code), { code }); };
  assert.throws(() => createAuthorityHttpServer({ authority: { execute() {} }, authenticate() {}, healthPath: 'healthz' }),
    { message: 'invalid_authority_service' });
  const server = createAuthorityHttpServer({ authority: { execute: deny('authority_denied') },
    authenticate: deny('authentication_required'), authenticateOwner: deny('authentication_required'),
    windowsQuestionRoute: false, healthPath: '/healthz' });
  await assert.rejects(server.listen(0, 'localhost'), { message: 'invalid_authority_host' });
  const origin = await server.listen(0, '127.0.0.1');
  try {
    const health = await fetch(origin + '/healthz');
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await health.json(), { status: 'ok' });
    const head = await fetch(origin + '/healthz', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    const post = await fetch(origin + '/healthz', { method: 'POST' });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET, HEAD');
    await post.json();
    const query = await fetch(origin + '/healthz?verbose=1');
    assert.equal(query.status, 404);
    await query.json();
    const windows = await fetch(origin + '/v0/windows-question-verification', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operation: 'question_scope_ready' }) });
    assert.equal(windows.status, 404);
    assert.deepEqual(await windows.json(), { error: 'route_not_found' });
    const android = await fetch(origin + '/v0/android-question-verification', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operation: 'question_scope_ready' }) });
    assert.equal(android.status, 401);
    await android.json();
  } finally { await server.close(); }
});

async function freePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

function launch(env) {
  const child = spawn(process.execPath, [serveEntry], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const output = { stdout: '', stderr: '' };
  child.stdout.on('data', (chunk) => { output.stdout += chunk; });
  child.stderr.on('data', (chunk) => { output.stderr += chunk; });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  return { child, output, exited };
}

async function waitFor(predicate, exited) {
  const deadline = Date.now() + 10_000;
  let done = false;
  exited.then(() => { done = true; });
  while (!predicate()) {
    if (done || Date.now() > deadline) throw new Error('serve did not become ready');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('serve.mjs starts from the environment, answers health and fail-closed routes, and exits 0 on SIGTERM', async () => {
  const port = await freePort();
  const { child, output, exited } = launch(baseEnv({ MEMOED_AUTHORITY_PORT: String(port) }));
  try {
    await waitFor(() => output.stdout.includes('"authority_listening"'), exited);
    const started = JSON.parse(output.stdout.split('\n').find((line) => line.includes('"authority_listening"')));
    assert.deepEqual(started.warnings, []);
    assert.equal(started.origin, 'http://127.0.0.1:' + port);
    assert.equal(started.policyCatalogSha256, policies.sha256);
    assert.equal(output.stdout.includes('PRIVATE KEY'), false);
    const origin = started.origin;
    const health = await fetch(origin + '/healthz');
    assert.equal(health.status, 200);
    assert.equal(await health.text(), '{"status":"ok"}');
    const anonymous = await fetch(origin + '/v0/authority', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'snapshot' }) });
    assert.equal(anonymous.status, 401);
    assert.deepEqual(await anonymous.json(), { error: 'authentication_required' });
    for (const operation of ['register_android_device', 'issue_device_challenge', 'issue_android_enrollment_challenge']) {
      const routed = await fetch(origin + '/v0/authority', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operation }) });
      assert.equal(routed.status, 401, operation);
      await routed.json();
    }
    const sync = await fetch(origin + '/v0/sync', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'sync_receive' }) });
    assert.equal(sync.status, 401);
    await sync.json();
    const upload = await fetch(origin + '/v0/sync-original', { method: 'POST',
      headers: { 'content-type': 'application/octet-stream' }, body: 'x' });
    assert.equal(upload.status, 401);
    await upload.json();
    for (const operation of ['begin_provisioning', 'confirm_provisioning', 'issue_capability', 'consume_capability']) {
      const closed = await fetch(origin + '/v0/authority', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operation }) });
      assert.equal(closed.status, 400, operation);
      assert.deepEqual(await closed.json(), { error: 'invalid_request' });
    }
    const windows = await fetch(origin + '/v0/windows-question-verification', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operation: 'question_scope_ready' }) });
    assert.equal(windows.status, 404);
    await windows.json();
  } finally {
    child.kill('SIGTERM');
  }
  assert.deepEqual(await exited, { code: 0, signal: null });
  assert.match(output.stdout, /"authority_stopping","signal":"SIGTERM"/u);
  assert.match(output.stdout, /"authority_stopped"/u);
});

test('serve.mjs refuses to start with exit 78 and names only the failing variable', async () => {
  const mismatched = serviceAccount('serve-other.json', { project_id: 'other-project-123' });
  const relayP384 = file('serve-p384.pem', generateKeyPairSync('ec', { namedCurve: 'P-384' }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const cases = [
    [without(baseEnv(), 'MEMOED_APP_CHECK_APP_IDS'), 'invalid_serve_config', 'MEMOED_APP_CHECK_APP_IDS'],
    [baseEnv({ FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' }), 'invalid_serve_config', 'FIRESTORE_EMULATOR_HOST'],
    [baseEnv({ MEMOED_FIREBASE_PROJECT_ID: 'demo-memoed-authority' }), 'invalid_serve_config', 'MEMOED_FIREBASE_PROJECT_ID'],
    [baseEnv({ MEMOED_POLICY_CATALOG_SHA256: 'c'.repeat(64) }), 'invalid_policy_catalog', 'MEMOED_POLICY_CATALOG_FILE'],
    [baseEnv({ GOOGLE_APPLICATION_CREDENTIALS: mismatched }), 'invalid_firebase_credentials', 'GOOGLE_APPLICATION_CREDENTIALS'],
    [baseEnv({ MEMOED_SYNC_ORIGINALS_DIR: join(directory, 'missing-originals') }), 'invalid_original_store', 'MEMOED_SYNC_ORIGINALS_DIR'],
    [baseEnv({ MEMOED_RELAY_SIGNING_KEY_FILE: relayP384, MEMOED_RELAY_SIGNER_KEY_ID: 'relay-1' }),
      'invalid_relay_signer', 'MEMOED_RELAY_SIGNING_KEY_FILE'],
  ];
  await Promise.all(cases.map(async ([env, error, field]) => {
    const { output, exited } = launch({ ...env, MEMOED_AUTHORITY_PORT: String(await freePort()) });
    assert.deepEqual(await exited, { code: 78, signal: null }, field);
    assert.deepEqual(JSON.parse(output.stderr.trim()), { event: 'authority_refused', error, field });
    assert.equal(output.stdout, '');
  }));
});

test('I-3 / I-4 serve.mjs logs every relaxation at start', async () => {
  const port = await freePort();
  const { child, output, exited } = launch(baseEnv({ MEMOED_AUTHORITY_PORT: String(port), MEMOED_ALLOW_DEBUG_ANDROID_APP: '1',
    MEMOED_ANDROID_ALLOW_UNVERIFIED_BOOT: '1', MEMOED_ANDROID_APPS: 'co.twoweeks.memoedagent.debug=' + androidApp + '=' + signing }));
  try {
    await waitFor(() => output.stdout.includes('"authority_listening"'), exited);
    const lines = output.stdout.trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(lines.filter((line) => line.event === 'authority_warning').map((line) => line.warning),
      ['debug_android_app_allowed', 'android_unverified_boot_allowed']);
    assert.deepEqual(lines.find((line) => line.event === 'authority_listening').warnings,
      ['debug_android_app_allowed', 'android_unverified_boot_allowed']);
  } finally { child.kill('SIGTERM'); }
  assert.equal((await exited).code, 0);
});
