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

function createAuthenticator({ adminAuth, projectId, authEmulatorHost, firestoreEmulatorHost, verifyDevice, verifyAppCheck, clock }) {
  const tokenCurrent = (claims) => {
    const nowMs = clock();
    return claims?.aud === projectId && requiredString(claims.uid, 128) && Number.isSafeInteger(claims.exp)
      && Number.isSafeInteger(nowMs) && nowMs >= 0 && nowMs < claims.exp * 1000;
  };

  return async function authenticate({ authorization, appCheckToken, proof, bodySha256 }) {
    if (!emulatorEnvironmentMatches(authEmulatorHost, firestoreEmulatorHost)) throw failure('invalid_emulator_config');
    if (!requiredString(authorization, 8_192) || !/^Bearer [A-Za-z0-9_.-]+$/u.test(authorization)) {
      throw failure('authentication_required');
    }
    let claims;
    try {
      claims = await adminAuth.verifyIdToken(authorization.slice(7), true);
    } catch {
      throw failure('authentication_required');
    }
    if (!tokenCurrent(claims)) throw failure('authentication_required');

    let evidence;
    try {
      if (requiredString(appCheckToken, 8_192) && requiredString(proof, 8_192)
        && await verifyAppCheck(appCheckToken, { ownerId: claims.uid }) === true) {
        evidence = await verifyDevice({ ownerId: claims.uid, bodySha256, proof });
      }
    } catch {
      throw failure('authority_denied');
    }
    if (!requiredString(evidence?.requesterId, 128)) throw failure('authority_denied');
    if (!emulatorEnvironmentMatches(authEmulatorHost, firestoreEmulatorHost)) throw failure('invalid_emulator_config');
    if (!tokenCurrent(claims)) throw failure('authentication_required');
    return { ownerId: claims.uid, requesterId: evidence.requesterId, explicitRequest: evidence.explicitRequest === true };
  };
}

export async function createDemoFirebasePorts({
  projectId, authEmulatorHost = process.env.FIREBASE_AUTH_EMULATOR_HOST,
  firestoreEmulatorHost = process.env.FIRESTORE_EMULATOR_HOST, verifyDevice, verifyAppCheck, clock = Date.now,
}) {
  if (!demoProject(projectId) || !loopbackEndpoint(authEmulatorHost) || !loopbackEndpoint(firestoreEmulatorHost)
    || !emulatorEnvironmentMatches(authEmulatorHost, firestoreEmulatorHost)
    || typeof verifyDevice !== 'function' || typeof verifyAppCheck !== 'function') {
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
    const authenticate = createAuthenticator({ adminAuth, projectId, authEmulatorHost, firestoreEmulatorHost,
      verifyDevice, verifyAppCheck, clock });
    return {
      authenticate,
      store: createFirestoreAuthorityStore(database),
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
