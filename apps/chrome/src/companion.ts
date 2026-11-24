import {GOAL_CHANNEL, goalId, recordKeys} from '../../companion/src/chrome-goal-channel.ts';
import type {ChromeGoal, GoalResult} from '../../companion/src/chrome-goal-channel.ts';

const REASONS = new Set(['browser_unsupported', 'not_configured', 'availability', 'readiness', 'language',
  'no_local_answer', 'no_grounded_answer', 'cancelled', 'local_run_failed', 'goal_already_used',
  'support', 'user_activation', 'input', 'no_cloud_guard', 'outcome_not_durable']);
function validResult(result: unknown): result is GoalResult {
  return (recordKeys(result, 'lines,status') && result.status === 'answered' && Array.isArray(result.lines)
    && result.lines.length > 0 && result.lines.length <= 8
    && result.lines.every((line: unknown) => typeof line === 'string' && line.length > 0 && line.length <= 4000))
    || (recordKeys(result, 'reason,status') && ['deferred', 'cancelled', 'failed'].includes(result.status) && REASONS.has(result.reason));
}

// The caller opens this synchronously from a user click. Only the compiled URL
// is a possible destination. No caller or page data is included in that URL.
export function openCompanion(goal: ChromeGoal, onResult: (result: GoalResult) => void) {
  if (!MEMOED_COMPANION_URL) throw new Error('not_configured');
  const origin = new URL(MEMOED_COMPANION_URL).origin;
  const nonce = crypto.randomUUID();
  const scoped = structuredClone(goal);
  const companion = window.open(MEMOED_COMPANION_URL, '_blank');
  if (!companion) throw new Error('popup_blocked');
  let challenge: string | null = null;
  let settled = false;
  const timer = window.setTimeout(() => finish({status: 'deferred', reason: 'timed_out'}), Math.max(0, scoped.deadline - Date.now()));
  const watch = window.setInterval(() => {
    if (companion.closed) finish({status: 'deferred', reason: 'companion_closed'});
  }, 300);
  function finish(result: GoalResult) {
    if (settled) return;
    settled = true;
    window.clearInterval(watch);
    window.clearTimeout(timer);
    window.removeEventListener('message', receive);
    window.removeEventListener('pagehide', pagehide);
    onResult(result);
  }
  function cancel() {
    if (settled) return;
    try {
      if (challenge && !companion!.closed) companion!.postMessage({
        channel: GOAL_CHANNEL, type: 'cancel', id: scoped.id, nonce, challenge,
      }, origin);
    } catch { /* Local cancellation still closes the return channel. */ }
    finish({status: 'cancelled', reason: 'cancelled'});
  }
  function pagehide() { cancel(); }
  function receive(event: MessageEvent) {
    if (settled || event.origin !== origin || event.source !== companion || event.ports?.length
      || Date.now() >= scoped.deadline || event.data?.channel !== GOAL_CHANNEL) return;
    const body: unknown = event.data;
    if (recordKeys(body, 'challenge,channel,type') && body.type === 'ready' && goalId(body.challenge)) {
      if (challenge && challenge !== body.challenge) {
        finish({status: 'deferred', reason: 'companion_changed'});
      } else if (!challenge) {
        challenge = body.challenge;
        try {
          companion!.postMessage({channel: GOAL_CHANNEL, type: 'offer', nonce, challenge, ...scoped}, origin);
        } catch {
          finish({status: 'failed', reason: 'post_failed'});
        }
      }
      return;
    }
    if (challenge && recordKeys(body, 'challenge,channel,id,nonce,result,type') && body.type === 'result'
      && body.challenge === challenge && body.nonce === nonce && body.id === scoped.id && validResult(body.result)) {
      finish(body.result);
    }
  }
  window.addEventListener('message', receive);
  window.addEventListener('pagehide', pagehide, {once: true});
  return {cancel};
}
