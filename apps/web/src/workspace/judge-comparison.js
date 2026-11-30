import { sha256Text } from './chrome-reading.js';

export const normalizeQuestion = value => value.normalize('NFC').replace(/[\p{Cc}\s]+/gu, ' ').trim();

export async function comparisonKey(source, question) {
  return JSON.stringify([source.chromeReadingId, source.originalSha256, await sha256Text(normalizeQuestion(question))]);
}

export function recordComparison(results, result) {
  if (result.status !== 'answered') return;
  const { requestedMode, selectedMode, inferenceSource, cloudMeasured } = result;
  if (requestedMode === 'only_on_device' && selectedMode === 'only_on_device'
    && inferenceSource === 'on_device' && !cloudMeasured) results.set('device', result);
  if (requestedMode === 'prefer_on_device' && selectedMode === 'prefer_on_device'
    && ['on_device', 'in_cloud'].includes(inferenceSource)) results.set('prefer', result);
  if (inferenceSource === 'in_cloud' && ((requestedMode === 'prefer_on_device'
    && ['prefer_on_device', 'only_in_cloud'].includes(selectedMode))
    || (requestedMode === 'only_in_cloud' && selectedMode === 'only_in_cloud'))) results.set('cloud', result);
}
