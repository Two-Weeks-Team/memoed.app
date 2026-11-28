import {createMemoedCore} from '../../../adapters/web/memoed.mjs';
import {startCompanionLocalRun} from './local-run.ts';
import {openCompanionStore, sha256Hex} from './sdk-session.ts';
import {prepareKoreanGoal, restoreKoreanLines} from './translate-goal.ts';
import type {ReadyKoreanGoal, TranslatorFactory} from './translate-goal.ts';
import type {LocalRunOptions} from './local-run.ts';
import type {ChromeGoal, GoalResult} from './chrome-goal-channel.ts';

type HostPort = Pick<LocalRunOptions, 'process_bytes' | 'firebaseAi' | 'sdkVersion' | 'createAi' | 'noCloudGuard' | 'environment' | 'port'>
  & {translator?: TranslatorFactory;
    /** D-24: the on-device Translator route for Korean Goals. Off unless set (the submission build answers
     * Korean questions only through the consented cloud page); a Korean Goal then defers as 'language'. */
    koreanOnDevice?: boolean;
    demo?: {generation: number; role: DemoTextRole}};
const OWNER = 'chrome-profile-local';
const DATABASE = 'memoed-chrome-goals-v1';
export const DEMO_JOURNAL_PREFIX = 'memoed-demo-ai-v1:';
export type DemoTextRole = 'syntheticNote' | 'syntheticReading' | 'sessionNote';

export type GoalRef = {originalId: string; revision: number};
export type GoalRecord = {original: {id: string}; revision: number};
export type GoalSnapshot = {records: GoalRecord[]; sources: GoalRef[]; sourceVersions: unknown[]};

/** The one explicitly offered reading as a Core source (`reading:<goal id>`)
 * and its inference snapshot. Shared by the local and the cloud route. */
export function goalSnapshot(core: (request: Record<string, unknown>) => {ok: boolean; result?: unknown}, goal: ChromeGoal,
  ownerId: string, now: number, sourcePrefix = 'reading:', demoRole?: DemoTextRole): GoalSnapshot {
  function compute<T>(operation: string, fields: Record<string, unknown>): T {
    const response = core({schemaVersion: 1, operation, ...fields});
    if (!response.ok) throw new Error('CORE_REJECTED');
    return response.result as T;
  }
  const isNote = demoRole === 'syntheticNote' || demoRole === 'sessionNote';
  const kind = isNote ? 'note' : 'web';
  const text = compute<{content: {originalSha256: string}; originalBytes: number}>('text_content',
    {sourceKind: kind, contentRevision: 1, purpose: isNote ? 'own_record' : 'reference', text: goal.excerpt});
  const sourceId = sourcePrefix + goal.id;
  return compute<GoalSnapshot>('source_inference_snapshot', {ownerId, sources: [{
    schemaVersion: 1, id: sourceId, ownerId, kind, origin: isNote ? 'own_capture' : 'unknown_import',
    isSample: demoRole === 'syntheticNote' || demoRole === 'syntheticReading', status: 'active',
    uploadStatus: 'pending', rowRevision: 1, contentRevision: 1, sourceEpoch: 1,
    original: {sha256: text.content.originalSha256, bytes: text.originalBytes, availability: 'local', handle: sourceId},
    content: text.content, correction: null, sourceDeclaredAt: null, firstObservedAtMs: now, recordedAtMs: now,
  }]});
}

/** Records named by a read_tool command, from the Goal snapshot only. */
export function goalRecords(snapshot: GoalSnapshot, refs: GoalRef[]) {
  return snapshot.records.filter(record =>
    refs.some(ref => ref.originalId === record.original.id && ref.revision === record.revision));
}

// All scope is manufactured from the single, explicitly offered reference.
// The opener cannot provide policies, tools, credentials or a source ID.
export async function runChromeGoal(offered: ChromeGoal, signal: AbortSignal, host: HostPort): Promise<GoalResult> {
  if (signal.aborted || Date.now() >= offered.deadline) return {status: 'cancelled', reason: 'cancelled'};
  // A Korean Goal runs as English analysis text translated on the device; its answer lines are
  // mapped back to the reading's own Korean sentences (translate-goal.ts). Nothing leaves the device.
  let korean: Awaited<ReturnType<typeof prepareKoreanGoal>> | null = null;
  // D-24: without the Korean on-device setting no Translator is touched and nothing runs.
  if (offered.locale === 'ko' && host.koreanOnDevice !== true) return {status: 'deferred', reason: 'language'};
  if (offered.locale === 'ko') {
    korean = await prepareKoreanGoal(offered, host.translator, {signal});
    if (korean.status !== 'ready') return {status: 'deferred', reason: 'language'};
    if (signal.aborted) { korean.back.destroy?.(); return {status: 'cancelled', reason: 'cancelled'}; }
  }
  const goal = korean?.status === 'ready' ? korean.goal : offered;
  try {
    return await runGoal(goal, korean?.status === 'ready' ? korean : null, signal, host);
  } finally {
    if (korean?.status === 'ready') korean.back.destroy?.();
  }
}

