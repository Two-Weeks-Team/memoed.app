import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {runChromeGoal} from '../../companion/src/chrome-goal-run.ts';
import {environment, holdOpen, process_bytes as cli, sdkStub} from '../../companion/tests/companion-fixture.mjs';

const wasmDir = new URL('../../../target/web-pkg/', import.meta.url);
const glue = await readFile(new URL('memoed_wasm.js',wasmDir));
const {default:init,process_bytes:wasm} = await import('data:text/javascript;base64,' + glue.toString('base64'));
await init({module_or_path: await readFile(new URL('memoed_wasm_bg.wasm',wasmDir))});
const decoder = new TextDecoder();

function options(goal, {gate, availability = 'available', sourcePrefix = 'reading:'} = {}) {
  const operations = new Set();
  const stub = sdkStub({
    text: JSON.stringify({type:'plan',steps:[{tool:'get_evidence',sources:[{originalId:sourcePrefix+goal.id,revision:1}]}]}),
    source:'ON_DEVICE', chromeAdapter:{mode:'only_on_device'}, gate,
  });
  return {operations,stub,host:{
    process_bytes(input) {
      const message = JSON.parse(decoder.decode(input));
      operations.add(message.operation);
      const response = wasm(input);
      assert.deepEqual(JSON.parse(decoder.decode(response)), JSON.parse(decoder.decode(cli(input))), message.operation);
      return response;
    },
    environment:{...environment,LanguageModel:{availability:async()=>availability}},
    firebaseAi:stub.firebaseAi,createAi:stub.createAi,sdkVersion:'13.3.0',noCloudGuard:()=>true,
    port:{measureLocalInput:async()=>({totalTokens:15,contextWindow:4096}),measureLocalOutput:async()=>({totalTokens:10})},
  }};
}
const makeGoal = () => ({id:crypto.randomUUID(), deadline:Date.now()+45_000, question:'parking',
  excerpt:'Check the parking sign before dawn.',locale:'en'});

test('same local Goal runs real WASM with byte-protocol CLI parity and returns checked reference', async () => {
  const goal = makeGoal();
  const {host,stub,operations} = options(goal);
  const prior = globalThis.LanguageModel;
  globalThis.LanguageModel = host.environment.LanguageModel;
  try {
    const result = await runChromeGoal(goal,new AbortController().signal,host);
    assert.deepEqual(result,{status:'answered',lines:['Reference with no confirmed visit: Check the parking sign before dawn.']});
    assert.equal(stub.calls.generateContent,1);
    assert.equal(stub.calls.countTokens,0);
    assert.ok(operations.has('source_inference_snapshot') && operations.has('runtime_begin')
      && operations.has('runtime_prepare_effect') && operations.has('runtime_advance'), [...operations].join(', '));
    assert.deepEqual(await runChromeGoal(goal,new AbortController().signal,host),
      {status:'deferred',reason:'goal_already_used'});
    assert.equal(stub.calls.generateContent,1);
  } finally {globalThis.LanguageModel = prior;}
});

test('a model that would require download is deferred with no SDK generation', async () => {
  const goal = makeGoal();
  const {host,stub} = options(goal,{availability:'downloadable'});
  assert.deepEqual(await runChromeGoal(goal,new AbortController().signal,host),{status:'deferred',reason:'readiness'});
  assert.equal(stub.total,0);
});

test('stopping the same Goal aborts an in-flight SDK signal and returns no answer', {timeout:10_000}, async () => {
  const goal = makeGoal();
  const gate = holdOpen();
  const {host,stub} = options(goal,{gate:gate.gate});
  const prior = globalThis.LanguageModel;
  globalThis.LanguageModel = host.environment.LanguageModel;
  const controller = new AbortController();
  try {
    const running = runChromeGoal(goal,controller.signal,host);
    const started = await Promise.race([running,stub.started.then(()=>null)]);
    assert.equal(started,null,JSON.stringify(started));
    controller.abort();
    assert.deepEqual(await running,{status:'cancelled',reason:'cancelled'});
    assert.equal(stub.calls.generateContent,1);
    assert.equal(stub.calls.signals[0].aborted,true);
  } finally {
    gate.release();
    globalThis.LanguageModel = prior;
  }
});

