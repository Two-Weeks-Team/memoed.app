/** Return channel of the Chrome document companion (inference-contract.md,
 * "Companion boundary", PR-C2). It carries a requester's bound effect or
 * cancellation into the C1 session and returns the recorded envelope and
 * receipt to that requester only.
 *
 * Transport: `window.postMessage` between this top-level document and the
 * requester window that opened it (`window.opener`). Every message is
 * accepted only when the browser-attested `event.origin` is a provisioned
 * requester origin and `event.source` is that expected window, never this
 * document itself. The reply goes to that same `event.source` with
 * `targetOrigin` pinned to the attested origin, so the browser drops it if
 * that window has navigated elsewhere. MessagePort transfers are refused:
 * a port message has no origin or source to check. BroadcastChannel cannot
 * reach another origin, and the CSP keeps `connect-src 'none'`.
 *
 * The requester context comes from the provisioned origin map, never from
 * the body. A body is exactly `{channel, type, requestId, message}`; nothing
 * else in it is read as an instruction. The effect and capability inside
 * `message` are verified by the C1 session (D4) before any claim.
 *
 * Each return is bound to the effect and capability of its request: the
 * envelope and receipt must name that effect, the capability and effect
 * deadline must still be open, and the durable cancellation tombstone is read
 * again right before the reply. A redelivery of the same effect gets the
 * recorded envelope from the store; nothing is executed again. */
import { REQUESTER_CONTEXTS, requesterKey } from './sdk-session.ts';
import type { CancelResult, CompanionSession, CompanionStore, ExecuteResult, Sender } from './sdk-session.ts';

export const CHANNEL_ID = 'memoed-companion-return-v1';
const REQUEST_ID = /^[A-Za-z0-9_-]{8,128}$/;
const BODY_KEYS = 'channel,message,requestId,type';

/** The part of a `MessageEvent` the channel reads. */
export interface ChannelEvent { origin: string; source: unknown; data: unknown; ports?: ArrayLike<unknown> }
export interface ChannelTarget {
  addEventListener(type: 'message', listener: (event: ChannelEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: ChannelEvent) => void): void;
}
interface ReplyTarget { postMessage(message: unknown, options: { targetOrigin: string }): void }
export type ReturnResult = ExecuteResult | CancelResult | { status: 'failed'; reason: string };
export interface ChannelReply {
  channel: string; type: 'result'; requestId: string | null;
  /** The effect and capability nonce this result belongs to; null when the
   * request was rejected before its effect could be bound. */
  effectId: string | null; nonce: string | null; result: ReturnResult;
}
export interface ReturnChannel { close(): void }

type Dict = Record<string, any>;
const isRecord = (value: unknown): value is Dict => !!value && typeof value === 'object' && !Array.isArray(value);
const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;
/** A serialized requester origin: a Chrome extension id, or an https origin
 * with no path, wildcard or `null`. */
function originShape(origin: string): boolean {
  if (EXTENSION_ORIGIN.test(origin)) return true;
  try { const url = new URL(origin); return url.protocol === 'https:' && url.origin === origin; } catch { return false; }
}

