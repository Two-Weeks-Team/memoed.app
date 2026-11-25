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
  | 'user_activation' | 'input' | 'no_cloud_guard' | 'cancelled';
export type LocalRunResult =
  | { status: 'refused'; reason: LocalRefusal; generationCalls: 0 }
  | { status: 'ran'; view: Dict; state: Dict; generationCalls: number }
  /** An outcome could not be made durable, nor UNKNOWN in its place. The
   * claim is released; the next restore closes it as UNKNOWN once. */
  | { status: 'failed'; reason: 'outcome_not_durable'; generationCalls: number };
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
  signal?: AbortSignal;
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

const failure = (code: 'OUTCOME_WITHHELD' | 'OUTCOME_NOT_DURABLE') => Object.assign(new Error(code), { code });
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** The runtime journal contract over the C1 store: run-state CAS, a claim
 * that rechecks the run revision atomically, outcomes bound to the claim and
 * UNKNOWN for an interrupted SDK claim (A3 journal semantics).
 * `consumeResume()` reports a claim attempt that ended without a claim but
 * left an outcome to apply (an interrupted claim closed as UNKNOWN, or an
 * outcome recorded meanwhile): the pump should step again. */
export function companionLocalJournal(store: CompanionStore, ownerId: string, runId: string,
  route: 'companion_local' | 'companion_cloud' = 'companion_local') {
  let resume = false;
  const binding = (id: string, kind: string) => sha256Hex(canonicalJson({ ownerId, route, runId, effectId: id, kind }));
  // One deterministic nonce per effect, so a claim attempt after a restart is
  // the same admission and never a nonce replay. The cloud route keeps its own
  // nonce domain.
  const prefix = route === 'companion_local' ? 'companion-local:' : 'companion-cloud:';
  const nonce = async (id: string) => (await sha256Hex(prefix + canonicalJson([ownerId, runId, id]))).slice(0, 43);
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
      // Cheap check first: a state that already moved on takes no lock and
      // opens no write transaction. The admission rechecks it atomically.
      const saved = await store.loadRun(runId);
      const pending = saved?.state?.pending;
      if (saved?.state?.revision !== expected || pending?.id !== id) return false;
      const key = await binding(id, pending.kind), admit = async () => store.admit(id, key, await nonce(id), { runId, revision: expected });
      let admission = await admit();
      // Contention is transient (another document's interrupted-claim check
      // holds the lock without a claim): try once more, as the session does.
      if (admission.state === 'contended') { await pause(25); admission = await admit(); }
      if (admission.state === 'claimed') return true;
      // A claim left by an ended document is never executed again. Its lock
      // is released here and the next step of this same call closes it as
      // UNKNOWN once through loadOutcome (closeIfInterrupted).
      if (admission.state === 'interrupted') { store.release(id); resume = SDK_KINDS.has(pending.kind); }
      if (admission.state === 'recorded') resume = true;
      return false;
    },
    async recordOutcome(effect: Dict, event: CoreEvent) {
      if (!own(effect?.id) || event?.effectId !== effect.id) throw new Error('FOREIGN_OUTCOME');
      const key = await binding(effect.id, effect.kind);
      try { await store.recordOutcome(effect.id, key, record(event)); return; } catch { /* a definite write failure, below */ }
      // As in the C1 session (#106): an outcome that cannot be made durable
      // is never applied. UNKNOWN takes an SDK effect's place, and the claim
      // ends either way, so the next step or document closes it once.
      if (SDK_KINDS.has(effect.kind)) {
        try { await store.recordOutcome(effect.id, key, record(unknownEvent(effect.id, effect.kind))); }
        catch { store.release(effect.id); throw failure('OUTCOME_NOT_DURABLE'); }
        throw failure('OUTCOME_WITHHELD');
      }
      store.release(effect.id);
      throw failure('OUTCOME_NOT_DURABLE');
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
    consumeResume() { const value = resume; resume = false; return value; },
  };
}

function runtimeFor(options: LocalRunOptions, runId: string, locale: () => string, counter: { generation: number }) {
  const clock = options.clock ?? Date.now;
  const conditions = async () => !options.signal?.aborted && await environmentRefusal(options, locale()) === null;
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
    execute: (effect: Dict, context: { signal?: AbortSignal }) => {
      if (!SDK_KINDS.has(effect.kind)) return options.hostEffect(effect, context);
      const signals = [options.signal, context?.signal].filter((signal): signal is AbortSignal => !!signal);
      return sdk(effect, {signal: AbortSignal.any(signals)});
    },
  };
  // runtime.mjs is untyped JS; its option and method shapes are these.
  const create = createMemoedRuntime as unknown as (o: Dict) => {
    start(spec: Dict, configuration: Dict): Promise<Dict>; restore(runId: string): Promise<Dict>; run(): Promise<Dict>;
    cancel(): Promise<Dict>; readonly state: Dict;
  };
  const journal = companionLocalJournal(options.store, options.ownerId, runId);
  const runtime = create({ core: createMemoedCore({ process_bytes: options.process_bytes }), ports,
    journal, clock, onView: options.onView ?? (() => {}), engine: 'workflow', clockDomain: undefined });
  return { runtime, journal };
}
type Pump = ReturnType<typeof runtimeFor>;

