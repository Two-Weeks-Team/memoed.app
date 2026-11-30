import {CLOUD_GOAL_CHANNEL, GOAL_CHANNEL, JUDGE_CLOUD_CHANNEL, JUDGE_LOCAL_CHANNEL} from '../../companion/src/chrome-goal-channel.ts';
import type {ChromeGoal, GoalResult} from '../../companion/src/chrome-goal-channel.ts';

import {openChromeGoal} from '../../companion/src/open-chrome-goal.ts';

export type CompanionRoute = 'local' | 'cloud';
export function openCompanion(goal: ChromeGoal, onResult: (result: GoalResult) => void, route: CompanionRoute = 'local') {
  const target = route === 'cloud' ? MEMOED_COMPANION_CLOUD_URL : MEMOED_COMPANION_URL;
  const channel = MEMOED_JUDGE_WORKSPACE_ORIGIN
    ? (route === 'cloud' ? JUDGE_CLOUD_CHANNEL : JUDGE_LOCAL_CHANNEL)
    : (route === 'cloud' ? CLOUD_GOAL_CHANNEL : GOAL_CHANNEL);
  if (!target) throw new Error('not_configured');
  return openChromeGoal({ target, channel, goal, onResult });
}
