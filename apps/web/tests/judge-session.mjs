export const judgeDestination = '/workspace/?view=memories&open=src-judge-carmel-guide';

export function judgeTestUrl(base, code = process.env.MEMOED_JUDGE_TEST_CODE) {
  if (!code) throw new Error('Set MEMOED_JUDGE_TEST_CODE for the local judge Worker');
  const url = new URL('/for-judge/', base);
  url.searchParams.set('code', code);
  return url;
}

export async function enterJudge(context, base) {
  if (!process.env.MEMOED_JUDGE_TEST_CODE) return;
  const response = await context.request.get(judgeTestUrl(base).href, { maxRedirects: 0 });
  if (response.status() !== 303 || response.headers().location !== judgeDestination) {
    throw new Error('The local Worker did not establish the test judge session');
  }
}