export function createReturnChannel({ session, store, target, requesters, expectedSource, self = null, clock = Date.now, onDrop = () => {} }: {
  session: CompanionSession; store: CompanionStore; target: ChannelTarget;
  /** Provisioned requester origin → requester context (REQUESTER_CONTEXTS). */
  requesters: Readonly<Record<string, string>>;
  /** The requester window allowed to talk to this document (window.opener). */
  expectedSource: () => unknown;
  /** This document's own window: a message from it is never a requester's. */
  self?: unknown;
  clock?: () => number;
  /** Silent drops (no reply is sent): reason only, never message content. */
  onDrop?: (reason: string) => void;
}): ReturnChannel {
  if (!isRecord(requesters) || typeof session?.execute !== 'function' || typeof store?.cancelled !== 'function'
    || typeof target?.addEventListener !== 'function' || typeof expectedSource !== 'function') throw new TypeError('INVALID_RETURN_CHANNEL');
  const allowed = new Map<string, string>();
  for (const [origin, context] of Object.entries(requesters)) {
    if (!originShape(origin) || !REQUESTER_CONTEXTS.includes(context)) throw new TypeError('INVALID_RETURN_CHANNEL');
    allowed.set(origin, context);
  }
  let closed = false;
  /** The browser-attested sender, or why the message is dropped unanswered. */
  function attested(event: ChannelEvent): { sender: Sender; source: ReplyTarget } | string {
    const origin = event?.origin;
    if (typeof origin !== 'string' || !allowed.has(origin)) return 'origin';
    const source = event.source, expected = expectedSource();
    if (!source || source === self || source !== expected) return 'source';
    if (event.ports && event.ports.length > 0) return 'ports';
    if (typeof (source as Partial<ReplyTarget>).postMessage !== 'function') return 'source';
    return { sender: Object.freeze({ origin, context: allowed.get(origin)! }), source: source as ReplyTarget };
  }
  function reply(source: ReplyTarget, origin: string, message: ChannelReply) {
    // The requester window must still be the expected one when the result is
    // ready; the pinned targetOrigin covers a navigation inside it.
    if (closed || expectedSource() !== source) { onDrop('source_changed'); return; }
    try { source.postMessage(message, { targetOrigin: origin }); } catch { onDrop('post_failed'); }
  }
  /** Return-time binding of an executed or recorded envelope. */
  async function returnable(message: Dict, result: ExecuteResult, sender: Sender): Promise<ReturnResult> {
    if (result.status !== 'executed' && result.status !== 'recorded' && result.status !== 'withheld') return result;
    const effect = message.effect, capability = message.capability;
    if (result.envelope?.effectId !== effect.id || (result.receipt !== null && result.receipt?.effectId !== effect.id)) return { status: 'rejected', reason: 'effect_mismatch' };
    const now = clock();
    if (now >= capability.expiresAtMs || now >= effect.request.deadlineMs) return { status: 'rejected', reason: 'expired' };
    let cancelled: boolean;
    try { cancelled = await store.cancelled(effect.id, await requesterKey(sender, capability)); } catch { return { status: 'failed', reason: 'cancel_state_unreadable' }; }
    const returnedAt = clock();
    if (returnedAt >= capability.expiresAtMs || returnedAt >= effect.request.deadlineMs) return { status: 'rejected', reason: 'expired' };
    return cancelled ? { status: 'rejected', reason: 'cancelled' } : result;
  }
  async function handle(event: ChannelEvent) {
    if (closed) return;
    const from = attested(event);
    if (typeof from === 'string') { onDrop(from); return; }
    const { sender, source } = from, data = event.data;
    const requestId = isRecord(data) && typeof data.requestId === 'string' && REQUEST_ID.test(data.requestId) ? data.requestId : null;
    const answer = (result: ReturnResult, effectId: string | null = null, nonce: string | null = null) =>
      reply(source, sender.origin, { channel: CHANNEL_ID, type: 'result', requestId, effectId, nonce, result });
    if (!isRecord(data) || Object.keys(data).sort().join(',') !== BODY_KEYS || data.channel !== CHANNEL_ID || requestId === null
      || (data.type !== 'execute' && data.type !== 'cancel')) { answer({ status: 'rejected', reason: 'message_shape' }); return; }
    try {
      if (data.type === 'cancel') {
        const result = await session.cancel(data.message, sender);
        const bound = result.status !== 'rejected';
        answer(result, bound ? data.message.effectId : null, bound ? data.message.capability.nonce : null);
        return;
      }
      const result = await session.execute(data.message, sender);
      // A verified request names its effect; a rejected one is not echoed.
      const bound = result.status !== 'rejected';
      answer(await returnable(data.message, result, sender), bound ? data.message.effect.id : null, bound ? data.message.capability.nonce : null);
    } catch {
      answer({ status: 'failed', reason: 'channel_error' });
    }
  }
  const listener = (event: ChannelEvent) => { void handle(event); };
  target.addEventListener('message', listener);
  return {
    close() { if (closed) return; closed = true; target.removeEventListener('message', listener); },
  };
}
