import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { pipeline } from 'node:stream/promises';

import { createDemoFirebasePorts, createProductionFirebasePorts } from './auth.mjs';
import { androidQuestionOperations, androidQuestionPath, createAndroidQuestionVerification } from './android-question.mjs';
import { createAuthority } from './authority.mjs';
import { createPairProofStore } from './device-proof.mjs';
import { createAndroidKeyAttestation, createAttestationStatusList } from './android-attestation.mjs';
import { createAndroidQuestionVerifier } from './android-receipt.mjs';
import { createRateLimiter, limitOwnerRoute } from './limits.mjs';
import { createMailboxRoutes, purgeMailboxes } from './mailbox.mjs';
import { createProductionMaintenance } from './maintenance.mjs';
import { createOriginalStore } from './original-store.mjs';
import { createSyncRoutes, syncMaxBodyBytes, syncOperations, syncOriginalPath, syncPath } from './sync-routes.mjs';
import { createSelectedSync } from './sync.mjs';
import { createAndroidDeviceEnrollment, createProvisioning } from './provisioning.mjs';
import { createCapabilityRelay, checkSigner, exportSigningKeys } from './relay.mjs';
import { createWindowsQuestionVerification, windowsQuestionOperations, windowsQuestionPath } from './windows-question.mjs';

const path = '/v0/authority';
const maxBodyBytes = 65_536;
const operations = new Set([
  'register_scope', 'snapshot', 'acquire_lease', 'register_ptt_query', 'claim_measurement',
  'reserve', 'claim_dispatch', 'release', 'revoke', 'completed_question_snapshot', 'settle_question',
]);
const publicErrors = new Map([
  ['provisioning_denied', 403], ['invalid_proof_scope', 403],
  ['authentication_required', 401], ['route_not_found', 404], ['method_not_allowed', 405],
  ['invalid_content_type', 415], ['body_too_large', 413],
  ['invalid_request', 400], ['invalid_outcome', 400], ['invalid_capture_manifest', 400],
  ['outcome_conflict', 409], ['capture_grant_conflict', 409], ['authority_denied', 403], ['policy_denied', 403],
  ['stale_authority', 409], ['stale_query', 409], ['stale_sequence', 409], ['stale_lease', 409], ['expired', 409],
  ['lease_conflict', 409], ['request_conflict', 409], ['scope_conflict', 409],
  ['idempotency_conflict', 409], ['step_conflict', 409], ['step_not_ready', 409],
  ['budget_exhausted', 409], ['binding_mismatch', 409], ['capture_binding_mismatch', 409],
  ['claim_closed', 409], ['measurement_required', 409], ['unresolved_run', 409],
  ['explicit_request_required', 403],
  ['question_verifier_unavailable', 503], ['question_observation_unverified', 403], ['invalid_measurement', 409],
  ['account_required', 403], ['source_conflict', 409], ['sync_commit_conflict', 409], ['sync_original_mismatch', 409],
  ['sync_original_not_uploaded', 409], ['sync_original_unavailable', 404], ['rate_limited', 429],
  ['sync_quota_exceeded', 409], ['sync_storage_unavailable', 507], ['device_exists', 409],
  ['upload_too_slow', 408], ['recent_login_required', 403], ['upload_aborted', 400],
]);
// Paths that appear in request logs; anything else is logged as "unrouted".
const loggedPaths = new Set(['/v0/authority', '/v0/android-question-verification', '/v0/windows-question-verification',
  '/v0/sync', '/v0/sync-original', '/healthz']);
const bodyDeadlineMs = 15_000;

function rejected(code) {
  return Object.assign(new Error(code), { code });
}

function reply(response, statusCode, body, allow = 'POST') {
  const json = JSON.stringify(body);
  if (typeof body?.error === 'string') response.memoedError = body.error;
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'connection': 'close',
    ...(statusCode === 405 ? { allow } : {}),
  });
  response.end(json);
}

