/** W5: prepare the English local model on a page click, without a question, token count or cloud request. */
import {text, uiLanguage} from './question-locale.ts';

type FirebaseAi = typeof import('firebase/ai');
type CreateOptions = {expectedInputs: {type: 'text'; languages: string[]}[];
  expectedOutputs: {type: 'text'; languages: string[]}[]; signal: AbortSignal};
type Provider = {availability(options: CreateOptions): Promise<string>};
type Preparation = {status: 'available' | 'unavailable' | 'cancelled' | 'activation_required' | 'language'; before?: string; after?: string};
type Options = {
  activated: boolean; locale: string; signal: AbortSignal;
  firebaseAi: Pick<FirebaseAi, 'InferenceMode' | 'getGenerativeModel'>;
  createAi: () => ReturnType<FirebaseAi['getAI']>;
  provider?: Provider; onProgress?: (value: number) => void;
};

export async function prepareDeviceModel(options: Options): Promise<Preparation> {
  if (!options.activated) return {status: 'activation_required'};
  if (options.signal.aborted) return {status: 'cancelled'};
  if (options.locale !== 'en') return {status: 'language'}; // D-24: no Korean Translator path.
  const provider = options.provider;
  if (!provider) return {status: 'unavailable'};
  const createOptions: CreateOptions = {expectedInputs: [{type: 'text', languages: ['en']}],
    expectedOutputs: [{type: 'text', languages: ['en']}], signal: options.signal};
  const before = await provider.availability(createOptions);
  if (options.signal.aborted) return {status: 'cancelled', before};
  if (!['available', 'downloadable', 'downloading'].includes(before)) return {status: 'unavailable', before};
  const model = options.firebaseAi.getGenerativeModel(options.createAi(), {
    mode: options.firebaseAi.InferenceMode.ONLY_ON_DEVICE,
    inCloudParams: {model: 'memoed-unused-local-only'},
    onDeviceParams: {createOptions},
  });
  await model.initializeDeviceModel(value => {
    if (!options.signal.aborted && Number.isFinite(value)) options.onProgress?.(Math.max(0, Math.min(1, value)));
  });
  if (options.signal.aborted) return {status: 'cancelled', before};
  const after = await provider.availability(createOptions);
  if (options.signal.aborted) return {status: 'cancelled', before, after};
  return {status: after === 'available' ? 'available' : 'unavailable', before, after};
}

/** Both product documents use the same explicit preparation button. Firebase Auth/App Check are not started here. */
export function connectDeviceModelPreparation(button: HTMLButtonElement, status: HTMLElement,
  host: Pick<Options, 'firebaseAi' | 'createAi'> & { isAllowed?: () => Promise<boolean> }): () => void {
  const language = uiLanguage(button.ownerDocument.documentElement.lang || navigator.language);
  let controller: AbortController | null = null;
  const cancel = () => { controller?.abort(); };
  button.textContent = text('deviceModelPrepare', language);
  button.onclick = () => {
    if (!navigator.userActivation.isActive || controller) return;
    const current = new AbortController();
    controller = current;
    button.disabled = true;
    status.textContent = text('deviceModelPreparing', language);
    status.dataset.state = 'preparing';
    delete status.dataset.before;
    delete status.dataset.after;
    const allowed = host.isAllowed?.() ?? Promise.resolve(true);
    void allowed.then(ok => ok ? prepareDeviceModel({...host, activated: true, locale: 'en', signal: current.signal,
      provider: (globalThis as {LanguageModel?: Provider}).LanguageModel,
      onProgress: value => {status.textContent = `${text('deviceModelPreparing', language)} ${Math.floor(value * 100)}%`;},
    }) : null).then(result => {
      if (!result) {
        status.dataset.state = 'extension_required';
        status.textContent = text('extensionRequired', language);
        return;
      }
      status.dataset.state = result.status;
      if (result.before) status.dataset.before = result.before;
      if (result.after) status.dataset.after = result.after;
      status.textContent = result.status === 'cancelled' ? ''
        : text(result.status === 'available' ? 'deviceModelReady' : 'deviceModelUnavailable', language);
    }).catch(() => {
      status.dataset.state = current.signal.aborted ? 'cancelled' : 'failed';
      status.textContent = current.signal.aborted ? '' : text('deviceModelUnavailable', language);
    }).finally(() => { controller = null; button.disabled = false; });
  };
  addEventListener('pagehide', cancel, {once: true});
  return cancel;
}