function fakeTranslator(log, {fail} = {}) {
  const koEn = new Map([['새벽 전에 주차 표지판을 확인하세요.', 'Check the parking sign before dawn.'],
    ['주차는 언제 확인하나요?', 'When to check parking?']]);
  return {
    async availability() { return 'available'; },
    async create({sourceLanguage}) {
      log.push('create:' + sourceLanguage);
      return {destroy() { log.push('destroy:' + sourceLanguage); },
        async translate(text) { if (fail) throw fail; return sourceLanguage === 'ko' ? koEn.get(text) : '[ko]' + text; }};
    },
  };
}
const koreanGoal = () => ({id:crypto.randomUUID(), deadline:Date.now()+45_000, question:'주차는 언제 확인하나요?',
  excerpt:'새벽 전에 주차 표지판을 확인하세요.', locale:'ko'});

test('a Korean Goal runs the English route on a translated source and answers with the original Korean sentence', async () => {
  const goal = koreanGoal();
  const log = [];
  // The translated reading enters Core as a derived source, never as the original reading.
  const {host,stub,operations} = options(goal,{sourcePrefix:'translation-en:'});
  const prior = globalThis.LanguageModel;
  globalThis.LanguageModel = host.environment.LanguageModel;
  try {
    const result = await runChromeGoal(goal,new AbortController().signal,{...host,translator:fakeTranslator(log),koreanOnDevice:true});
    assert.deepEqual(result,{status:'answered',lines:['방문 미확인 참고 자료: 새벽 전에 주차 표지판을 확인하세요.']});
    assert.equal(stub.calls.generateContent,1);
    assert.ok(operations.has('source_inference_snapshot'));
    assert.deepEqual(log.filter(entry => entry.startsWith('destroy')).sort(), ['destroy:en','destroy:ko']);
  } finally {globalThis.LanguageModel = prior;}
});

test('D-24: without the Korean on-device setting a Korean Goal defers as language and touches no Translator or SDK', async () => {
  const goal = koreanGoal();
  const log = [];
  const {host,stub} = options(goal,{sourcePrefix:'translation-en:'});
  assert.deepEqual(await runChromeGoal(goal,new AbortController().signal,{...host,translator:fakeTranslator(log)}),{status:'deferred',reason:'language'});
  assert.deepEqual(log,[]);assert.equal(stub.total,0);
});

test('a Korean Goal with no usable translator defers as language, cleans up, and never generates', async () => {
  for (const translator of [undefined, fakeTranslator([], {fail:new Error('crashed')})]) {
    const goal = koreanGoal();
    const {host,stub} = options(goal,{sourcePrefix:'translation-en:'});
    assert.deepEqual(await runChromeGoal(goal,new AbortController().signal,{...host,translator,koreanOnDevice:true}),{status:'deferred',reason:'language'});
    assert.equal(stub.total,0);
  }
  // Cancelled right after translation: no answer, and both translators are destroyed.
  const goal = koreanGoal();
  const log = [];
  const controller = new AbortController();
  const {host,stub} = options(goal,{sourcePrefix:'translation-en:'});
  const translator = fakeTranslator(log);
  const create = translator.create;
  translator.create = async options => { const made = await create(options); if (options.sourceLanguage === 'en') controller.abort(); return made; };
  assert.deepEqual(await runChromeGoal(goal,controller.signal,{...host,translator,koreanOnDevice:true}),{status:'cancelled',reason:'cancelled'});
  assert.equal(stub.total,0);
  assert.ok(log.includes('destroy:en'), log.join(','));
});
