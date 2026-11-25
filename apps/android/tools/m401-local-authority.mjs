// Local synthetic authority for the M4-01 Android debug entry points (EnrollmentActivity, SyncDebugActivity in
// mode=emulator). It composes the server's own modules on the demo Firebase ports (Auth and Firestore emulators):
// Key Attestation enrollment, device proofs, signed question receipts and account Sync with on-disk originals.
// Only the App Check check is synthetic (a fixed token), because the emulators have no App Check.
//
//   FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:<auth> FIRESTORE_EMULATOR_HOST=127.0.0.1:<firestore> \
//   node apps/android/tools/m401-local-authority.mjs --server-src <server>/src --port 22630 \
//     --signing-cert-sha256 <debug signing certificate SHA-256, lowercase hex> --originals <empty dir>
//
// Devices reach it with `adb reverse tcp:<port> tcp:<port>` and `adb reverse tcp:<auth> tcp:<auth>`.
// The attestation status list is fetched from Google (read-only); nothing else leaves the machine.
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const { values } = parseArgs({ options: {
  'server-src': { type: 'string' }, port: { type: 'string', default: '22630' },
  'project-id': { type: 'string', default: 'demo-memoed-m401' },
  'firebase-app-id': { type: 'string', default: '1:000000000000:android:0000000000000000' },
  'signing-cert-sha256': { type: 'string' }, originals: { type: 'string' },
  'app-check-token': { type: 'string', default: 'm401-synthetic-app-check' },
} });
const src = resolve(values['server-src'] ?? '');
const load = (name) => import(pathToFileURL(join(src, name)));
const [{ createDemoFirebasePorts }, { createAuthority }, { createAuthorityHttpServer }, { createPairProofStore },
  { createAndroidKeyAttestation, createAttestationStatusList }, { createAndroidQuestionVerifier },
  { createAndroidDeviceEnrollment }, { createSyncRoutes }, { createSelectedSync }, { createOriginalStore }] = await Promise.all([
  'auth.mjs', 'authority.mjs', 'main.mjs', 'device-proof.mjs', 'android-attestation.mjs', 'android-receipt.mjs',
  'provisioning.mjs', 'sync-routes.mjs', 'sync.mjs', 'original-store.mjs'].map(load));

const log = (entry) => console.log(JSON.stringify(entry));
const clock = Date.now;
const token = values['app-check-token'];
const firebaseAppId = values['firebase-app-id'];
const apps = [{ packageName: 'co.twoweeks.memoedagent.debug', firebaseAppId, signingCertSha256: values['signing-cert-sha256'] }];
const policies = JSON.parse(readFileSync(join(src, '../../deploy/server/config/policies.example.json'), 'utf8')).policies;
const originalsRoot = resolve(values.originals ?? '');
mkdirSync(originalsRoot, { recursive: true, mode: 0o700 });

let proofStore;
const ports = await createDemoFirebasePorts({
  projectId: values['project-id'], clock,
  createDeviceVerifier(store) { proofStore = createPairProofStore({ store, clock }); return proofStore.verify; },
  verifyAppCheck: async (appCheck) => appCheck === token,
  verifyAndroidAppCheck: async (appCheck, binding) => appCheck === token && binding.firebaseAppId === firebaseAppId,
});
const { store } = ports;
const authority = createAuthority({ store, policies, clock });
const attestation = createAndroidKeyAttestation({ store, apps, statusList: createAttestationStatusList({ clock, log }), clock,
  allowDebugPackage: true });
const enroll = createAndroidDeviceEnrollment({ store, clock, verifyEnrollment: attestation.verifyEnrollment });
const relayRoutes = new Map([
  ['issue_android_enrollment_challenge', { ownerOnly: true, execute: (actor, command) => attestation.issueChallenge(actor, command) }],
  ['register_android_device', { ownerOnly: true, async execute(actor, command) {
    try { return await enroll(actor, command.selection); }
    catch (error) { log({ event: 'enrollment_refused', reason: error?.reason ?? error?.code ?? 'unknown' }); throw error; }
  } }],
  ['issue_device_challenge', { ownerOnly: true, execute(actor, command) {
    if (command.role !== 'android_requester') throw Object.assign(new Error('invalid_proof_scope'), { code: 'invalid_proof_scope' });
    return proofStore.challenge({ ownerId: actor.ownerId, workspaceId: command.workspaceId, sessionId: command.sessionId, role: command.role });
  } }],
]);
const originals = await createOriginalStore({ root: originalsRoot });
const http = createAuthorityHttpServer({
  authority, relayRoutes, windowsQuestionRoute: false, healthPath: '/healthz', log,
  androidQuestionVerification: createAndroidQuestionVerifier({ store, apps, clock }),
  sync: { authenticateAccount: ports.authenticateAccount,
    routes: createSyncRoutes({ store, authority, sync: createSelectedSync({ store, clock }), originals, clock, log }) },
  authenticate: ports.authenticate, authenticateOwner: ports.authenticateOwner,
});
const origin = await http.listen(Number(values.port), '127.0.0.1');
log({ event: 'm401_local_authority_listening', origin, projectId: values['project-id'], firebaseAppId,
  packages: apps.map((app) => app.packageName), appCheck: 'synthetic' });
const stop = async () => { await http.close(); await ports.close(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
