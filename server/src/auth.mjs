import { randomUUID } from 'node:crypto';
import { deleteApp, initializeApp } from 'firebase-admin/app';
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

function requiredString(value, maxLength) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function createAuthenticators({
  adminAuth, projectId, authEmulatorHost, firestoreEmulatorHost, verifyDevice, verifyAppCheck, verifyAndroidAppCheck, clock,
}) {
  function requireCurrent(claims) {
    if (!emulatorEnvironmentMatches(authEmulatorHost, firestoreEmulatorHost)) throw failure('invalid_emulator_config');
    const nowMs = clock();
    if (claims?.aud !== projectId || !requiredString(claims.uid, 128) || !Number.isSafeInteger(claims.exp)
      || !Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs >= claims.exp * 1000) {
      throw failure('authentication_required');
    }
  }

  async function identify({ authorization, appCheckToken }) {
    if (!emulatorEnvironmentMatches(authEmulatorHost, firestoreEmulatorHost)) throw failure('invalid_emulator_config');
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
    if (!verified) throw failure('authority_denied');
    requireCurrent(claims);
    return claims;
  }

  return {
    // Only the fixed provisioning and device-challenge operations use this port.
    async authenticateOwner(request) {
      const claims = await identify(request);
      return { ownerId: claims.uid };
    },
    async authenticate(request) {
      const claims = await identify(request);
      let evidence;
      try {
        if (requiredString(request.proof, 8_192)) {
          evidence = await verifyDevice({ ownerId: claims.uid, bodySha256: request.bodySha256, proof: request.proof });
        }
      } catch { throw failure('authority_denied'); }
      if (!requiredString(evidence?.requesterId, 128)) throw failure('authority_denied');
      requireCurrent(claims);
      const actor = { ownerId: claims.uid, requesterId: evidence.requesterId, explicitRequest: evidence.explicitRequest === true };
      if (evidence.role === undefined) return actor;
      if (evidence.ownerId !== claims.uid || !['requester', 'companion', 'android_requester'].includes(evidence.role)) {
        throw failure('authority_denied');
      }
      if (evidence.role === 'android_requester') {
        let verified;
        try {
          verified = requiredString(evidence.firebaseAppId, 128) && await verifyAndroidAppCheck?.(request.appCheckToken,
            { ownerId: claims.uid, firebaseAppId: evidence.firebaseAppId }) === true;
        } catch { throw failure('authority_denied'); }
        if (!verified) throw failure('authority_denied');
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
  verifyAndroidAppCheck, clock = Date.now,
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
    const authenticators = createAuthenticators({ adminAuth, projectId, authEmulatorHost, firestoreEmulatorHost,
      verifyDevice: deviceVerifier, verifyAppCheck, verifyAndroidAppCheck, clock });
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
