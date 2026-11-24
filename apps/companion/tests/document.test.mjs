import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ask, bound, environment, execute, flight, key, NOW, OWNER,
  REQUESTER, requesterWindow, sdkStub,
} from './companion-fixture.mjs';
import { connectCompanionDocument } from '../src/document.ts';

function browserWindow(opener) {
  const listeners = new Map();
  return {
    ...environment,
    opener,
    addEventListener(type, listener) { listeners.set(type, listener); },
    removeEventListener(type, listener) {
      if (listeners.get(type) === listener) listeners.delete(type);
    },
    dispatch(event) { listeners.get('message')?.(event); },
    hide() { listeners.get('pagehide')?.(); },
  };
}

function options(host, sdk, provision) {
  return { host, firebaseAi: sdk.firebaseAi, sdkVersion: '13.3.0', provision, clock: () => NOW };
}

test('a trusted binding opens the return channel for the opener and closes on pagehide', async () => {
  const opener = requesterWindow();
  const host = browserWindow(opener);
  const sdk = sdkStub();
  const started = await connectCompanionDocument(options(host, sdk, async () => ({
    ownerId: OWNER,
    requesters: { [REQUESTER]: 'chrome_extension' },
    createAi: sdk.createAi,
    authority: { kind: 'local', capabilityKeys: { [REQUESTER]: key } },
  })));
  assert.equal(started.connected, true);
  try {
    const body = execute(await bound(flight().result.effect));
    const result = await ask({ win: host }, opener, body);
    assert.equal(result.effectId, body.message.effect.id);
    assert.equal(result.nonce, body.message.capability.nonce);
    assert.equal(result.result.status, 'executed');
    assert.equal(sdk.calls.countTokens, 1);
    host.hide();
    host.dispatch({ origin: REQUESTER, source: opener, data: execute(body.message) });
    assert.equal(opener.received.length, 1);
    assert.equal(sdk.calls.countTokens, 1);
  } finally {
    host.hide();
  }
});

test('a standalone status document never loads provisioning or dispatches', async () => {
  const sdk = sdkStub();
  const host = browserWindow(null);
  const result = await connectCompanionDocument(options(host, sdk, async () => {
    assert.fail('direct document open must not load provisioning');
  }));
  assert.equal(result.report.executable, true);
  assert.equal(result.connected, false);
  assert.equal(sdk.total, 0);
});

test('pagehide during provisioning leaves no attached return channel', async () => {
  const opener = requesterWindow();
  const host = browserWindow(opener);
  const sdk = sdkStub();
  const started = await connectCompanionDocument(options(host, sdk, async () => {
    host.hide();
    return {
      ownerId: OWNER, requesters: { [REQUESTER]: 'chrome_extension' }, createAi: sdk.createAi,
      authority: { kind: 'local', capabilityKeys: { [REQUESTER]: key } },
    };
  }));
  assert.equal(started.connected, false);
  assert.equal(sdk.total, 0);
  assert.equal(opener.received.length, 0);
});

test('a server binding tied to another origin or requester context never opens the channel', async () => {
  const opener = requesterWindow();
  const sdk = sdkStub();
  for (const change of [
    { companionOrigin: 'https://elsewhere.example' },
    { context: 'windows_runtime' },
    { ownerId: 'wrong-owner' },
  ]) {
    const host = browserWindow(opener);
    const subject = {
      ownerId: OWNER, origin: REQUESTER, context: 'chrome_extension',
      companionOrigin: environment.location.origin, ...change,
    };
    await assert.rejects(connectCompanionDocument(options(host, sdk, () => ({
      ownerId: OWNER,
      requesters: { [REQUESTER]: 'chrome_extension' },
      createAi: sdk.createAi,
      authority: {
        kind: 'server', verifier: { subject, keys: new Map() },
        getCredentials() { assert.fail('an unbound session must not request credentials'); },
      },
    }))), /INVALID_DOCUMENT_PROVISIONING/);
  }
  assert.equal(sdk.total, 0);
});
