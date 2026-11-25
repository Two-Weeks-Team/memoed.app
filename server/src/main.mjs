import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { isIP } from 'node:net';

import { createDemoFirebasePorts, createProductionFirebasePorts } from './auth.mjs';
import { androidQuestionOperations, androidQuestionPath, createAndroidQuestionVerification } from './android-question.mjs';
import { createAuthority } from './authority.mjs';
import { createPairProofStore } from './device-proof.mjs';
import { createMailboxRoutes, purgeMailboxes } from './mailbox.mjs';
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
]);

function rejected(code) {
  return Object.assign(new Error(code), { code });
}

function reply(response, statusCode, body, allow = 'POST') {
  const json = JSON.stringify(body);
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'connection': 'close',
    ...(statusCode === 405 ? { allow } : {}),
  });
  response.end(json);
}

async function parseCommand(request, admittedOperations) {
  const type = request.headers['content-type'] ?? '';
  if (!/^application\/json(?:;\s*charset=utf-8)?$/iu.test(type)) throw rejected('invalid_content_type');
  if (Number(request.headers['content-length'] ?? 0) > maxBodyBytes) throw rejected('body_too_large');

  const chunks = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBodyBytes) throw rejected('body_too_large');
    chunks.push(chunk);
  }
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

// windowsQuestionRoute=false leaves the Windows verifier path unrouted (404).
// healthPath, when set, answers GET/HEAD with a constant body and no state.
export function createAuthorityHttpServer({ authority, authenticate, authenticateOwner, relayRoutes = new Map(),
  questionVerification, androidQuestionVerification, windowsQuestionRoute = true, healthPath }) {
  if (typeof authority?.execute !== 'function' || typeof authenticate !== 'function'
    || (healthPath !== undefined && (typeof healthPath !== 'string' || !healthPath.startsWith('/')))) {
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
    requestTimeout: 15_000, headersTimeout: 5_000, connectionsCheckingInterval: 1_000, maxHeaderSize: 16_384,
  },
    async (request, response) => {
      if (healthPath !== undefined && request.url === healthPath) {
        if (request.method === 'GET' || request.method === 'HEAD') reply(response, 200, { status: 'ok' });
        else reply(response, 405, { error: 'method_not_allowed' }, 'GET, HEAD');
        return;
      }
      try {
        const question = verificationRoutes.get(request.url);
        if (!question && request.url !== path) throw rejected('route_not_found');
        if (request.method !== 'POST') throw rejected('method_not_allowed');
        const { command, bodySha256 } = await parseCommand(request, question?.operations ?? admittedOperations);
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
        const statusCode = publicErrors.get(error?.code) ?? 500;
        reply(response, statusCode, { error: statusCode === 500 ? 'internal_error' : error.code });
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

async function assembleAuthorityService(ports, { policies, clock, relay, questionVerification, androidEnrollment,
  androidQuestionVerification, proofStore, windowsQuestionRoute, healthPath }) {
  try {
    const authority = createAuthority({ store: ports.store, policies, clock });
    const relayRoutes = relay ? await relayOperations({ config: relay, authority, store: ports.store, clock }) : new Map();
    if (proofStore && (relay || androidEnrollment)) relayRoutes.set('issue_device_challenge', { ownerOnly: true, execute: (actor, command) => {
      if ((command.role === 'android_requester' ? !androidEnrollment : !relay)) throw rejected('invalid_proof_scope');
      return proofStore.challenge({ ownerId: actor.ownerId, workspaceId: command.workspaceId,
        sessionId: command.sessionId, role: command.role });
    } });
    if (androidEnrollment) {
      const enroll = createAndroidDeviceEnrollment({ store: ports.store, clock, verifyEnrollment: androidEnrollment.verifyEnrollment });
      relayRoutes.set('register_android_device', { ownerOnly: true, execute: (actor, command) => enroll(actor, command.selection) });
    }
    const http = createAuthorityHttpServer({ authority, relayRoutes, questionVerification, androidQuestionVerification,
      windowsQuestionRoute, healthPath, authenticate: ports.authenticate, authenticateOwner: ports.authenticateOwner });
    let sweeping;
    // Expiry is enforced by the access transaction even while the service is
    // down. This sweep physically deletes overdue documents after restart.
    const sweep = () => {
      if (sweeping) return;
      sweeping = purgeMailboxes(ports.store, clock).catch(() => {}).finally(() => { sweeping = undefined; });
    };
    const timer = relay ? setInterval(sweep, 10_000).unref() : undefined;
    let closing;
    return {
      async listen(port, host) {
        const origin = await http.listen(port, host);
        if (timer) sweep();
        return origin;
      },
      close() {
        clearInterval(timer);
        return closing ??= http.close().finally(async () => { await sweeping; await ports.close(); });
      },
    };
  } catch (error) {
    await ports.close();
    throw error;
  }
}

export async function createDemoAuthorityService({ policies, clock = Date.now, relay, questionVerification,
  androidEnrollment, androidQuestionVerification, ...firebase }) {
  const proof = relay || androidEnrollment ? createDeviceProof(clock) : undefined;
  const ports = await createDemoFirebasePorts({
    ...firebase, clock, ...(proof ? { createDeviceVerifier: proof.createDeviceVerifier } : {}),
  });
  const service = await assembleAuthorityService(ports, { policies, clock, relay, questionVerification, androidEnrollment,
    androidQuestionVerification, proofStore: proof?.proofStore, windowsQuestionRoute: true });
  // The demo service stays on the loopback interface.
  return { listen: (port) => service.listen(port, '127.0.0.1'), close: () => service.close() };
}

// Production composition. Only verifiers with a real implementation are wired:
// Auth, App Check, Firestore and the P-256 device proof store. Relay provisioning,
// Android enrollment and both question verifiers have no production evidence
// source yet, so their routes stay closed (unrouted, or 503 from the Android
// verification path). The Windows verification path is not routed at all.
export async function createProductionAuthorityService({ projectId, credentialsFile, appCheckAppIds, policies,
  clock = Date.now }) {
  const proof = createDeviceProof(clock);
  const ports = await createProductionFirebasePorts({ projectId, credentialsFile, appCheckAppIds, clock,
    createDeviceVerifier: proof.createDeviceVerifier });
  return assembleAuthorityService(ports, { policies, clock, proofStore: proof.proofStore,
    windowsQuestionRoute: false, healthPath: '/healthz' });
}
