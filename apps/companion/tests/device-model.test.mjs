import assert from 'node:assert/strict';
import {test} from 'node:test';
import {prepareDeviceModel} from '../src/device-model.ts';

function setup(states = ['downloadable', 'available']) {
  const calls = [];
  const host = {
    activated: true, locale: 'en', signal: new AbortController().signal,
    provider: {availability: async options => {calls.push(['availability', options]); return states.shift();}},
    createAi: () => {calls.push(['ai']); return {};},
    firebaseAi: {InferenceMode: {ONLY_ON_DEVICE: 'ONLY_ON_DEVICE'}, getGenerativeModel(ai, params) {
      calls.push(['model', params]);
      return {initializeDeviceModel: async progress => {calls.push(['initialize']); progress?.(.25); progress?.(1);},
        generateContent: () => assert.fail('preparation must not generate'), countTokens: () => assert.fail('preparation must not count tokens')};
    }},
  };
  return {calls, host};
}

test('no activation, unsupported language or cancellation creates no SDK object', async () => {
  for (const override of [{activated: false}, {locale: 'ko'}, {signal: AbortSignal.abort()}]) {
    const {host, calls} = setup();
    const result = await prepareDeviceModel({...host, ...override});
    assert.notEqual(result.status, 'available');
    assert.equal(calls.length, 0);
  }
});

test('a click prepares ONLY_ON_DEVICE and verifies downloadable to available without inference', async () => {
  const {host, calls} = setup(), progress = [];
  const result = await prepareDeviceModel({...host, onProgress: value => progress.push(value)});
  assert.deepEqual(result, {status: 'available', before: 'downloadable', after: 'available'});
  const params = calls.find(([name]) => name === 'model')[1];
  assert.equal(params.mode, 'ONLY_ON_DEVICE');
  assert.equal(params.inCloudParams.model, 'memoed-unused-local-only');
  assert.deepEqual(params.onDeviceParams.createOptions.expectedInputs, [{type: 'text', languages: ['en']}]);
  assert.deepEqual(params.onDeviceParams.createOptions.expectedOutputs, [{type: 'text', languages: ['en']}]);
  assert.equal(params.onDeviceParams.createOptions.signal, host.signal);
  assert.deepEqual(progress, [.25, 1]);
  assert.equal(calls.filter(([name]) => name === 'initialize').length, 1);
});

test('a missing or unavailable API creates no Firebase object', async () => {
  for (const provider of [undefined, {availability: async () => 'unavailable'}]) {
    const {host, calls} = setup();
    assert.equal((await prepareDeviceModel({...host, provider})).status, 'unavailable');
    assert.equal(calls.length, 0);
  }
});

test('cancellation during initialization cannot report a ready model', async () => {
  const {host} = setup(), controller = new AbortController();
  host.firebaseAi.getGenerativeModel = () => ({initializeDeviceModel: async () => {controller.abort();}});
  assert.equal((await prepareDeviceModel({...host, signal: controller.signal})).status, 'cancelled');
});

test('an SDK preparation failure is preserved and is not retried or replaced by cloud', async () => {
  const {host} = setup(), original = new Error('synthetic local download failure'); let calls = 0;
  host.firebaseAi.getGenerativeModel = () => ({initializeDeviceModel: async () => {calls++; throw original;}});
  await assert.rejects(prepareDeviceModel(host), error => error === original);
  assert.equal(calls, 1);
});