async function parseCommand(request, admittedOperations, limit = maxBodyBytes) {
  const type = request.headers['content-type'] ?? '';
  if (!/^application\/json(?:;\s*charset=utf-8)?$/iu.test(type)) throw rejected('invalid_content_type');
  if (Number(request.headers['content-length'] ?? 0) > limit) throw rejected('body_too_large');

  const chunks = [];
  let bytes = 0;
  // JSON bodies keep a 15 s receipt deadline even when the server allows long uploads.
  const deadline = setTimeout(() => request.destroy(), bodyDeadlineMs);
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      bytes += chunk.length;
      if (bytes > limit) throw rejected('body_too_large');
      chunks.push(chunk);
    }
  } finally { clearTimeout(deadline); }
  const body = Buffer.concat(chunks, bytes);
  let command;
  try {
    command = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    throw rejected('invalid_request');
  }
  if (!command || !admittedOperations.has(command.operation) || Object.hasOwn(command, 'ownerId')) {
    throw rejected('invalid_request');
  }
  return { command, bodySha256: createHash('sha256').update(body).digest('hex') };
}

async function serveSync(request, response, sync) {
  const credentials = { authorization: request.headers.authorization, appCheckToken: request.headers['x-firebase-appcheck'] };
  if (request.url === syncPath) {
    if (request.method !== 'POST') throw rejected('method_not_allowed');
    // Authenticate before reading the body.
    const account = await sync.authenticateAccount(credentials);
    const { command } = await parseCommand(request, syncOperations, syncMaxBodyBytes);
    reply(response, 200, { result: await sync.routes.execute(account, command, request.headers) });
    return;
  }
  if (request.method === 'POST') {
    // Authenticate before reading any of a large body.
    const account = await sync.authenticateAccount(credentials);
    reply(response, 200, { result: await sync.routes.upload(account, request) });
    return;
  }
  if (request.method !== 'GET') throw Object.assign(rejected('method_not_allowed'), { allow: 'GET, POST' });
  const account = await sync.authenticateAccount(credentials);
  const original = await sync.routes.download(account, request);
  response.writeHead(200, {
    'content-type': 'application/octet-stream', 'content-length': original.size, 'cache-control': 'no-store',
    'connection': 'close', 'x-content-type-options': 'nosniff', 'x-memoed-sha256': original.sha256,
    'x-memoed-original-mime': original.mime,
  });
  // pipeline destroys the file stream when the client disconnects.
  try { await pipeline(original.stream, response); }
  catch { response.memoedError = 'download_aborted'; }
}

