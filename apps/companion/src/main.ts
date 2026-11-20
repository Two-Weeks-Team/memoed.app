/** C1 entry point of the Chrome document companion. It reports this
 * document's session and Chrome local availability only. No Firebase app,
 * App Check token, capability key or return channel exists until PR-C2 and
 * the requesters (M2-03/M2-05) connect them, so this page executes no effect
 * and sends no AI traffic (its CSP also sets connect-src 'none'). */
import * as firebaseAi from 'firebase/ai';
import { SDK_VERSION } from 'firebase/app';
import { describeSession } from './sdk-session.ts';

const output = document.getElementById('session');
try {
  const report = await describeSession({ sdkVersion: SDK_VERSION, firebaseAi });
  if (output) output.textContent = JSON.stringify(report, null, 1);
} catch {
  // Do not render SDK errors: they can carry request or authentication data.
  if (output) output.textContent = 'Session report unavailable.';
}
