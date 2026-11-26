/** Hybrid Goal of the cloud page (D-21, docs/execution/v5.5/chrome-hybrid-contract.md).
 *
 * With the user's cloud consent the Goal runs PREFER_ON_DEVICE through the
 * official Firebase AI Logic SDK: the SDK answers on the device when Chrome's
 * model is available and falls back to the cloud when it is not. The server
 * grants, permits and claims the run exactly as for the cloud-only Goal, before
 * any SDK call, whichever branch answers; every response records the SDK's own
 * `inferenceSource`.
 *
 * Without consent the request is local-only (ONLY_ON_DEVICE, CloudAI=false):
 * no PREFER object, no server call, no cloud route. That run is the existing
 * local run, which also requires its document's no-cloud guard. */
import type { ChromeGoal, GoalResult } from '../chrome-goal-channel.ts';
import { hybridMode, runCloudGoal } from './cloud-goal-run.ts';
import type { CloudGoalHost, CloudTrace } from './cloud-goal-run.ts';

export interface HybridGoalHost extends CloudGoalHost {
  /** The existing ONLY_ON_DEVICE local run (`runChromeGoal`), used without consent. */
  runLocal: (goal: ChromeGoal, signal: AbortSignal) => Promise<GoalResult>;
}

export async function runHybridGoal(goal: ChromeGoal, signal: AbortSignal, host: HybridGoalHost, trace?: CloudTrace): Promise<GoalResult> {
  let consented = false;
  try { consented = host.consented() === true; } catch { consented = false; }
  if (hybridMode(consented) === 'only_on_device') return host.runLocal(goal, signal);
  return runCloudGoal(goal, signal, host, trace, 'prefer_on_device');
}
