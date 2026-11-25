import { createDeviceQuestionVerification, deviceQuestionOperations } from './device-question.mjs';

export const androidQuestionPath = '/v0/android-question-verification';
export const androidQuestionOperations = deviceQuestionOperations;

export function createAndroidQuestionVerification({ authority, verification }) {
  return createDeviceQuestionVerification({ authority, verification, role: 'android_requester' });
}
