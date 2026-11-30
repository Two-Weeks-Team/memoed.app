// Production entrypoint for the Memoed authority HTTP service.
//   node src/serve.mjs
// Configuration comes only from the environment (see deploy/server/.env.example).
// Any missing, unknown or malformed setting refuses to start (exit 78).
import { realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

import { validAndroidApps } from './android-attestation.mjs';
import { firebaseEmulatorVariables, productionProject, validAppCheckAppIds } from './auth.mjs';
import { createProductionAuthorityService, defaultDeviceChallengeRate, productionRequestTimeoutMs,
  validWebOrigins } from './main.mjs';
import { defaultSyncLimits } from './sync-routes.mjs';
import { loadPolicyCatalog } from './policy-catalog.mjs';
import { loadRelaySigner } from './relay.mjs';

export const serveVariables = Object.freeze([
  'MEMOED_AUTHORITY_HOST', 'MEMOED_AUTHORITY_PORT', 'MEMOED_FIREBASE_PROJECT_ID', 'MEMOED_APP_CHECK_APP_IDS',
  'MEMOED_POLICY_CATALOG_FILE', 'MEMOED_POLICY_CATALOG_SHA256', 'MEMOED_ANDROID_APPS', 'MEMOED_SYNC_ORIGINALS_DIR',
  'MEMOED_RELAY_SIGNING_KEY_FILE', 'MEMOED_RELAY_SIGNER_KEY_ID',
  'MEMOED_ALLOW_DEBUG_ANDROID_APP', 'MEMOED_ANDROID_ALLOW_UNVERIFIED_BOOT',
  'MEMOED_IOS_APPS', 'MEMOED_ALLOW_DEBUG_IOS_ENROLLMENT', 'MEMOED_IOS_DEBUG_ALLOWED_UIDS', 'MEMOED_WEB_APPS', 'MEMOED_WEB_ORIGINS',
  'MEMOED_JUDGE_AUTHORITY_PROXY_KEY', 'MEMOED_JUDGE_WEB_OPERATOR_UIDS',
  'MEMOED_DEVICE_CHALLENGE_PER_MINUTE', 'MEMOED_DEVICE_CHALLENGE_PER_DAY', 'MEMOED_SYNC_ACCOUNT_MAX_SOURCES',
  'MEMOED_SYNC_UPLOAD_IDLE_MS', 'MEMOED_SYNC_UPLOAD_MIN_BYTES_PER_SECOND', 'MEMOED_SYNC_UPLOAD_FIRST_BYTE_MS',
  'MEMOED_SYNC_UPLOAD_FAILURE_COOLDOWN_MS',
  ...Object.keys({ MEMOED_SYNC_MIN_FREE_BYTES: 0, MEMOED_SYNC_MAX_UPLOAD_BYTES: 0, MEMOED_SYNC_MAX_CONCURRENT_UPLOADS: 0,
    MEMOED_SYNC_ACCOUNT_MAX_BYTES: 0, MEMOED_SYNC_ACCOUNT_MAX_SCOPES: 0, MEMOED_SYNC_ACCOUNT_MAX_DEVICES: 0 }),
]);
// Optional numeric limits (positive integers); defaults in sync-routes.mjs and below.
const syncLimitVariables = Object.freeze({
  MEMOED_SYNC_MAX_UPLOAD_BYTES: 'maxUploadBytes', MEMOED_SYNC_MAX_CONCURRENT_UPLOADS: 'maxConcurrentUploads',
  MEMOED_SYNC_ACCOUNT_MAX_BYTES: 'accountMaxBytes', MEMOED_SYNC_ACCOUNT_MAX_SCOPES: 'accountMaxScopes',
  MEMOED_SYNC_ACCOUNT_MAX_DEVICES: 'accountMaxDevices', MEMOED_SYNC_ACCOUNT_MAX_SOURCES: 'accountMaxSources',
  MEMOED_SYNC_UPLOAD_IDLE_MS: 'uploadIdleMs', MEMOED_SYNC_UPLOAD_MIN_BYTES_PER_SECOND: 'uploadMinBytesPerSecond',
  MEMOED_SYNC_UPLOAD_FIRST_BYTE_MS: 'uploadFirstByteMs', MEMOED_SYNC_UPLOAD_FAILURE_COOLDOWN_MS: 'uploadFailureCooldownMs',
});
const defaultMinFreeBytes = 2 * 1024 ** 3;
const knownVariables = new Set(serveVariables);
const shutdownTimeoutMs = 15_000;
export const exitConfig = 78;

function refuse(field, code = 'invalid_serve_config') {
  return Object.assign(new Error(code), { code, field });
}

function absolutePath(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 4_096 && isAbsolute(value);
}

// Returns the parsed configuration or throws { code, field }. Errors name the
// variable, never its value.
export function readServeConfig(env) {
  for (const name of Object.keys(env)) {
    if (name.startsWith('MEMOED_') && !knownVariables.has(name)) throw refuse(name);
  }
  for (const name of firebaseEmulatorVariables) {
    if (Object.hasOwn(env, name)) throw refuse(name);
  }
  const host = env.MEMOED_AUTHORITY_HOST;
  if (typeof host !== 'string' || isIP(host) === 0) throw refuse('MEMOED_AUTHORITY_HOST');
  const portText = env.MEMOED_AUTHORITY_PORT;
  if (typeof portText !== 'string' || !/^[1-9][0-9]{0,4}$/u.test(portText) || Number(portText) > 65_535) {
    throw refuse('MEMOED_AUTHORITY_PORT');
  }
  const projectId = env.MEMOED_FIREBASE_PROJECT_ID;
  if (!productionProject(projectId)) throw refuse('MEMOED_FIREBASE_PROJECT_ID');
  // firebase-admin and Google clients read these too; they must not point elsewhere.
  for (const alias of ['GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT']) {
    if (Object.hasOwn(env, alias) && env[alias] !== projectId) throw refuse(alias);
  }
  const credentialsFile = env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!absolutePath(credentialsFile)) throw refuse('GOOGLE_APPLICATION_CREDENTIALS');
  const appCheckAppIds = typeof env.MEMOED_APP_CHECK_APP_IDS === 'string' ? env.MEMOED_APP_CHECK_APP_IDS.split(',') : [];
  if (!validAppCheckAppIds(appCheckAppIds)) throw refuse('MEMOED_APP_CHECK_APP_IDS');
  const catalogFile = env.MEMOED_POLICY_CATALOG_FILE;
  if (!absolutePath(catalogFile)) throw refuse('MEMOED_POLICY_CATALOG_FILE');
  const catalogSha256 = env.MEMOED_POLICY_CATALOG_SHA256;
  if (typeof catalogSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(catalogSha256)) throw refuse('MEMOED_POLICY_CATALOG_SHA256');
  const flag = (name) => {
    if (env[name] === undefined || env[name] === '0') return false;
    if (env[name] === '1') return true;
    throw refuse(name);
  };
  const allowDebugPackage = flag('MEMOED_ALLOW_DEBUG_ANDROID_APP');
  const allowUnverifiedBoot = flag('MEMOED_ANDROID_ALLOW_UNVERIFIED_BOOT');
  const positive = (name, max = Number.MAX_SAFE_INTEGER) => {
    const text = env[name];
    if (text === undefined) return undefined;
    if (!/^[1-9][0-9]{0,15}$/u.test(text) || Number(text) > max) throw refuse(name);
    return Number(text);
  };
  const syncLimits = {};
  for (const [name, key] of Object.entries(syncLimitVariables)) {
    const max = name === 'MEMOED_SYNC_MAX_UPLOAD_BYTES' ? 100 * 1024 * 1024
      : name.startsWith('MEMOED_SYNC_UPLOAD_') ? 2 ** 31 - 1 : Number.MAX_SAFE_INTEGER;
    const parsed = positive(name, max);
    if (parsed !== undefined) syncLimits[key] = parsed;
  }
  // The largest upload must fit the 600 s request limit: first byte + idle allowance +
  // size / minimum rate (defaults: 5 + 30 + 378 = 413 s).
  const pacing = { ...defaultSyncLimits, ...syncLimits };
  if (pacing.uploadFirstByteMs + pacing.uploadIdleMs
    + Math.ceil(pacing.maxUploadBytes / pacing.uploadMinBytesPerSecond) * 1000 > productionRequestTimeoutMs) {
    throw refuse('MEMOED_SYNC_UPLOAD_MIN_BYTES_PER_SECOND');
  }
  const minFreeBytes = env.MEMOED_SYNC_MIN_FREE_BYTES === undefined ? defaultMinFreeBytes : positive('MEMOED_SYNC_MIN_FREE_BYTES');
  const deviceChallengeRate = { ...defaultDeviceChallengeRate,
    ...(env.MEMOED_DEVICE_CHALLENGE_PER_MINUTE === undefined ? {} : { max: positive('MEMOED_DEVICE_CHALLENGE_PER_MINUTE', 10_000) }),
    ...(env.MEMOED_DEVICE_CHALLENGE_PER_DAY === undefined ? {} : { dailyMax: positive('MEMOED_DEVICE_CHALLENGE_PER_DAY', 10_000_000) }) };
  // package=firebaseAppId=signingCertSha256, comma-separated (one entry per Android package).
  const androidApps = typeof env.MEMOED_ANDROID_APPS === 'string' ? env.MEMOED_ANDROID_APPS.split(',').map((entry) => {
    const [packageName, firebaseAppId, signingCertSha256, extra] = entry.split('=');
    return extra === undefined ? { packageName, firebaseAppId, signingCertSha256 } : null;
  }) : [];
  if (!validAndroidApps(androidApps, { allowDebugPackage })
    || !androidApps.every((app) => appCheckAppIds.includes(app.firebaseAppId))) {
    throw refuse('MEMOED_ANDROID_APPS');
  }
  // Optional iOS and web question lanes: comma-separated Firebase app IDs of that platform,
  // each also registered for App Check. Unset or empty (compose passes "") leaves the lane unrouted.
  const optional = (name) => (env[name] === undefined || env[name] === '' ? null : env[name]);
  const platformApps = (name, platform) => {
    if (optional(name) === null) return null;
    const ids = env[name].split(',');
    if (ids.length === 0 || ids.length > 8 || new Set(ids).size !== ids.length
      || !ids.every((id) => new RegExp('^1:[0-9]{1,20}:' + platform + ':[0-9a-f]{1,64}$', 'u').test(id)
        && appCheckAppIds.includes(id))) throw refuse(name);
    return ids;
  };
  const iosApps = platformApps('MEMOED_IOS_APPS', 'ios');
  const allowDebugIosEnrollment = flag('MEMOED_ALLOW_DEBUG_IOS_ENROLLMENT');
  if (allowDebugIosEnrollment && !iosApps) throw refuse('MEMOED_ALLOW_DEBUG_IOS_ENROLLMENT');
  // Accounts (Firebase UIDs) admitted to iOS debug enrollment; empty admits every account.
  const allowedUidText = optional('MEMOED_IOS_DEBUG_ALLOWED_UIDS');
  const allowedUids = allowedUidText === null ? null : allowedUidText.split(',');
  if (allowedUids && (!iosApps || allowedUids.length > 64 || new Set(allowedUids).size !== allowedUids.length
    || !allowedUids.every((uid) => /^[A-Za-z0-9._:-]{1,128}$/u.test(uid)))) throw refuse('MEMOED_IOS_DEBUG_ALLOWED_UIDS');
  const webApps = platformApps('MEMOED_WEB_APPS', 'web');
  const webOrigins = optional('MEMOED_WEB_ORIGINS')?.split(',') ?? null;
  if ((webOrigins === null) !== (webApps === null)) throw refuse(webApps === null ? 'MEMOED_WEB_APPS' : 'MEMOED_WEB_ORIGINS');
  if (webOrigins && !validWebOrigins(webOrigins)) throw refuse('MEMOED_WEB_ORIGINS');
  const judgeKey = optional('MEMOED_JUDGE_AUTHORITY_PROXY_KEY');
  const judgeOperators = optional('MEMOED_JUDGE_WEB_OPERATOR_UIDS')?.split(',') ?? [];
  if (judgeKey && (!webApps || !/^[A-Za-z0-9_-]{32,128}$/.test(judgeKey))) throw refuse('MEMOED_JUDGE_AUTHORITY_PROXY_KEY');
  if ((!judgeKey && judgeOperators.length) || judgeOperators.length > 64
    || new Set(judgeOperators).size !== judgeOperators.length
    || !judgeOperators.every(uid => /^[A-Za-z0-9._:-]{1,128}$/.test(uid))) throw refuse('MEMOED_JUDGE_WEB_OPERATOR_UIDS');
  const originalsRoot = env.MEMOED_SYNC_ORIGINALS_DIR;
  if (!absolutePath(originalsRoot)) throw refuse('MEMOED_SYNC_ORIGINALS_DIR');
  const keyFile = env.MEMOED_RELAY_SIGNING_KEY_FILE;
  const keyId = env.MEMOED_RELAY_SIGNER_KEY_ID;
  if ((keyFile === undefined) !== (keyId === undefined)) {
    throw refuse(keyFile === undefined ? 'MEMOED_RELAY_SIGNING_KEY_FILE' : 'MEMOED_RELAY_SIGNER_KEY_ID');
  }
  if (keyFile !== undefined && !absolutePath(keyFile)) throw refuse('MEMOED_RELAY_SIGNING_KEY_FILE');
  return {
    host, port: Number(portText), projectId, credentialsFile, appCheckAppIds, androidApps, originalsRoot,
    allowDebugPackage, allowUnverifiedBoot, syncLimits, minFreeBytes, deviceChallengeRate,
    // Present only when the lane is configured, so the Android-only configuration keeps its shape.
    ...(iosApps ? { ios: { appIds: iosApps, allowDebugEnrollment: allowDebugIosEnrollment,
      ...(allowedUids ? { allowedUids } : {}) } } : {}),
    ...(webApps ? { web: { appIds: webApps, origins: webOrigins,
      ...(judgeKey ? { judgeAdmission: { key: judgeKey, operators: judgeOperators } } : {}) } } : {}),
    policyCatalog: { file: catalogFile, sha256: catalogSha256 },
    relaySigner: keyFile === undefined ? null : { keyFile, keyId },
  };
}

