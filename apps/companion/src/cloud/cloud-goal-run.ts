/** Chrome cloud Goal (D-13, web-question-authority-contract.md). One explicit
 * text question about one offered reading, CloudAI=true, ONLY_IN_CLOUD through
 * Firebase AI Logic (Gemini Developer API). Core owns the RunState; the server
 * grants the scope and lease, permits each reservation, claims each SDK effect
 * before it runs and verifies the device-signed outcome afterwards. This page
 * records no measurement event: the extension owns those (D-12a).
 *
 * The run never falls back to the on-device model and the on-device page never
 * reaches this module. Consent is read before every server write and before the
 * SDK call; a withdrawn consent or a Stop aborts the SDK signal and the run. */
import * as firebasePort from '../../../../adapters/web/firebase-port.mjs';
import { createMemoedCore } from '../../../../adapters/web/memoed.mjs';
import { createMemoedRuntime } from '../../../../adapters/web/runtime.mjs';
import { goalRecords, goalSnapshot } from '../chrome-goal-run.ts';
import type { GoalRef } from '../chrome-goal-run.ts';
import type { ChromeGoal, GoalResult } from '../chrome-goal-channel.ts';
import { companionLocalJournal } from '../local-run.ts';
import { canonicalJson, openCompanionStore } from '../sdk-session.ts';
import type { CompanionStore, CoreEvent } from '../sdk-session.ts';
import { AuthorityError, sha256Hex } from './web-authority.ts';
import type { ReceiptValues, WebAuthority } from './web-authority.ts';
import type { WebRegistration } from './web-device-store.ts';

type Dict = Record<string, any>;
/** Same pinned cloud model as the Android route. */
export const CLOUD_MODEL = 'gemini-3.5-flash-lite';
export const CLOUD_PROFILE = 'chrome-cloud-gemini-v1';
const DATABASE = 'memoed-chrome-cloud-goals-v1';
const SDK_KINDS = new Set(['measure_input', 'invoke_sdk']);
/** Server or binding refusals: the question stays with the reading evidence. */
const DENIALS = new Set(['authority_denied', 'policy_denied', 'binding_mismatch', 'stale_authority', 'stale_lease', 'expired',
  'authentication_required', 'question_verifier_unavailable', 'question_observation_unverified', 'QUESTION_SCOPE_DENIED',
  'QUESTION_LEASE_DENIED', 'QUESTION_NOT_VERIFIED', 'QUESTION_DISPATCH_DENIED', 'QUESTION_PERMIT_DENIED', 'QUESTION_PERMIT_EXPIRED',
  'QUESTION_BINDING_MISMATCH', 'FOREIGN_QUESTION_INPUT']);

export interface CloudGoalHost {
  process_bytes: (input: Uint8Array) => Uint8Array;
  firebaseAi: Dict; sdkVersion: string;
  /** Builds the AI instance (App Check attached) for one SDK effect. */
  createAi: (request: Dict) => unknown;
  authority: WebAuthority;
  registration: WebRegistration;
  signReceipt: (values: ReceiptValues) => Promise<string>;
  /** True only while the user's cloud consent for this Goal stands. */
  consented: () => boolean;
  clock?: () => number;
  store?: CompanionStore;
  /** Synthetic tests only: observe raw SDK responses. */
  observeResponse?: (effect: Dict, response: Dict) => Promise<Dict>;
}
export interface CloudTrace {
  /** Run id the authority records for this run (the Goal id, a UUID), so the evidence runner can
   * link its own run record to the server export. Not personal data. */
  runId: string | null;
  /** Server permits (reservations) and claims granted to this run. */
  permits: number; claims: number;
  /** SDK generation dispatches started by this page. */
  dispatches: number;
  /** First generation dispatch time (ms), null if none. */
  sentAtMs: number | null;
  verified: number; settled: boolean | null;
  provenance: 'in_cloud' | 'on_device' | 'unknown' | null;
  model: string | null;
  error: string | null;
}

