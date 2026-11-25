import { createPrivateKey, randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { cert, deleteApp, initializeApp } from 'firebase-admin/app';
import { getAppCheck } from 'firebase-admin/app-check';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

import { createFirestoreAuthorityStore } from './firestore-store.mjs';

function demoProject(projectId) {
  return typeof projectId === 'string' && projectId.length > 5 && projectId.startsWith('demo-')
    && !/[^a-z0-9-]/u.test(projectId);
}

function emulatorEnvironmentMatches(authEmulatorHost, firestoreEmulatorHost) {
  return process.env.FIREBASE_AUTH_EMULATOR_HOST === authEmulatorHost
    && process.env.FIRESTORE_EMULATOR_HOST === firestoreEmulatorHost;
}
function loopbackEndpoint(value) {
  if (typeof value !== 'string') return false;
  const endpoint = /^127\.0\.0\.1:([0-9]{1,5})$/u.exec(value);
  if (endpoint?.[0] !== value) return false;
  const port = Number(endpoint[1]);
  return port >= 1 && port <= 65_535;
}

function failure(code) {
  return Object.assign(new Error(code), { code });
}

// A refusal after the ID token and App Check were verified names the account, so the HTTP
// layer can record it against that account's run (never in the response).
function refusedFor(ownerId, code = 'authority_denied') {
  return Object.assign(failure(code), { ownerId });
}

const deviceRoles = ['android_requester', 'ios_requester', 'web_requester'];

function requiredString(value, maxLength) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

// requireEnvironment runs before and after every external verification. The demo
// port requires its exact emulator hosts; the production port requires that none are set.
function createAuthenticators({
  adminAuth, projectId, requireEnvironment, verifyDevice, verifyAppCheck, verifyAndroidAppCheck, verifyIosAppCheck,
  verifyWebAppCheck, clock,
}) {
  // Each enrolled device role's App Check token must come from the app it enrolled.
  const deviceAppCheck = new Map([['android_requester', verifyAndroidAppCheck], ['ios_requester', verifyIosAppCheck],
    ['web_requester', verifyWebAppCheck]]);
  async function verifyDeviceAppCheck(role, token, binding) {
    const verify = deviceAppCheck.get(role);
    try {
      return typeof verify === 'function' && requiredString(binding?.firebaseAppId, 128)
        && await verify(token, binding) === true;
    } catch { return false; }
  }
  function requireCurrent(claims) {
    requireEnvironment();
    const nowMs = clock();
    if (claims?.aud !== projectId || !requiredString(claims.uid, 128) || !Number.isSafeInteger(claims.exp)
      || !Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs >= claims.exp * 1000) {
      throw failure('authentication_required');
    }
  }

  async function identify({ authorization, appCheckToken }) {
    requireEnvironment();
    if (!requiredString(authorization, 8_192) || !/^Bearer [A-Za-z0-9_.-]+$/u.test(authorization)) {
      throw failure('authentication_required');
    }
    let claims;
    try { claims = await adminAuth.verifyIdToken(authorization.slice(7), true); }
    catch { throw failure('authentication_required'); }
    requireCurrent(claims);

    let verified;
    try {
      verified = requiredString(appCheckToken, 8_192) && await verifyAppCheck(appCheckToken, { ownerId: claims.uid }) === true;
    } catch { throw failure('authority_denied'); }
    // No account is named here: without a valid App Check token the caller may not even be the app.
    if (!verified) throw failure('authority_denied');
    requireCurrent(claims);
    return claims;
  }

  return {
    // Account-based routes (selected Sync): a Google sign-in account with App Check.
    async authenticateAccount(request) {
      const claims = await identify(request);
      if (claims.firebase?.sign_in_provider !== 'google.com') throw failure('account_required');
      // auth_time lets a lost Sync device secret be replaced only after a recent sign-in.
      return { ownerId: claims.uid, ...(Number.isSafeInteger(claims.auth_time) ? { authTimeSec: claims.auth_time } : {}) };
    },
    // Only the fixed provisioning and device-challenge operations use this port.
    async authenticateOwner(request) {
      const claims = await identify(request);
      return { ownerId: claims.uid };
    },
    // Enrollment of an iOS or web device: the request's App Check token must come from
    // the app the device names.
    verifyDeviceAppCheck,
    async authenticate(request) {
      const claims = await identify(request);
      let evidence;
      try {
        if (requiredString(request.proof, 8_192)) {
          evidence = await verifyDevice({ ownerId: claims.uid, bodySha256: request.bodySha256, proof: request.proof });
        }
      } catch { throw refusedFor(claims.uid); }
      if (!requiredString(evidence?.requesterId, 128)) throw refusedFor(claims.uid);
      requireCurrent(claims);
      const actor = { ownerId: claims.uid, requesterId: evidence.requesterId, explicitRequest: evidence.explicitRequest === true };
      if (evidence.role === undefined) return actor;
      if (evidence.ownerId !== claims.uid || !['requester', 'companion', ...deviceRoles].includes(evidence.role)) {
        throw refusedFor(claims.uid);
      }
      if (deviceRoles.includes(evidence.role)) {
        const verified = await verifyDeviceAppCheck(evidence.role, request.appCheckToken,
          { ownerId: claims.uid, firebaseAppId: evidence.firebaseAppId });
        if (!verified) throw refusedFor(claims.uid);
        requireCurrent(claims);
      }
      return {
        ...actor, role: evidence.role, workspaceId: evidence.workspaceId, generation: evidence.generation,
        ...(evidence.role === 'companion'
          ? { companionSessionId: evidence.companionSessionId }
          : { requesterSessionId: evidence.requesterSessionId }),
      };
    },
  };
}

export async function createDemoFirebasePorts({
  projectId, authEmulatorHost = process.env.FIREBASE_AUTH_EMULATOR_HOST,
  firestoreEmulatorHost = process.env.FIRESTORE_EMULATOR_HOST, verifyDevice, createDeviceVerifier, verifyAppCheck,
  verifyAndroidAppCheck, verifyIosAppCheck, verifyWebAppCheck, clock = Date.now,
}) {
  if (!demoProject(projectId) || !loopbackEndpoint(authEmulatorHost) || !loopbackEndpoint(firestoreEmulatorHost)
    || !emulatorEnvironmentMatches(authEmulatorHost, firestoreEmulatorHost)
    || !(typeof verifyDevice === 'function' || typeof createDeviceVerifier === 'function')
    || typeof verifyAppCheck !== 'function') {
    throw failure('invalid_emulator_config');
  }

  // Auth captures the emulator host when the SDK instance is created.
  // Both clients are created here after checking their shared demo environment.
  const app = initializeApp({ projectId }, 'memoed-demo-authority-' + randomUUID());
  let database;
  try {
    const adminAuth = getAuth(app);
    database = getFirestore(app);
    database.settings({ host: firestoreEmulatorHost, ssl: false });
    const store = createFirestoreAuthorityStore(database);
    const deviceVerifier = createDeviceVerifier ? createDeviceVerifier(store) : verifyDevice;
    if (typeof deviceVerifier !== 'function') throw failure('invalid_emulator_config');
    const requireEnvironment = () => {
      if (!emulatorEnvironmentMatches(authEmulatorHost, firestoreEmulatorHost)) throw failure('invalid_emulator_config');
    };
    const authenticators = createAuthenticators({ adminAuth, projectId, requireEnvironment,
      verifyDevice: deviceVerifier, verifyAppCheck, verifyAndroidAppCheck, verifyIosAppCheck, verifyWebAppCheck, clock });
    return {
      ...authenticators,
      store,
      async close() {
        try { await database.terminate(); }
        finally { await deleteApp(app); }
      },
    };
  } catch (error) {
    try { await database?.terminate(); }
    finally { await deleteApp(app); }
    throw error;
  }
}

// Any of these switches firebase-admin (or a Google client it loads) to an
// emulator. The Auth emulator also disables ID token signature checks, so the
// production port refuses to start, and refuses every request, while one is set.
export const firebaseEmulatorVariables = Object.freeze([
  'FIREBASE_AUTH_EMULATOR_HOST', 'FIRESTORE_EMULATOR_HOST', 'FIREBASE_EMULATOR_HUB',
  'FIREBASE_STORAGE_EMULATOR_HOST', 'FIREBASE_DATABASE_EMULATOR_HOST', 'STORAGE_EMULATOR_HOST',
]);

export function productionProject(projectId) {
  return typeof projectId === 'string' && /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/u.test(projectId) && !projectId.startsWith('demo-');
}

export function emulatorConfigured(env) {
  return firebaseEmulatorVariables.some((name) => Object.hasOwn(env, name));
}

const appIdPattern = /^1:([0-9]{1,20}):(android|ios|web):[0-9a-f]{1,64}$/u;

// Accepts the list of registered Firebase app IDs. All IDs must be
// distinct and belong to one project number.
export function validAppCheckAppIds(appIds) {
  if (!Array.isArray(appIds) || appIds.length === 0 || appIds.length > 32 || new Set(appIds).size !== appIds.length) return false;
  const numbers = new Set();
  for (const appId of appIds) {
    const match = typeof appId === 'string' ? appIdPattern.exec(appId) : null;
    if (!match) return false;
    numbers.add(match[1]);
  }
  return numbers.size === 1;
}

// The decoded token is already signature-, expiry-, issuer- and audience-checked
// by firebase-admin for this project. This only narrows it to registered apps.
export function createAppCheckVerifiers({ appCheck, appIds }) {
  if (typeof appCheck?.verifyToken !== 'function' || !validAppCheckAppIds(appIds)) throw failure('invalid_firebase_config');
  const allowed = new Set(appIds);
  async function verifiedAppId(token) {
    if (!requiredString(token, 8_192)) return null;
    const result = await appCheck.verifyToken(token);
    const appId = result?.appId;
    return allowed.has(appId) && result.token?.app_id === appId && result.token?.sub === appId ? appId : null;
  }
  // The token's app is the one the device enrolled, on the device's platform.
  async function platformAppCheck(token, { firebaseAppId } = {}, platform) {
    const appId = await verifiedAppId(token);
    return appId !== null && appId === firebaseAppId && appIdPattern.exec(appId)[2] === platform;
  }
  return {
    async verifyAppCheck(token) {
      return await verifiedAppId(token) !== null;
    },
    verifyAndroidAppCheck: (token, binding) => platformAppCheck(token, binding, 'android'),
    verifyIosAppCheck: (token, binding) => platformAppCheck(token, binding, 'ios'),
    verifyWebAppCheck: (token, binding) => platformAppCheck(token, binding, 'web'),
  };
}

// Reads a service account key without echoing any of its content in errors.
function readServiceAccount(credentialsFile, projectId) {
  if (typeof credentialsFile !== 'string' || !isAbsolute(credentialsFile)) throw failure('invalid_firebase_credentials');
  let account;
  try {
    const status = statSync(credentialsFile);
    if (!status.isFile() || status.size === 0 || status.size > 16_384) throw new Error('size');
    account = JSON.parse(readFileSync(credentialsFile, 'utf8'));
    createPrivateKey(account.private_key);
  } catch { throw failure('invalid_firebase_credentials'); }
  if (account?.type !== 'service_account' || account.project_id !== projectId
    || !requiredString(account.client_email, 320) || !requiredString(account.private_key, 8_192)) {
    throw failure('invalid_firebase_credentials');
  }
  return account;
}

// Production Firebase: real Auth ID token verification with revocation checks,
// App Check through firebase-admin, and Firestore in the configured project.
// It never shares an app, a check or an environment with createDemoFirebasePorts.
export async function createProductionFirebasePorts({
  projectId, credentialsFile, appCheckAppIds, createDeviceVerifier, clock = Date.now, env = process.env,
}) {
  if (!productionProject(projectId) || emulatorConfigured(env) || !validAppCheckAppIds(appCheckAppIds)
    || typeof createDeviceVerifier !== 'function' || typeof clock !== 'function') {
    throw failure('invalid_firebase_config');
  }
  const account = readServiceAccount(credentialsFile, projectId);
  const app = initializeApp({ credential: cert(account), projectId }, 'memoed-authority-' + randomUUID());
  let database;
  try {
    const adminAuth = getAuth(app);
    database = getFirestore(app);
    const store = createFirestoreAuthorityStore(database);
    const deviceVerifier = createDeviceVerifier(store);
    if (typeof deviceVerifier !== 'function') throw failure('invalid_firebase_config');
    const { verifyAppCheck, verifyAndroidAppCheck, verifyIosAppCheck, verifyWebAppCheck } = createAppCheckVerifiers({
      appCheck: getAppCheck(app), appIds: appCheckAppIds });
    const requireEnvironment = () => {
      if (emulatorConfigured(env)) throw failure('invalid_firebase_config');
    };
    const authenticators = createAuthenticators({ adminAuth, projectId, requireEnvironment,
      verifyDevice: deviceVerifier, verifyAppCheck, verifyAndroidAppCheck, verifyIosAppCheck, verifyWebAppCheck, clock });
    return {
      ...authenticators,
      store,
      async close() {
        try { await database.terminate(); }
        finally { await deleteApp(app); }
      },
    };
  } catch (error) {
    try { await database?.terminate(); }
    finally { await deleteApp(app); }
    throw error;
  }
}

// Read access to the production Firestore for operator tools (the authority export).
// Same project, credential and emulator checks as the service port; no Auth or App Check.
export async function openProductionFirestore({ projectId, credentialsFile, env = process.env }) {
  if (!productionProject(projectId) || emulatorConfigured(env)) throw failure('invalid_firebase_config');
  const account = readServiceAccount(credentialsFile, projectId);
  const app = initializeApp({ credential: cert(account), projectId }, 'memoed-export-' + randomUUID());
  const database = getFirestore(app);
  return {
    store: createFirestoreAuthorityStore(database),
    async close() {
      try { await database.terminate(); }
      finally { await deleteApp(app); }
    },
  };
}
