import { createDeviceQuestionVerification, deviceQuestionOperations } from './device-question.mjs';

// docs: memoed-v55-ios-host docs/execution/v5.5/ios-question-authority-contract.md §2.
export const iosQuestionPath = '/v0/ios-question-verification';
export const iosQuestionOperations = deviceQuestionOperations;

export function createIosQuestionVerification({ authority, verification }) {
  return createDeviceQuestionVerification({ authority, verification, role: 'ios_requester' });
}