export const cloudConfiguration = (sdkVersion: string) => ({
  host: { platform: 'chrome', surface: 'firebase_web', sdkVersion, localApi: false, localReady: false, secureContext: true,
    userActivation: true, noCloudGuardVerified: false, cloudApi: true, appCheckReady: true },
  mode: 'only_in_cloud', localAllowed: false, transportId: 'web-fetch-single',
  modelProfile: { id: CLOUD_PROFILE, localModel: null, cloudModel: CLOUD_MODEL, configDigest: CLOUD_PROFILE,
    evidenceId: 'firebase-js-13.3.0-single-generation', inputTokenLimit: 4096, outputTokenLimit: 1024,
    modalities: ['text'], features: [], thinkingLevel: 'MINIMAL', languages: ['en', 'ko'] },
  bounds: [{ mode: 'only_in_cloud', maximum: 1, cloudMaximum: 1, evidenceId: 'firebase-js-13.3.0-single-generation',
    configDigest: CLOUD_PROFILE }],
});

const sameVersions = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const failure = (code: string) => new AuthorityError(code);

/** The model input's query must be the question the grant bound (contract §7). */
async function boundInput(request: Dict, textInputSha256: string) {
  const prompt: string = request?.payload?.content?.prompt ?? '';
  const marker = '\nUNTRUSTED_INPUT_JSON:\n';
  const at = prompt.lastIndexOf(marker);
  if (at < 0) throw failure('FOREIGN_QUESTION_INPUT');
  let input: Dict;
  try { input = JSON.parse(prompt.slice(at + marker.length)); } catch { throw failure('FOREIGN_QUESTION_INPUT'); }
  if (typeof input?.query !== 'string' || await sha256Hex(input.query) !== textInputSha256) throw failure('FOREIGN_QUESTION_INPUT');
  return textInputSha256;
}

