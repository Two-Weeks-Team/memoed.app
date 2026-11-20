/** Companion-local CloudAI=false run (inference-contract.md, D1 and
 * "Companion boundary", PR-C2). This is the one place the companion owns a
 * RunState: only `createMemoedCore({process_bytes})` and
 * `createMemoedRuntime({core,ports,journal,clock,onView,engine,clockDomain})`
 * drive it, and its journal is an adapter over the C1 claim/outcome store.
 *
 * Only ONLY_ON_DEVICE with CloudAI=false is accepted; there is no PREFER,
 * cloud or remote-relay variant to fall back to. Before Core begins, every
 * condition must be observed in this document: support (top-level secure
 * branded Chrome >= 157, pinned SDK, a local API), language (a run locale the
 * model profile lists), availability and readiness (`availability()` is
 * exactly "available" for that locale), user activation, text-only input and
 * the no-cloud guard. Any unclear one ends with no Core run, no SDK object,
 * zero generation and zero cloud traffic. During the run the port's
 * `localGuard` reads the same conditions again before each local measurement
 * and generation, and the port re-asks availability right before
 * `generateContent`.
 *
 * Recovery follows the store's claim liveness: a recorded outcome is applied
 * as is, an interrupted SDK claim is closed as UNKNOWN once and never re-run,
 * and a claim whose document is alive is left alone. The lease and the single
 * deadline are whatever Core fixed at the start; nothing here extends them. */
import * as firebasePort from '../../../adapters/web/firebase-port.mjs';
import { createMemoedCore } from '../../../adapters/web/memoed.mjs';
import { createMemoedRuntime } from '../../../adapters/web/runtime.mjs';
import { canonicalJson, describeSession, sha256Hex } from './sdk-session.ts';
import type { CompanionEnvironment, CompanionStore, CoreEvent, OutcomeRecord, PortHooks } from './sdk-session.ts';

type Dict = Record<string, any>;
export type LocalRefusal =
  | 'not_local_only' | 'owner' | 'support' | 'language' | 'availability' | 'readiness'
  | 'user_activation' | 'input' | 'no_cloud_guard';
export type LocalRunResult =
  | { status: 'refused'; reason: LocalRefusal; generationCalls: 0 }
  | { status: 'ran'; view: Dict; state: Dict; generationCalls: number };
export interface LocalRunOptions {
  ownerId: string;
  process_bytes: (input: Uint8Array) => Uint8Array;
  store: CompanionStore;
  firebaseAi: Dict; createAi: (request: Dict) => unknown; sdkVersion: string;
  environment?: CompanionEnvironment;
  /** Current authority for this owner/run (the Store's; synthetic in tests). */
  authority: () => Promise<Dict>;
  /** Non-SDK effects (authority refresh, reservation, read, commit, cleanup). */
  hostEffect: (effect: Dict, options: { signal?: AbortSignal }) => Promise<CoreEvent>;
  /** True only while this document's no-cloud guard holds (its CSP). */
  noCloudGuard: () => boolean;
  clock?: () => number;
  onView?: (view: Dict) => void;
  port?: Pick<PortHooks, 'measureLocalInput' | 'measureLocalOutput' | 'observeResponse'>;
}
const SDK_KINDS = new Set(['measure_input', 'invoke_sdk']);
const unknownEvent = (id: string, kind: string): CoreEvent => kind === 'measure_input'
  ? { type: 'input_measurement_failed', effectId: id, error: 'unknown' }
  : { type: 'sdk_failed', effectId: id, error: 'unknown', noDispatchVerified: false };
const record = (event: CoreEvent): OutcomeRecord => ({ eventJson: JSON.stringify(event), receipt: null, receiptError: null });
const environmentOf = (options: LocalRunOptions) => options.environment ?? globalThis as CompanionEnvironment;

