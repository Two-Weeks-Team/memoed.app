export const JUDGE_EXTENSION_ID = 'oapmbcnpgnghjcnlpmhjigfjfnhmdlgp';
export const JUDGE_EXTENSION_VERSION = '0.1.1';
export const JUDGE_EXTENSION_RELEASE = 'memoed-judge-v1';
export const JUDGE_STATUS = 'memoed.judge.status.v1';
export const JUDGE_READING = 'memoed.judge.reading.v1';
export const JUDGE_READING_SAVED = 'memoed.judge.reading.saved.v1';
export const judgeUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const englishText = () => ({
  expectedInputs: [{ type: 'text', languages: ['en'] }],
  expectedOutputs: [{ type: 'text', languages: ['en'] }],
});

export function judgeBrowser(navigator = globalThis.navigator) {
  const hints = navigator?.userAgentData;
  const major = hints?.brands?.find(item => item.brand === 'Google Chrome')?.version;
  if (hints?.mobile !== false || !/^\d+$/.test(major ?? '')) return 'unsupported';
  return Number(major) >= 157 ? 'ready' : 'needs-update';
}

export async function readChromeSetup(navigator = globalThis.navigator, languageModel = globalThis.LanguageModel) {
  const browser = judgeBrowser(navigator);
  let model = 'unknown';
  if (browser === 'ready') {
    try {
      const availability = await languageModel?.availability(englishText());
      if (['available', 'downloadable', 'downloading', 'unavailable'].includes(availability)) model = availability;
    } catch { /* Unknown when Chrome cannot report the model. */ }
  }
  return { browser, model };
}

export function askJudgeExtension(message, runtime = globalThis.chrome?.runtime, timeout = 850) {
  return new Promise(resolve => {
    if (!runtime?.sendMessage) { resolve(null); return; }
    const timer = setTimeout(() => resolve(null), timeout);
    const finish = value => { clearTimeout(timer); resolve(value); };
    try {
      runtime.sendMessage(JUDGE_EXTENSION_ID, message, reply => finish(runtime.lastError ? null : reply));
    } catch { finish(null); }
  });
}

export async function checkJudgeExtension(runtime = globalThis.chrome?.runtime, timeout = 850) {
  const nonce = crypto.randomUUID();
  const reply = await askJudgeExtension({ type: JUDGE_STATUS, nonce }, runtime, timeout);
  return reply?.nonce === nonce && reply.version === JUDGE_EXTENSION_VERSION && reply.release === JUDGE_EXTENSION_RELEASE;
}

export async function hasJudgeInstallation() {
  return judgeBrowser() === 'ready' && await checkJudgeExtension();
}