// windowsQuestionRoute=false leaves the Windows verifier path unrouted (404).
// healthPath, when set, answers GET/HEAD with a constant body and no state.
// sync, when set, routes /v0/sync and /v0/sync-original to account-based Sync.
export function createAuthorityHttpServer({ authority, authenticate, authenticateOwner, relayRoutes = new Map(),
  questionVerification, androidQuestionVerification, windowsQuestionRoute = true, healthPath, sync,
  requestTimeoutMs = 15_000, log }) {
  if (typeof authority?.execute !== 'function' || typeof authenticate !== 'function'
    || (healthPath !== undefined && (typeof healthPath !== 'string' || !healthPath.startsWith('/')))
    || (sync !== undefined && (typeof sync.authenticateAccount !== 'function' || typeof sync.routes?.execute !== 'function'))
    || !Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < bodyDeadlineMs) {
    throw new TypeError('invalid_authority_service');
  }
  const admittedOperations = new Set([...operations, ...relayRoutes.keys()]);
  const verifyAndroidQuestion = createAndroidQuestionVerification({ authority, verification: androidQuestionVerification });
  const verificationRoutes = new Map([
    [androidQuestionPath, { operations: androidQuestionOperations, execute: verifyAndroidQuestion }],
  ]);
  if (windowsQuestionRoute) {
    const verifyQuestion = createWindowsQuestionVerification({ authority, verification: questionVerification });
    verificationRoutes.set(windowsQuestionPath, { operations: windowsQuestionOperations, execute: verifyQuestion });
  }
  // These timeouts limit HTTP header and body receipt.
  const server = createServer({
    requestTimeout: requestTimeoutMs, headersTimeout: 5_000, connectionsCheckingInterval: 1_000, maxHeaderSize: 16_384,
  },
    async (request, response) => {
      if (log) {
        // Structured request log: route, method, status, error code and timing only.
        const started = Date.now();
        response.once('close', () => {
          try {
            log({ event: 'request', at: new Date(started).toISOString(), method: request.method,
              path: loggedPaths.has(request.url) ? request.url : 'unrouted', status: response.statusCode,
              ...(response.memoedError ? { error: response.memoedError } : {}), durationMs: Date.now() - started,
              ...(response.writableFinished ? {} : { aborted: true }) });
          } catch { /* logging never fails a request */ }
        });
      }
      if (healthPath !== undefined && request.url === healthPath) {
        if (request.method === 'GET' || request.method === 'HEAD') reply(response, 200, { status: 'ok' });
        else reply(response, 405, { error: 'method_not_allowed' }, 'GET, HEAD');
        return;
      }
      try {
        if (sync && (request.url === syncPath || request.url === syncOriginalPath)) {
          await serveSync(request, response, sync);
          return;
        }
        const question = verificationRoutes.get(request.url);
        if (!question && request.url !== path) throw rejected('route_not_found');
        if (request.method !== 'POST') throw rejected('method_not_allowed');
        const { command, bodySha256 } = await parseCommand(request, question?.operations ?? admittedOperations);
        // The "sync:" workspace namespace belongs to Sync; authority commands cannot name it.
        if (typeof command.workspaceId === 'string' && command.workspaceId.startsWith('sync:')) throw rejected('invalid_request');
        const route = question ?? relayRoutes.get(command.operation);
        const check = route?.ownerOnly ? authenticateOwner : authenticate;
        const actor = await check({
          authorization: request.headers.authorization,
          appCheckToken: request.headers['x-firebase-appcheck'],
          proof: request.headers['x-memoed-requester-proof'],
          bodySha256,
        });
        const result = route ? await route.execute(actor, command) : await authority.execute(actor, command);
        reply(response, 200, { result });
      } catch (error) {
        if (response.destroyed) return;
        if (response.headersSent) { response.destroy(); return; }
        const statusCode = publicErrors.get(error?.code) ?? 500;
        if (statusCode === 500 && log) {
          log({ event: 'internal_error', at: new Date().toISOString(), path: loggedPaths.has(request.url) ? request.url : 'unrouted',
            code: typeof error?.code === 'string' && /^[A-Za-z0-9_]{1,64}$/u.test(error.code) ? error.code : 'unknown' });
        }
        reply(response, statusCode, { error: statusCode === 500 ? 'internal_error' : error.code }, error?.allow);
      }
    });
  let starting;
  let closing;
  return {
    async listen(port = 0, host = '127.0.0.1') {
      if (closing || starting || server.listening) throw new Error('invalid_authority_server_state');
      if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new TypeError('invalid_authority_port');
      if (isIP(host) === 0) throw new TypeError('invalid_authority_host');
      starting = new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({ host, port }, () => {
          server.off('error', reject);
          const { address, family } = server.address();
          resolve('http://' + (family === 'IPv6' ? '[' + address + ']' : address) + ':' + server.address().port);
        });
      });
      try { return await starting; }
      finally { starting = undefined; }
    },
    close() {
      return closing ??= (async () => {
        await starting?.catch(() => {});
        if (!server.listening) return;
        await new Promise((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
        });
      })();
    },
  };
}

async function relayOperations({ config, authority, store, clock }) {
  const { signer, keys, verifyConfirmation } = config;
  await checkSigner(signer, keys);
  const provisioning = createProvisioning({ store, verifyConfirmation, clock });
  await authority.allowRelaySigner(signer.keyId);
  const relay = createCapabilityRelay({ authority, signer, keys, clock });

  return new Map([
    ...createMailboxRoutes({ store, keys, clock, readAuthority: authority.readMailboxAuthority }),
    ['begin_provisioning', { ownerOnly: true, execute: (actor, command) => provisioning.begin(actor, command.selection) }],
    ['confirm_provisioning', { ownerOnly: true, async execute(actor, command) {
      const activeIds = await authority.activeRelaySigners([...keys.keys()]);
      const verificationKeys = await exportSigningKeys(new Map(activeIds.map((id) => [id, keys.get(id)])));
      const binding = await provisioning.confirm(actor, command.proof);
      return { ...binding, verificationKeys };
    } }],
    ['revoke_pair', { async execute(actor, command) {
      if (actor.workspaceId !== command.workspaceId) throw rejected('authority_denied');
      return authority.revokeRelayPair(actor);
    } }],
    ['issue_capability', { async execute(actor, command) {
      if (!command.claim || !['claim_measurement', 'claim_dispatch'].includes(command.claim.operation)
        || actor.role !== 'requester' || actor.workspaceId !== command.workspaceId) throw rejected('authority_denied');
      const capability = await relay.issue(actor, { ...command.claim, workspaceId: command.workspaceId });
      return { capability };
    } }],
    ['consume_capability', { async execute(actor, command) {
      if (actor.role !== 'companion' || actor.workspaceId !== command.workspaceId) throw rejected('authority_denied');
      return await relay.consume(actor, command.workspaceId, command.capability) || { dispatch: false };
    } }],
  ]);
}