// Starts the service and returns { origin, close }. Nothing is listening when it throws.
export async function startAuthority({ env = process.env, log = () => {} } = {}) {
  const config = readServeConfig(env);
  let catalog;
  try { catalog = loadPolicyCatalog(config.policyCatalog); }
  catch (error) { throw refuse('MEMOED_POLICY_CATALOG_FILE', error.code ?? 'invalid_policy_catalog'); }
  if (config.relaySigner) {
    // Validated so a bad key fails now, but relay provisioning has no production
    // confirmation verifier, so the signer is not mounted.
    try { await loadRelaySigner(config.relaySigner); }
    catch { throw refuse('MEMOED_RELAY_SIGNING_KEY_FILE', 'invalid_relay_signer'); }
  }
  let service;
  try {
    service = await createProductionAuthorityService({ projectId: config.projectId, credentialsFile: config.credentialsFile,
      appCheckAppIds: config.appCheckAppIds, policies: catalog.policies, androidApps: config.androidApps,
      originalsRoot: config.originalsRoot, log, syncLimits: config.syncLimits, minFreeBytes: config.minFreeBytes,
      allowDebugPackage: config.allowDebugPackage, allowUnverifiedBoot: config.allowUnverifiedBoot,
      deviceChallengeRate: config.deviceChallengeRate,
      ...(config.ios ? { ios: config.ios } : {}), ...(config.web ? { web: config.web } : {}) });
  } catch (error) {
    if (error?.code === 'invalid_original_store') throw refuse('MEMOED_SYNC_ORIGINALS_DIR', error.code);
    if (error?.code === 'invalid_firebase_credentials') throw refuse('GOOGLE_APPLICATION_CREDENTIALS', error.code);
    if (error?.code === 'invalid_firebase_config') throw refuse('MEMOED_FIREBASE_PROJECT_ID', error.code);
    throw error;
  }
  let origin;
  try { origin = await service.listen(config.port, config.host); }
  catch (error) { await service.close(); throw error; }
  // Relaxations are stated at every start so they are not left on unnoticed.
  const warnings = [
    ...(config.allowDebugPackage ? ['debug_android_app_allowed'] : []),
    ...(config.allowUnverifiedBoot ? ['android_unverified_boot_allowed'] : []),
    ...(config.ios?.allowDebugEnrollment ? ['debug_ios_enrollment_allowed'] : []),
  ];
  for (const warning of warnings) log({ event: 'authority_warning', warning, at: new Date().toISOString() });
  log({
    event: 'authority_listening', origin, projectId: config.projectId, appCheckApps: config.appCheckAppIds.length,
    warnings, syncLimits: config.syncLimits, minFreeBytes: config.minFreeBytes, deviceChallengeRate: config.deviceChallengeRate,
    policyCatalogSha256: catalog.sha256, policies: catalog.policies.length,
    androidPackages: config.androidApps.map((app) => app.packageName),
    routes: ['/v0/authority', '/v0/android-question-verification',
      ...(config.ios ? ['/v0/ios-question-verification'] : []), ...(config.web ? ['/v0/web-question-verification'] : []),
      '/v0/sync', '/v0/sync-original', '/healthz'],
    ...(config.web ? { webOrigins: config.web.origins } : {}),
    ...(config.ios ? { iosDebugAllowedUids: config.ios.allowedUids?.length ?? 'all' } : {}),
    closed: { windowsQuestionVerification: 'not_routed', relayProvisioning: 'not_routed',
      ...(config.ios ? {} : { iosQuestionVerification: 'not_routed' }), ...(config.web ? {} : { webQuestionVerification: 'not_routed' }) },
    limits: { androidQuestionObservation: 'device_signed_receipt; provider usage not observed by the server',
      ...(config.ios ? { iosDeviceKey: 'debug enrollment; key storage not attested' } : {}),
      ...(config.web ? { webDeviceKey: 'WebCrypto non-extractable key; not hardware attested' } : {}) },
  });
  return { origin, close: () => service.close() };
}