/** Requester-shaped checks: the run asks for nothing but local generation. */
function requestRefusal(spec: Dict, configuration: Dict, ownerId: string): LocalRefusal | null {
  const bounds = configuration?.bounds;
  if (configuration?.mode !== 'only_on_device' || configuration.localAllowed !== true || spec?.scope?.cloudAi !== false
    || !Array.isArray(bounds) || bounds.length === 0 || bounds.some((b: Dict) => b?.mode !== 'only_on_device' || b.cloudMaximum !== 0)) return 'not_local_only';
  if (spec.ownerId !== ownerId) return 'owner';
  const locale = spec.locale;
  if ((locale !== 'ko' && locale !== 'en') || !Array.isArray(configuration.modelProfile?.languages) || !configuration.modelProfile.languages.includes(locale)) return 'language';
  return null;
}
/** Text-only input: local media measurement is unverified (firebase-port). */
const inputClear = (spec: Dict) => typeof spec.inputText === 'string' && spec.inputText.trim() !== ''
  && !spec.audioChunks && spec.includeVision !== true && (spec.media === undefined || spec.media === null);

/** This document's conditions for a local route, read now. */
async function environmentRefusal(options: LocalRunOptions, locale: string): Promise<LocalRefusal | null> {
  const env = environmentOf(options);
  const report = await describeSession({ sdkVersion: options.sdkVersion, firebaseAi: options.firebaseAi, environment: env, locales: [locale] });
  if (!report.executable || !report.localApi) return 'support';
  const availability = report.availability?.[locale];
  if (availability === 'downloadable' || availability === 'downloading') return 'readiness';
  if (availability !== 'available') return 'availability';
  const activation = report.userActivation;
  if (!activation || !(activation.isActive || activation.hasBeenActive)) return 'user_activation';
  let guarded = false;
  try { guarded = options.noCloudGuard() === true; } catch { guarded = false; }
  return guarded ? null : 'no_cloud_guard';
}

/** The runtime journal contract over the C1 store: run-state CAS, a claim
 * that rechecks the run revision atomically, outcomes bound to the claim and
 * UNKNOWN for an interrupted SDK claim (A3 journal semantics). */
function storeJournal(store: CompanionStore, ownerId: string, runId: string) {
  const binding = (id: string, kind: string) => sha256Hex(canonicalJson({ ownerId, route: 'companion_local', runId, effectId: id, kind }));
  // One deterministic nonce per effect, so a claim attempt after a restart is
  // the same admission and never a nonce replay.
  const nonce = async (id: string) => (await sha256Hex('companion-local:' + canonicalJson([ownerId, runId, id]))).slice(0, 43);
  const own = (id: unknown) => typeof id === 'string' && id.startsWith(runId + ':');
  async function recorded(id: string, kind: string): Promise<CoreEvent | null> {
    const outcome = await store.outcome(id, await binding(id, kind));
    if (!outcome) return null;
    const event = JSON.parse(outcome.eventJson);
    return event?.effectId === id ? event : null;
  }
  return {
    async load(id: string) { if (id !== runId) throw new Error('FOREIGN_RUN'); return store.loadRun(runId); },
    async commit(expected: number, result: Dict) {
      if (result?.state?.spec?.runId !== runId || result.state.spec.ownerId !== ownerId) throw new Error('INVALID_JOURNAL_STATE');
      return store.commitRun(runId, expected, result);
    },
    async claim(id: string, expected: number) {
      if (!own(id)) throw new Error('FOREIGN_EFFECT');
      const saved = await store.loadRun(runId);
      const pending = saved?.state?.pending;
      if (saved?.state?.revision !== expected || pending?.id !== id) return false;
      const key = await binding(id, pending.kind);
      const admission = await store.admit(id, key, await nonce(id), { runId, revision: expected });
      if (admission.state === 'claimed') return true;
      // A claim left by an ended document is UNKNOWN, recorded once; the
      // next step applies it. It is never executed again here.
      if (admission.state === 'interrupted') {
        if (SDK_KINDS.has(pending.kind)) await store.closeInterrupted(id, key, record(unknownEvent(id, pending.kind)));
        else store.release(id);
      }
      return false;
    },
    async recordOutcome(effect: Dict, event: CoreEvent) {
      if (!own(effect?.id) || event?.effectId !== effect.id) throw new Error('FOREIGN_OUTCOME');
      await store.recordOutcome(effect.id, await binding(effect.id, effect.kind), record(event));
    },
    async loadOutcome(id: string, kind: string) {
      if (!own(id)) throw new Error('FOREIGN_EFFECT');
      const event = await recorded(id, kind);
      if (event || !SDK_KINDS.has(kind)) return event;
      // Only the current pending SDK effect can be closed as UNKNOWN, and
      // only when its claimant's lock is free: a live claim is left alone.
      const saved = await store.loadRun(runId);
      if (saved?.state?.pending?.id !== id || saved.state.pending.kind !== kind) return null;
      const closed = await store.closeIfInterrupted(id, await binding(id, kind), record(unknownEvent(id, kind)));
      return closed === 'closed' || closed === 'recorded' ? recorded(id, kind) : null;
    },
  };
}