export async function runCloudGoal(goal: ChromeGoal, signal: AbortSignal, host: CloudGoalHost,
  trace: CloudTrace = { runId: null, permits: 0, claims: 0, dispatches: 0, sentAtMs: null, verified: 0, settled: null, provenance: null, model: null, error: null },
): Promise<GoalResult> {
  const clock = host.clock ?? Date.now;
  const reg = host.registration;
  trace.runId = goal.id;
  if (signal.aborted || clock() >= goal.deadline) return { status: 'cancelled', reason: 'cancelled' };
  if (!host.consented()) return { status: 'deferred', reason: 'consent_required' };
  const { ownerId, workspaceId, requesterId } = reg;
  const runId = goal.id;
  const core = createMemoedCore(host);
  const now = clock();
  const snapshot = goalSnapshot(core, goal, ownerId, now);
  const textInputSha256 = await sha256Hex(goal.question);
  const scopeDigest = await sha256Hex(JSON.stringify(['chrome-cloud', goal.id, goal.deadline, goal.locale, textInputSha256, snapshot.sourceVersions]));
  const policyIds = [reg.policies.plan.id, reg.policies.explain.id];
  const policies: Record<string, { id: string; digest: string }> = { plan: reg.policies.plan, explain: reg.policies.explain };
  const authority = host.authority;
  const base = (operation: string) => ({ operation, workspaceId, scopeId: runId, runId });
  const idempotencyKey = (id: string) => sha256Hex(id);
  const live = () => { if (signal.aborted) throw failure('cancelled'); if (!host.consented()) throw failure('consent_withdrawn'); };

  const requireScope = (scope: Dict, lease: number) => {
    const at = clock();
    if (scope.ownerId !== ownerId || scope.scopeDigest !== scopeDigest || scope.cloudAi !== true || scope.deleted !== false
      || scope.sync !== false || scope.share !== false || scope.leaseGeneration !== lease || !(scope.epoch > 0)
      || scope.sourceRevision !== 1 || !(scope.serverSequence > 0) || !(scope.observedAtMs >= at - 30_000 && scope.observedAtMs <= at)
      || !sameVersions(scope.sourceVersions, snapshot.sourceVersions)) throw failure('QUESTION_SCOPE_DENIED');
  };

  return navigator.locks.request(DATABASE + ':' + runId, async () => {
    const store = host.store ?? await openCompanionStore({ database: DATABASE, ownerId });
    try {
      if (await store.loadRun(runId)) return { status: 'deferred', reason: 'goal_already_used' };
      // 1. Grant (verification path), scope, lease and a current snapshot (control path).
      live();
      await authority.verify({ ...base('question_scope_ready'), scopeDigest, deadlineMs: goal.deadline, textInputSha256,
        sourceVersions: snapshot.sourceVersions, policyIds });
      live();
      const registered = await authority.submit({ ...base('register_scope'), scopeDigest, sourceRevision: 1,
        sourceVersions: snapshot.sourceVersions, cloudAi: true, sync: false, share: false, policyIds, textInputSha256 });
      requireScope(registered, 0);
      live();
      const granted = await authority.submit({ ...base('acquire_lease'), workflow: 'text_goal', requestKey: runId, goalId: runId,
        deadlineMs: goal.deadline });
      if (granted.runId !== runId || granted.deadlineMs !== goal.deadline || !Number.isSafeInteger(granted.generation)
        || !Number.isSafeInteger(granted.expiresAtMs)) throw failure('QUESTION_LEASE_DENIED');
      const lease = { generation: granted.generation as number, expiresAtMs: granted.expiresAtMs as number };
      live();
      const current = await authority.submit({ ...base('snapshot') });
      requireScope(current, lease.generation);
      if (current.epoch !== registered.epoch || current.serverSequence < registered.serverSequence
        || !authority.beforeExpiry(lease.expiresAtMs)) throw failure('QUESTION_SCOPE_DENIED');
      const scope = { digest: scopeDigest, epoch: current.epoch, sourceRevision: current.sourceRevision, serverSequence: current.serverSequence,
        cloudAi: true, sync: false, share: false, sources: snapshot.sources, sourceVersions: snapshot.sourceVersions };

      const snapshotNow = async () => {
        const value = await authority.submit({ ...base('snapshot') });
        requireScope(value, lease.generation);
        return value;
      };
      const binding = async (id: string, input: Dict, payloadSha256: string, policy: { digest: string }) => {
        const latest = await snapshotNow();
        if (input.runId !== runId || input.scopeDigest !== scopeDigest || input.epoch !== latest.epoch || latest.epoch !== scope.epoch
          || input.leaseGeneration !== lease.generation || !sameVersions(input.sourceVersions, snapshot.sourceVersions)
          || input.mode !== 'only_in_cloud') throw failure('QUESTION_BINDING_MISMATCH');
        return { workspaceId, scopeId: runId, runId, requestKey: runId, requesterId, effectId: id, stepIndex: input.stepIndex,
          leaseGeneration: lease.generation, scopeDigest, epoch: latest.epoch, sourceRevision: latest.sourceRevision,
          serverSequence: latest.serverSequence, payloadSha256, policyDigest: policy.digest, deadlineMs: goal.deadline,
          queryDigest: input.queryDigest ?? null };
      };

      // 2. The server claims an SDK effect before the port touches the SDK.
      let permitExpiry = 0;
      async function admit(effect: Dict) {
        const request = effect.request;
        if (request.runId !== runId || request.scopeDigest !== scopeDigest || request.leaseGeneration !== lease.generation
          || request.mode !== 'only_in_cloud') throw failure('QUESTION_BINDING_MISMATCH');
        const policy = policies[request.task];
        if (!policy) throw failure('policy_denied');
        const measuring = effect.kind === 'measure_input';
        const command: Dict = { ...base(measuring ? 'claim_measurement' : 'claim_dispatch'), idempotencyKey: await idempotencyKey(effect.id),
          effectSha256: await sha256Hex(canonicalJson(effect)), mediaSha256: null, textInputSha256: await boundInput(request, textInputSha256) };
        if (measuring) {
          Object.assign(command, { binding: await binding(effect.id, request, request.payload.sha256, policy),
            sourceVersions: request.sourceVersions, policyId: policy.id });
        } else {
          Object.assign(command, { effectId: effect.id, payloadSha256: request.payload.sha256, policyDigest: policy.digest,
            reservationId: request.reservationId, receiptId: effect.reservationReceipt });
        }
        live();
        const accepted = await authority.submit(command);
        if (accepted.dispatch !== true || accepted.status !== 'claimed' || !Number.isSafeInteger(accepted.expiresAtMs)
          || !authority.beforeExpiry(accepted.expiresAtMs) || accepted.expiresAtMs > lease.expiresAtMs) throw failure('QUESTION_DISPATCH_DENIED');
        trace.claims++;
        permitExpiry = accepted.expiresAtMs;
      }
      const sdk = (firebasePort.createFirebaseSdkPort as unknown as (o: Dict) => (effect: Dict, c: Dict) => Promise<CoreEvent>)({
        firebaseAi: host.firebaseAi, createAi: host.createAi, sdkVersion: host.sdkVersion, clock,
        ...(host.observeResponse ? { observeResponse: host.observeResponse } : {}),
        // Throwing here is a verified non-dispatch: generateContent is not called.
        onDispatch: async () => {
          live();
          if (!authority.beforeExpiry(permitExpiry)) throw failure('QUESTION_PERMIT_EXPIRED');
          trace.dispatches++;
          trace.sentAtMs ??= clock();
        },
      });
      async function verifyOutcome(effect: Dict, event: CoreEvent) {
        const measuring = effect.kind === 'measure_input';
        const outcome = measuring ? 'input_measured' : 'sdk_returned';
        if (event.type !== outcome) return;
        const effectSha256 = await sha256Hex(canonicalJson(effect));
        const deviceReceipt = await host.signReceipt({ ownerId, workspaceId, requesterSessionId: reg.sessionId,
          generation: reg.generation, runId, scopeDigest, effectId: effect.id, effectSha256, kind: effect.kind,
          inputSha256: textInputSha256, outcome, observedAtMs: clock() });
        await authority.verify({ ...base(measuring ? 'question_verify_measurement' : 'question_verify_invocation'), scopeDigest,
          effectId: effect.id, effectSha256, receiptSha256: await sha256Hex(deviceReceipt), deviceReceipt });
        trace.verified++;
      }

      const ports = {
        authority: snapshotNow,
        async execute(effect: Dict, context: { signal?: AbortSignal }): Promise<CoreEvent> {
          const id = effect.id;
          if (SDK_KINDS.has(effect.kind)) {
            try { await admit(effect); }
            catch (error) {
              trace.error ??= (error as { code?: string })?.code ?? 'QUESTION_DISPATCH_DENIED';
              return effect.kind === 'measure_input'
                ? { type: 'input_measurement_failed', effectId: id, error: 'unavailable' }
                : { type: 'sdk_failed', effectId: id, error: 'unavailable', noDispatchVerified: true };
            }
            const event = await sdk(effect, { signal: AbortSignal.any([signal, ...(context?.signal ? [context.signal] : [])]) });
            if (event.type === 'sdk_returned') {
              trace.provenance = event.provenance as CloudTrace['provenance'];
              trace.model = (event.observation as Dict)?.returnedModelId ?? null;
            }
            // A failed verification leaves the server unconvinced: Core must not publish it.
            try { await verifyOutcome(effect, event); }
            catch (error) {
              trace.error ??= (error as { code?: string })?.code ?? 'QUESTION_NOT_VERIFIED';
              return effect.kind === 'measure_input'
                ? { type: 'input_measurement_failed', effectId: id, error: 'unknown' }
                : { type: 'sdk_failed', effectId: id, error: 'unknown', noDispatchVerified: false };
            }
            return event;
          }
          switch (effect.kind) {
            case 'refresh_authority': return { type: 'authority_refreshed', effectId: id };
            case 'reserve_attempts': {
              const intent = effect.intent;
              const policy = policies[intent.task];
              if (!policy) throw failure('policy_denied');
              const bound = await binding(id, intent, intent.payloadSha256, policy);
              live();
              const permit = await authority.submit({ ...base('reserve'), idempotencyKey: await idempotencyKey(id), coreReservationId: id,
                binding: bound, policyId: policy.id, sourceVersions: intent.sourceVersions, mediaSha256: intent.mediaSha256 ?? null,
                textInputSha256, attempts: effect.attempts, cloudAttempts: effect.cloudAttempts, permitExpiresAtMs: effect.permitExpiresAtMs });
              if (permit.ownerId !== ownerId || permit.reservationId !== id || canonicalJson(permit.binding) !== canonicalJson(bound)
                || !authority.beforeExpiry(permit.expiresAtMs) || permit.expiresAtMs > Math.min(effect.permitExpiresAtMs, lease.expiresAtMs)) {
                throw failure('QUESTION_PERMIT_DENIED');
              }
              trace.permits++;
              return { type: 'reservation_committed', effectId: id, receiptId: permit.receiptId };
            }
            case 'read_tool': {
              const refs: GoalRef[] = effect.command.sources;
              const records = goalRecords(snapshot, refs);
              return { type: 'host_completed', effectId: id, success: records.length === refs.length, receiptId: 'local:' + id, records };
            }
            case 'commit_artifact':
              return { type: 'host_completed', effectId: id, success: true, receiptId: 'local:' + id, records: [] };
            case 'release_reservation':
              await authority.submit({ ...base('release'), idempotencyKey: await idempotencyKey(id), reservationId: effect.reservationId,
                receiptId: effect.receiptId, disposition: effect.disposition });
              return { type: 'cleanup_finished', effectId: id, success: true };
            case 'cancel_operation':
              return { type: 'cleanup_finished', effectId: id, success: true };
            default: throw failure('UNSUPPORTED_CLOUD_EFFECT');
          }
        },
      };

      // 3. Core run over the same claim store as the local route, own route key.
      const journal = companionLocalJournal(store, ownerId, runId, 'companion_cloud');
      const create = createMemoedRuntime as unknown as (o: Dict) => {
        start(spec: Dict, configuration: Dict): Promise<Dict>; run(): Promise<Dict>; cancel(): Promise<Dict>; readonly state: Dict;
      };
      const runtime = create({ core, ports, journal, clock, onView: () => {}, engine: 'workflow', clockDomain: undefined });
      live();
      await runtime.start({ runId, ownerId, kind: 'text_goal', locale: goal.locale, lease, scope, nowMs: clock(),
        deadlineMs: goal.deadline, stopAtMs: goal.deadline, inputRef: runId, inputText: goal.question, records: snapshot.records },
      cloudConfiguration(host.sdkVersion));
      let cancellation: Promise<Dict> | undefined;
      const cancel = () => { cancellation ??= runtime.cancel(); void cancellation.catch(() => {}); };
      signal.addEventListener('abort', cancel, { once: true });
      let view: Dict;
      try {
        view = await runtime.run();
        for (let again = 0; again < 4 && journal.consumeResume(); again++) view = await runtime.run();
        if (cancellation) await cancellation;
      } catch (error) {
        const code = (error as { code?: string })?.code;
        trace.error ??= code ?? 'cloud_run_failed';
        return { status: 'failed', reason: code === 'OUTCOME_NOT_DURABLE' || code === 'OUTCOME_WITHHELD' ? 'outcome_not_durable' : 'cloud_run_failed' };
      } finally {
        signal.removeEventListener('abort', cancel);
      }
      if (signal.aborted) return { status: 'cancelled', reason: 'cancelled' };
      if (!host.consented()) return { status: 'cancelled', reason: 'consent_withdrawn' };
      if (!['completed', 'partial'].includes(view.status) || view.ledger?.observedCloud < 1 || view.ledger?.observedLocal !== 0) {
        return { status: 'deferred', reason: trace.error && DENIALS.has(trace.error) ? 'authority_denied' : 'no_cloud_answer' };
      }
      // Only Core's published, checked lines cross back; raw output never does.
      const lines = (view.artifact?.explanations ?? []).map((row: { body?: string }) => row.body)
        .filter((line: unknown): line is string => typeof line === 'string' && !!line);
      if (!lines.length) return { status: 'deferred', reason: 'no_grounded_answer' };
      try {
        const settled = await authority.submit({ ...base('settle_question'), scopeDigest });
        trace.settled = settled.complete === true;
      } catch { trace.settled = false; }
      return { status: 'answered', lines: lines.slice(0, 8) };
    } catch (error) {
      const code = (error as { code?: string })?.code ?? 'cloud_run_failed';
      trace.error ??= code;
      if (code === 'cancelled') return { status: 'cancelled', reason: 'cancelled' };
      if (code === 'consent_withdrawn') return { status: 'cancelled', reason: 'consent_withdrawn' };
      if (DENIALS.has(code)) return { status: 'deferred', reason: 'authority_denied' };
      return { status: 'failed', reason: 'cloud_run_failed' };
    } finally {
      if (!host.store) store.close();
    }
  });
}
