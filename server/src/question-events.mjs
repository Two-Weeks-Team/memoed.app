// Route-acceptance record of device question runs (memoed-authority-export/v1).
//
// The authority writes permit, claim and revoke events inside the transaction that
// decides them (authority.mjs recordQuestionEvent). Refusals happen outside any
// committed transaction, so the HTTP layer records them here: "reject" when a
// request naming a run failed authentication after its ID token was verified, or
// its receipt was refused; "deny" for any other authority refusal. Refusals are
// recorded only under an account whose ID token and App Check token were verified,
// and are rate limited per account and in total, so a client cannot write events
// into another account or without bound.
import { randomUUID } from 'node:crypto';

import { workspacePaths } from './authority.mjs';

export const exportSchema = 'memoed-authority-export/v1';
export const questionEventKinds = Object.freeze(['permit', 'claim', 'revoke', 'deny', 'reject']);
const retentionMs = 30 * 86_400_000;
const id = (text) => typeof text === 'string' && text.length > 0 && text.length <= 128 && !/[^A-Za-z0-9._:-]/u.test(text);

// limiter is taken per account; globalLimiter (optional) bounds all accounts together. Events dropped by
// either are counted and logged at most once a minute per limit (question_event_dropped), without accounts.
export function createQuestionEventLog({ store, clock = Date.now, limiter, globalLimiter, log = () => {} }) {
  if (typeof store?.runTransaction !== 'function') throw new TypeError('invalid_question_event_log');
  const drops = new Map([['account', { dropped: 0, loggedAtMs: null }], ['all', { dropped: 0, loggedAtMs: null }]]);
  function dropped(limit) {
    const entry = drops.get(limit);
    entry.dropped += 1;
    const now = clock();
    if (entry.loggedAtMs !== null && now - entry.loggedAtMs < 60_000) return;
    try { log({ event: 'question_event_dropped', at: new Date(now).toISOString(), limit, dropped: entry.dropped }); } catch { /* never fails */ }
    entry.loggedAtMs = now;
    entry.dropped = 0;
  }
  function take(source, key, limit) {
    try { source?.take(key); return true; } catch { dropped(limit); return false; }
  }
  return {
    // Best effort: returns false when the event is not recorded (invalid, limited or failed).
    async record({ ownerId, workspaceId, runId, kind }) {
      if (!id(ownerId) || !id(workspaceId) || !id(runId) || !['deny', 'reject'].includes(kind)) return false;
      if (!take(limiter, ownerId, 'account') || !take(globalLimiter, 'all', 'all')) return false;
      try {
        const at = clock();
        if (!Number.isSafeInteger(at) || at < 0) return false;
        const path = workspacePaths(ownerId, workspaceId)('questionEvents', [runId, kind, at, randomUUID()]);
        await store.runTransaction(async (tx) => { tx.set(path, { runId, kind, at, deleteAfterMs: at + retentionMs }); });
        return true;
      } catch { return false; }
    },
  };
}

// Reads one account workspace's events inside [windowStart, windowEnd] (ISO 8601 UTC)
// through the store's listQuestionEvents port, oldest first.
export async function exportQuestionEvents({ store, ownerId, workspaceId, packetId, windowStart, windowEnd, pageSize = 500 }) {
  const start = Date.parse(windowStart);
  const end = Date.parse(windowEnd);
  const utc = (text) => typeof text === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/u.test(text);
  if (!utc(windowStart) || !utc(windowEnd) || !(start <= end) || typeof packetId !== 'string' || packetId.length === 0
    || packetId.length > 256 || typeof store?.listQuestionEvents !== 'function') {
    throw Object.assign(new Error('invalid_export_request'), { code: 'invalid_export_request' });
  }
  const workspacePath = workspacePaths(ownerId, workspaceId)();
  const events = [];
  let after;
  for (;;) {
    const page = await store.listQuestionEvents(workspacePath, pageSize, after);
    for (const event of page) {
      if (questionEventKinds.includes(event?.kind) && id(event.runId) && Number.isSafeInteger(event.at)
        && event.at >= start && event.at <= end) events.push(event);
    }
    if (page.length < pageSize) break;
    after = page.at(-1).path;
  }
  events.sort((a, b) => a.at - b.at || a.runId.localeCompare(b.runId) || a.kind.localeCompare(b.kind));
  return { schema: exportSchema, packet_id: packetId, window_start: windowStart, window_end: windowEnd,
    events: events.map((event) => ({ run_id: event.runId, kind: event.kind, at: new Date(event.at).toISOString(),
      ...(['on_device', 'in_cloud'].includes(event.inferenceSource) ? { inference_source: event.inferenceSource,
        provenance_evidence: event.provenanceEvidence, receipt_sha256: event.receiptSha256,
        source_recorded_at: new Date(event.sourceRecordedAtMs).toISOString() } : {}) })) };
}