function createDeviceProof(clock) {
  const holder = {
    createDeviceVerifier(store) {
      holder.proofStore = createPairProofStore({ store, clock });
      return holder.proofStore.verify;
    },
  };
  return holder;
}

// issue_device_challenge is called once per proven command. An Android voice question
// sends about 25 to 30 proven commands (scope, lease, snapshots, query, and per step
// claim/verify/reserve/dispatch/verify); a typed question about 20. 60 per minute is
// two questions a minute; 3,000 a day is about 100 questions.
// Whole-request receive limit for the production service (original uploads).
export const productionRequestTimeoutMs = 600_000;
export const defaultDeviceChallengeRate = Object.freeze({ max: 60, windowMs: 60_000, dailyMax: 3_000 });
const enrollmentChallengeRate = Object.freeze({ max: 5, windowMs: 60_000, dailyMax: 20 });

// maintenance: { intervalMs, run(context) } runs at listen and then periodically (production).
// challengeLimiter rate-limits the owner-only challenge routes per owner.
async function assembleAuthorityService(ports, { policies, clock, relay, questionVerification, androidEnrollment,
  androidQuestionVerification, proofStore, windowsQuestionRoute, healthPath, ownerRoutes = new Map(), originals,
  requestTimeoutMs, syncLimits, challengeLimiter, deviceChallengeLimiter, maintenance, log }) {
  try {
    const authority = createAuthority({ store: ports.store, policies, clock });
    const sync = originals ? {
      authenticateAccount: ports.authenticateAccount,
      routes: createSyncRoutes({ store: ports.store, authority, sync: createSelectedSync({ store: ports.store, clock }), originals,
        limits: syncLimits, clock, log }),
    } : undefined;
    const limited = (execute, limiter = challengeLimiter) => (limiter ? limitOwnerRoute(limiter, execute) : execute);
    const relayRoutes = relay ? await relayOperations({ config: relay, authority, store: ports.store, clock }) : new Map();
    if (proofStore && (relay || androidEnrollment)) relayRoutes.set('issue_device_challenge', { ownerOnly: true, execute: limited((actor, command) => {
      if ((command.role === 'android_requester' ? !androidEnrollment : !relay)) throw rejected('invalid_proof_scope');
      return proofStore.challenge({ ownerId: actor.ownerId, workspaceId: command.workspaceId,
        sessionId: command.sessionId, role: command.role });
    }, deviceChallengeLimiter ?? challengeLimiter) });
    if (androidEnrollment) {
      const enroll = createAndroidDeviceEnrollment({ store: ports.store, clock, verifyEnrollment: androidEnrollment.verifyEnrollment });
      relayRoutes.set('register_android_device', { ownerOnly: true, execute: (actor, command) => enroll(actor, command.selection) });
    }
    for (const [operation, route] of ownerRoutes) relayRoutes.set(operation, { ownerOnly: true, execute: limited(route) });
    const http = createAuthorityHttpServer({ authority, relayRoutes, questionVerification, androidQuestionVerification,
      windowsQuestionRoute, healthPath, sync, requestTimeoutMs, log,
      authenticate: ports.authenticate, authenticateOwner: ports.authenticateOwner });
    let sweeping;
    // Expiry is enforced by the access transaction even while the service is
    // down. This sweep physically deletes overdue documents after restart.
    const sweep = () => {
      if (sweeping) return;
      sweeping = purgeMailboxes(ports.store, clock).catch(() => {}).finally(() => { sweeping = undefined; });
    };
    const timer = relay ? setInterval(sweep, 10_000).unref() : undefined;
    let maintaining;
    const maintain = () => {
      if (maintaining || !maintenance) return;
      maintaining = maintenance.run({ store: ports.store, sync }).catch((error) => {
        log?.({ event: 'maintenance_failed', at: new Date(clock()).toISOString(),
          error: typeof error?.code === 'string' ? error.code : 'unknown' });
      }).finally(() => { maintaining = undefined; });
    };
    const maintenanceTimer = maintenance ? setInterval(maintain, maintenance.intervalMs).unref() : undefined;
    let firstPass;
    let closing;
    return {
      async listen(port, host) {
        // Local clean-up (upload temporaries) finishes before the port opens; the
        // Firestore passes follow shortly after start and then periodically.
        await maintenance?.startup?.();
        const origin = await http.listen(port, host);
        if (timer) sweep();
        if (maintenance) firstPass = setTimeout(maintain, maintenance.firstDelayMs ?? 0).unref();
        return origin;
      },
      close() {
        clearInterval(timer);
        clearInterval(maintenanceTimer);
        clearTimeout(firstPass);
        return closing ??= http.close().finally(async () => { await sweeping; await maintaining; await ports.close(); });
      },
    };
  } catch (error) {
    await ports.close();
    throw error;
  }
}