const configCodes = new Set(['invalid_serve_config', 'invalid_policy_catalog', 'invalid_relay_signer',
  'invalid_firebase_credentials', 'invalid_firebase_config', 'invalid_original_store']);

function publicCode(error) {
  const code = error?.code;
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/u.test(code) ? code : 'startup_failed';
}

// Last-resort handlers: a structured log line (error code only), a bounded graceful close,
// then exit 1 so the container restart policy starts a fresh process.
// The close timer is not unref'd: it must keep the process alive long enough to exit(1)
// even when close() never settles. exit(1) runs whatever logging or closing throws.
export function installCrashHandlers({ log, close, exit = process.exit, timeoutMs = 10_000,
  register = (event, handler) => process.on(event, handler) }) {
  let crashing = false;
  async function onUncaught(error, origin) {
    if (crashing) return;
    crashing = true;
    try {
      const code = error?.code;
      const name = error?.name;
      try {
        log({ event: 'uncaught_exception', at: new Date().toISOString(),
          origin: typeof origin === 'string' && /^[A-Za-z]{1,40}$/u.test(origin) ? origin : 'unknown',
          name: typeof name === 'string' && /^[A-Za-z]{1,40}$/u.test(name) ? name : 'unknown',
          error: typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/u.test(code) ? code : 'unknown' });
      } catch { /* logging must not stop the exit */ }
      let timer;
      await Promise.race([Promise.resolve().then(close), new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); })])
        .catch(() => {}).finally(() => clearTimeout(timer));
    } finally {
      exit(1);
    }
  }
  register('uncaughtException', (error, origin) => onUncaught(error, origin));
  register('unhandledRejection', (reason) => onUncaught(reason, 'unhandledRejection'));
  return { onUncaught };
}

async function main() {
  const emit = (stream, record) => stream.write(JSON.stringify(record) + '\n');
  let running;
  try {
    running = await startAuthority({ log: (record) => emit(process.stdout, record) });
  } catch (error) {
    emit(process.stderr, { event: 'authority_refused', error: publicCode(error),
      ...(typeof error?.field === 'string' ? { field: error.field } : {}) });
    process.exit(configCodes.has(error?.code) ? exitConfig : 1);
  }
  installCrashHandlers({ log: (record) => emit(process.stderr, record), close: () => running.close() });
  let stopping = false;
  const stop = (signal) => {
    if (stopping) process.exit(1);
    stopping = true;
    emit(process.stdout, { event: 'authority_stopping', signal });
    setTimeout(() => {
      emit(process.stderr, { event: 'authority_stop_timeout' });
      process.exit(1);
    }, shutdownTimeoutMs).unref();
    running.close().then(() => {
      emit(process.stdout, { event: 'authority_stopped' });
      process.exit(0);
    }, (error) => {
      emit(process.stderr, { event: 'authority_stop_failed', error: publicCode(error) });
      process.exit(1);
    });
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) await main();
