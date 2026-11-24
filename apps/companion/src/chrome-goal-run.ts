import {createMemoedCore} from '../../../adapters/web/memoed.mjs';
import {startCompanionLocalRun} from './local-run.ts';
import {openCompanionStore, sha256Hex} from './sdk-session.ts';
import type {LocalRunOptions} from './local-run.ts';
import type {ChromeGoal, GoalResult} from './chrome-goal-channel.ts';

type HostPort = Pick<LocalRunOptions, 'process_bytes' | 'firebaseAi' | 'sdkVersion' | 'createAi' | 'noCloudGuard' | 'environment' | 'port'>;
const OWNER = 'chrome-profile-local';
const DATABASE = 'memoed-chrome-goals-v1';

// All scope is manufactured from the single, explicitly offered reference.
// The opener cannot provide policies, tools, credentials or a source ID.
export async function runChromeGoal(goal: ChromeGoal, signal: AbortSignal, host: HostPort): Promise<GoalResult> {
  if (signal.aborted || Date.now() >= goal.deadline) return {status: 'cancelled', reason: 'cancelled'};
  const core = createMemoedCore(host);
  type Ref = {originalId: string; revision: number};
  type RecordSnapshot = {original: {id: string}; revision: number};
  function compute<T>(operation: string, fields: Record<string, unknown>): T {
    const response = core({schemaVersion: 1, operation, ...fields});
    if (!response.ok) throw new Error('CORE_REJECTED');
    return response.result as T;
  }
  const now = Date.now();
  const text = compute<{content: {originalSha256: string}; originalBytes: number}>('text_content',
    {sourceKind: 'web', contentRevision: 1, purpose: 'reference', text: goal.excerpt});
  const sourceId = 'reading:' + goal.id;
  const snapshot = compute<{records: RecordSnapshot[]; sources: Ref[]; sourceVersions: unknown[]}>('source_inference_snapshot', {ownerId: OWNER, sources: [{
    schemaVersion: 1, id: sourceId, ownerId: OWNER, kind: 'web', origin: 'unknown_import', isSample: false, status: 'active',
    uploadStatus: 'pending', rowRevision: 1, contentRevision: 1, sourceEpoch: 1,
    original: {sha256: text.content.originalSha256, bytes: text.originalBytes, availability: 'local', handle: sourceId},
    content: text.content, correction: null, sourceDeclaredAt: null, firstObservedAtMs: now, recordedAtMs: now,
  }]});
  const digest = await sha256Hex(JSON.stringify([goal.id, goal.deadline, goal.locale, goal.question, snapshot.sourceVersions]));
  const scope = {digest, epoch: 1, sourceRevision: 1, cloudAi: false, sync: false, share: false, serverSequence: 1,
    sources: snapshot.sources, sourceVersions: snapshot.sourceVersions};
  const options = {ownerId: OWNER, ...host, signal};
  // This lock also prevents simultaneous admission when the same Goal is replayed.
  return navigator.locks.request(DATABASE + ':' + goal.id, async () => {
    if (signal.aborted || Date.now() >= goal.deadline) return {status: 'cancelled', reason: 'cancelled'};
    const store = await openCompanionStore({database: DATABASE, ownerId: OWNER});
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
              const refs = effect.command.sources;
              const records = snapshot.records.filter(record =>
                refs.some((ref: Ref) => ref.originalId === record.original.id && ref.revision === record.revision));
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
      // Only Core's published, checked lines can cross back. Never return raw output.
      const lines = (result.view.artifact?.explanations ?? [])
        .map((row: {body?: string}) => row.body)
        .filter((line: unknown): line is string => typeof line === 'string' && !!line);
      if (!lines.length) return {status: 'deferred', reason: 'no_grounded_answer'};
      return {status: 'answered', lines: lines.slice(0, 8)};
    } finally {
      store.close();
    }
  });
}