function runtimeFor(options: LocalRunOptions, runId: string, locale: () => string, counter: { generation: number }) {
  const clock = options.clock ?? Date.now;
  const conditions = async () => await environmentRefusal(options, locale()) === null;
  const sdk = (firebasePort.createFirebaseSdkPort as unknown as (o: Dict) => (effect: Dict, c: Dict) => Promise<CoreEvent>)({
    firebaseAi: options.firebaseAi, createAi: options.createAi, sdkVersion: options.sdkVersion, clock,
    // The port asks this before every ONLY_ON_DEVICE measurement and
    // generation, ahead of any SDK object: support, availability, readiness,
    // activation and the guard may have changed since the start.
    localGuard: conditions,
    measureLocalInput: options.port?.measureLocalInput ?? firebasePort.measureChromeInput,
    measureLocalOutput: options.port?.measureLocalOutput ?? firebasePort.measureChromeOutput,
    ...(options.port?.observeResponse ? { observeResponse: options.port.observeResponse } : {}),
    onDispatch: async () => { counter.generation++; },
  });
  const ports = {
    authority: options.authority,
    execute: (effect: Dict, context: { signal?: AbortSignal }) => SDK_KINDS.has(effect.kind) ? sdk(effect, { signal: context?.signal }) : options.hostEffect(effect, { signal: context?.signal }),
  };
  // runtime.mjs is untyped JS; its option and method shapes are these.
  const create = createMemoedRuntime as unknown as (o: Dict) => {
    start(spec: Dict, configuration: Dict): Promise<Dict>; restore(runId: string): Promise<Dict>; run(): Promise<Dict>; readonly state: Dict;
  };
  return create({ core: createMemoedCore({ process_bytes: options.process_bytes }), ports,
    journal: storeJournal(options.store, options.ownerId, runId), clock, onView: options.onView ?? (() => {}), engine: 'workflow', clockDomain: undefined });
}

/** Starts a local-only run in this document, or refuses before Core begins. */
export async function startCompanionLocalRun(options: LocalRunOptions & { spec: Dict; configuration: Dict }): Promise<LocalRunResult> {
  const { spec, configuration } = options;
  const refusal = requestRefusal(spec, configuration, options.ownerId)
    ?? (inputClear(spec) ? null : 'input')
    ?? await environmentRefusal(options, spec.locale);
  if (refusal) return { status: 'refused', reason: refusal, generationCalls: 0 };
  // Core sees exactly what this document observed; no cloud route exists.
  const host = { platform: 'chrome', surface: 'firebase_web', sdkVersion: options.sdkVersion, localApi: true, localReady: true, secureContext: true,
    userActivation: true, noCloudGuardVerified: true, cloudApi: false, appCheckReady: false };
  const counter = { generation: 0 };
  const runtime = runtimeFor(options, spec.runId, () => spec.locale, counter);
  await runtime.start(structuredClone(spec), { ...structuredClone(configuration), host });
  const view = await runtime.run();
  return { status: 'ran', view, state: runtime.state, generationCalls: counter.generation };
}

/** Resumes a local run in a new document (restart or tab move) from the same
 * store. Recorded outcomes apply as is; nothing is reset or re-run. */
export async function restoreCompanionLocalRun(options: LocalRunOptions & { runId: string }): Promise<LocalRunResult> {
  const saved = await options.store.loadRun(options.runId);
  if (!saved) throw new Error('RUN_NOT_FOUND');
  // Only runs this module started are stored here; still refuse anything
  // that is not this owner's CloudAI=false run.
  const spec = saved.state?.spec;
  if (spec?.scope?.cloudAi !== false) return { status: 'refused', reason: 'not_local_only', generationCalls: 0 };
  if (spec.ownerId !== options.ownerId) return { status: 'refused', reason: 'owner', generationCalls: 0 };
  const counter = { generation: 0 };
  const runtime = runtimeFor(options, options.runId, () => spec.locale, counter);
  await runtime.restore(options.runId);
  const view = await runtime.run();
  return { status: 'ran', view, state: runtime.state, generationCalls: counter.generation };
}
