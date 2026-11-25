import { createDeviceQuestionVerification, deviceQuestionOperations } from './device-question.mjs';

// docs: memoed-v55-chrome-host docs/execution/v5.5/web-question-authority-contract.md §6.
export const webQuestionPath = '/v0/web-question-verification';
export const webQuestionOperations = deviceQuestionOperations;

export function createWebQuestionVerification({ authority, verification }) {
  return createDeviceQuestionVerification({ authority, verification, role: 'web_requester' });
}
