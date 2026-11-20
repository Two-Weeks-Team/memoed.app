/** Entry point of the Chrome document companion. It reports this document's
 * session and Chrome local availability, then connects the return channel
 * (PR-C2) when this document has been provisioned.
 *
 * Provisioning is the requester side's job and does not exist yet: the owner,
 * the requester origins (M2-03 extension, M2-05 Windows runtime), one local
 * capability key per origin (D4; server-signed capability in M1-03) and the Firebase app
 * all arrive later. Until then `provisioning()` is null, so no store is
 * opened, no message is heard and no effect runs. The page sends no AI
 * traffic either way: its CSP sets connect-src 'none'. */
import * as firebaseAi from 'firebase/ai';
import { SDK_VERSION } from 'firebase/app';
import { createCompanionSession, createLocalCapabilityVerifier, createOriginHmacAuthenticator, describeSession, openCompanionStore } from './sdk-session.ts';
import { createReturnChannel } from './return-channel.ts';
import type { ChannelTarget } from './return-channel.ts';

interface Provisioning {
  ownerId: string;
  /** Requester origin → requester context. */
  requesters: Readonly<Record<string, string>>;
  /** One non-extractable HMAC verify key per requester origin (D4): a
   * requester cannot sign a capability for another origin. */
  capabilityKeys: Readonly<Record<string, CryptoKey>>;
  /** Creates the Firebase AI instance for one bound request. */
  createAi: (request: Record<string, unknown>) => unknown;
}
/** No requester, key or Firebase app is distributed to this page yet. */
function provisioning(): Provisioning | null { return null; }

const output = document.getElementById('session');
try {
  const report = await describeSession({ sdkVersion: SDK_VERSION, firebaseAi });
  if (output) output.textContent = JSON.stringify(report, null, 1);
  const provided = provisioning();
  if (report.executable && provided) {
    const store = await openCompanionStore({ ownerId: provided.ownerId });
    const session = await createCompanionSession({
      ownerId: provided.ownerId, firebaseAi, createAi: provided.createAi, sdkVersion: SDK_VERSION, store,
      verifier: createLocalCapabilityVerifier({ ownerId: provided.ownerId, allowedOrigins: Object.keys(provided.requesters),
        authenticate: createOriginHmacAuthenticator(provided.capabilityKeys) }),
    });
    // Only the window that opened this tab, at a provisioned origin, is heard.
    const channel = createReturnChannel({ session, store, target: window as unknown as ChannelTarget, requesters: provided.requesters,
      expectedSource: () => window.opener, self: window });
    addEventListener('pagehide', () => { channel.close(); store.close(); session.dispose(); }, { once: true });
  }
} catch {
  // Do not render SDK errors: they can carry request or authentication data.
  if (output) output.textContent = 'Session report unavailable.';
}