async function runGoal(goal: ChromeGoal, korean: ReadyKoreanGoal | null, signal: AbortSignal, host: HostPort): Promise<GoalResult> {
  const core = createMemoedCore(host);
  type Ref = GoalRef;
  const now = Date.now();
  // A translated reading is a derived analysis text, never the original: its own source ID says so.
  const snapshot = goalSnapshot(core, goal, OWNER, now, korean ? 'translation-en:' : 'reading:', host.demo?.role);
  const digest = await sha256Hex(JSON.stringify([goal.id, goal.deadline, goal.locale, goal.question, snapshot.sourceVersions]));
  const scope = {digest, epoch: 1, sourceRevision: 1, cloudAi: false, sync: false, share: false, serverSequence: 1,
    sources: snapshot.sources, sourceVersions: snapshot.sourceVersions};
  const options = {ownerId: OWNER, ...host, signal};
  // This lock also prevents simultaneous admission when the same Goal is replayed.
  const database = host.demo ? DEMO_JOURNAL_PREFIX + host.demo.generation + ':' + goal.id : DATABASE;
  return navigator.locks.request(database + ':' + goal.id, async () => {
    if (signal.aborted || Date.now() >= goal.deadline) return {status: 'cancelled', reason: 'cancelled'};
    const store = await openCompanionStore({database, ownerId: OWNER});
    try {
      if (await store.loadRun(goal.id)) return {status: 'deferred', reason: 'goal_already_used'};
      const result = await startCompanionLocalRun({
        ...options, store,
        spec: {runId: goal.id, ownerId: OWNER, kind: 'text_goal', locale: goal.locale,
          lease: {generation: 1, expiresAtMs: goal.deadline}, scope, nowMs: now,
          deadlineMs: goal.deadline, stopAtMs: goal.deadline, inputRef: goal.id, inputText: goal.question, records: snapshot.records},
        configuration: {
          mode: 'only_on_device', localAllowed: true, transportId: 'web-fetch-single',
          modelProfile: {id: 'chrome-local-reference-v1', localModel: 'chrome-managed', cloudModel: null,
            configDigest: 'chrome-local-reference-v1', evidenceId: 'firebase-js-13.3.0-single-generation',
            inputTokenLimit: 4096, outputTokenLimit: 1024, modalities: ['text'], features: [], languages: ['en']},
          bounds: [{mode: 'only_on_device', maximum: 1, cloudMaximum: 0,
            evidenceId: 'firebase-js-13.3.0-single-generation', configDigest: 'chrome-local-reference-v1'}],
        },
        authority: async () => ({
          ownerId: OWNER, scopeDigest: digest, epoch: 1, sourceRevision: 1, cloudAi: false, sync: false, share: false,
          deleted: false, observedAtMs: Date.now(), leaseGeneration: 1, serverSequence: 1, sourceVersions: snapshot.sourceVersions,
        }),
        hostEffect: async effect => {
          switch (effect.kind) {
            case 'refresh_authority':
              return {type: 'authority_refreshed', effectId: effect.id};
            case 'reserve_attempts':
              return {type: 'reservation_committed', effectId: effect.id, receiptId: 'local:' + effect.id};
            case 'read_tool': {
              const refs: Ref[] = effect.command.sources;
              const records = goalRecords(snapshot, refs);
              return {type: 'host_completed', effectId: effect.id, success: records.length === refs.length,
                receiptId: 'local:' + effect.id, records};
            }
            case 'commit_artifact':
              // The runtime journal stores this outcome with the same Goal.
              return {type: 'host_completed', effectId: effect.id, success: true, receiptId: 'local:' + effect.id, records: []};
            case 'cancel_operation':
            case 'release_reservation':
              return {type: 'cleanup_finished', effectId: effect.id, success: true};
            default: throw new Error('UNSUPPORTED_LOCAL_EFFECT');
          }
        },
      });
      if (signal.aborted) return {status: 'cancelled', reason: 'cancelled'};
      if (result.status !== 'ran') return {status: result.status === 'failed' ? 'failed' : 'deferred', reason: result.reason};
      if (!['completed', 'partial'].includes(result.view.status) || result.view.ledger.observedLocal < 1
        || result.view.ledger.observedCloud !== 0) return {status: 'deferred', reason: 'no_local_answer'};
      if (result.view.artifact?.answer?.status === 'insufficient_evidence') return {status: 'deferred', reason: 'no_grounded_answer'};
      // Only Core's published, checked lines can cross back. Never return raw output.
      const lines = (result.view.artifact?.explanations ?? [])
        .map((row: {body?: string}) => row.body)
        .filter((line: unknown): line is string => typeof line === 'string' && !!line);
      if (!lines.length) return {status: 'deferred', reason: 'no_grounded_answer'};
      if (korean) {
        // The answer is already recorded: a failed restoration drops lines, it does not fail the Goal.
        let restored: string[] = [];
        try { restored = await restoreKoreanLines(lines.slice(0, 8), korean, signal); } catch { restored = []; }
        if (signal.aborted) return {status: 'cancelled', reason: 'cancelled'};
        return restored.length ? {status: 'answered', lines: restored} : {status: 'deferred', reason: 'no_grounded_answer'};
      }
      return {status: 'answered', lines: lines.slice(0, 8)};
    } finally {
      store.close();
      if (host.demo) indexedDB.deleteDatabase(database);
    }
  });
}