/** Pumps the run to rest. A claim attempt that left an outcome to apply is
 * stepped again in this call. An outcome withheld for a failed write (UNKNOWN
 * recorded instead) is applied by a fresh pump, since the old one still
 * counts that effect as in flight; if not even UNKNOWN was durable, the run
 * stops with a failure result and the next restore closes the claim. */
async function drive(first: Pump, rebuild: () => Pump, runId: string, counter: { generation: number }): Promise<LocalRunResult> {
  let pump = first;
  for (let rebuilds = 0; ; rebuilds++) {
    try {
      let view = await pump.runtime.run();
      for (let again = 0; again < 4 && pump.journal.consumeResume(); again++) view = await pump.runtime.run();
      return { status: 'ran', view, state: pump.runtime.state, generationCalls: counter.generation };
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === 'OUTCOME_NOT_DURABLE' || (code === 'OUTCOME_WITHHELD' && rebuilds >= 3)) return { status: 'failed', reason: 'outcome_not_durable', generationCalls: counter.generation };
      if (code !== 'OUTCOME_WITHHELD') throw error;
      pump = rebuild();
      await pump.runtime.restore(runId);
    }
  }
}

/** Starts a local-only run in this document, or refuses before Core begins. */
export async function startCompanionLocalRun(options: LocalRunOptions & { spec: Dict; configuration: Dict }): Promise<LocalRunResult> {
  const { spec, configuration } = options;
  const refusal = requestRefusal(spec, configuration, options.ownerId)
    ?? (inputClear(spec) ? null : 'input')
    ?? await environmentRefusal(options, spec.locale);
  if (refusal || options.signal?.aborted) return { status: 'refused', reason: refusal ?? 'cancelled', generationCalls: 0 };
  // Core sees exactly what this document observed; no cloud route exists.
  const host = { platform: 'chrome', surface: 'firebase_web', sdkVersion: options.sdkVersion, localApi: true, localReady: true, secureContext: true,
    userActivation: true, noCloudGuardVerified: true, cloudApi: false, appCheckReady: false };
  const counter = { generation: 0 };
  const pump = runtimeFor(options, spec.runId, () => spec.locale, counter);
  await pump.runtime.start(structuredClone(spec), { ...structuredClone(configuration), host });
  const signal = options.signal;
  let cancellation: Promise<Dict> | undefined;
  const cancel = () => {
    cancellation ??= pump.runtime.cancel();
    void cancellation.catch(() => {});
  };
  signal?.addEventListener('abort', cancel, {once: true});
  try {
    if (signal?.aborted) cancel();
    const result = await drive(pump, () => runtimeFor(options, spec.runId, () => spec.locale, counter), spec.runId, counter);
    if (cancellation) return {status: 'ran', view: await cancellation, state: pump.runtime.state, generationCalls: counter.generation};
    return result;
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

/** Resumes a local run in a new document (restart or tab move) from the same
 * store. Recorded outcomes apply as is; nothing is reset or re-run.
 *
 * The document conditions are deliberately not a precondition here: recovery
 * (applying a recorded outcome, closing an interrupted claim as UNKNOWN, Core
 * expiry) dispatches nothing, and refusing it would leave the claim open.
 * Every new local measurement or generation still passes the port's
 * `localGuard`, which reads the same conditions as the start. */
export async function restoreCompanionLocalRun(options: LocalRunOptions & { runId: string }): Promise<LocalRunResult> {
  const saved = await options.store.loadRun(options.runId);
  if (!saved) throw new Error('RUN_NOT_FOUND');
  // Only runs this module started are stored here; still refuse anything
  // that is not this owner's CloudAI=false run.
  const spec = saved.state?.spec;
  if (spec?.scope?.cloudAi !== false) return { status: 'refused', reason: 'not_local_only', generationCalls: 0 };
  if (spec.ownerId !== options.ownerId) return { status: 'refused', reason: 'owner', generationCalls: 0 };
  const counter = { generation: 0 };
  const pump = runtimeFor(options, options.runId, () => spec.locale, counter);
  await pump.runtime.restore(options.runId);
  return drive(pump, () => runtimeFor(options, options.runId, () => spec.locale, counter), options.runId, counter);
}