export async function createDemoAuthorityService({ policies, clock = Date.now, relay, questionVerification,
  androidEnrollment, androidQuestionVerification, syncOriginalsRoot, ...firebase }) {
  const proof = relay || androidEnrollment ? createDeviceProof(clock) : undefined;
  const originals = syncOriginalsRoot ? await createOriginalStore({ root: syncOriginalsRoot }) : undefined;
  const ports = await createDemoFirebasePorts({
    ...firebase, clock, ...(proof ? { createDeviceVerifier: proof.createDeviceVerifier } : {}),
  });
  const service = await assembleAuthorityService(ports, { policies, clock, relay, questionVerification, androidEnrollment,
    androidQuestionVerification, proofStore: proof?.proofStore, windowsQuestionRoute: true, originals });
  // The demo service stays on the loopback interface.
  return { listen: (port) => service.listen(port, '127.0.0.1'), close: () => service.close() };
}

// Production composition. Wired verifiers: Firebase Auth, App Check, Firestore,
// the P-256 device proof store, Android Key Attestation enrollment, device-signed
// Android question receipts, and account-based Sync with on-disk originals.
// Relay provisioning stays unrouted (hackathon scope) and the Windows
// verification path is not routed at all.
export async function createProductionAuthorityService({ projectId, credentialsFile, appCheckAppIds, policies,
  androidApps, originalsRoot, clock = Date.now, log = () => {}, syncLimits = {}, minFreeBytes = 2 * 1024 ** 3,
  deviceChallengeRate = defaultDeviceChallengeRate,
  allowDebugPackage = false, allowUnverifiedBoot = false,
  attestationStatus = createAttestationStatusList({ clock, log }) }) {
  const originals = await createOriginalStore({ root: originalsRoot, minFreeBytes });
  const proof = createDeviceProof(clock);
  const ports = await createProductionFirebasePorts({ projectId, credentialsFile, appCheckAppIds, clock,
    createDeviceVerifier: proof.createDeviceVerifier });
  let attestation;
  let androidQuestionVerification;
  try {
    attestation = createAndroidKeyAttestation({ store: ports.store, apps: androidApps, statusList: attestationStatus, clock,
      allowDebugPackage, allowUnverifiedBoot });
    androidQuestionVerification = createAndroidQuestionVerifier({ store: ports.store, apps: androidApps, clock, allowUnverifiedBoot });
  } catch (error) {
    await ports.close();
    throw error;
  }
  const maintenance = createProductionMaintenance({ originals, clock, log });
  return assembleAuthorityService(ports, { policies, clock, proofStore: proof.proofStore, log,
    androidEnrollment: { verifyEnrollment: attestation.verifyEnrollment }, androidQuestionVerification,
    ownerRoutes: new Map([['issue_android_enrollment_challenge', (actor, command) => attestation.issueChallenge(actor, command)]]),
    challengeLimiter: createRateLimiter({ ...enrollmentChallengeRate, clock }),
    deviceChallengeLimiter: createRateLimiter({ ...deviceChallengeRate, clock }),
    originals, syncLimits, maintenance, windowsQuestionRoute: false, healthPath: '/healthz', requestTimeoutMs: productionRequestTimeoutMs });
}
