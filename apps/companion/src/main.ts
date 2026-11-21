/** Entry point of the Chrome document companion. It reports this document's
 * session and Chrome local availability, then connects the return channel
 * (PR-C2) when this document has been provisioned.
 *
 * The extension or Windows host will supply provisioning and the associated
 * Firebase app. Without this connection the page only displays its session
 * report. Its CSP sets connect-src 'none'. */
import * as firebaseAi from 'firebase/ai';
import { SDK_VERSION } from 'firebase/app';
import { createCompanionSession, createLocalCapabilityVerifier, createOriginHmacAuthenticator, createServerCapabilityVerifier, describeSession, openCompanionStore } from './sdk-session.ts';
import { createReturnChannel } from './return-channel.ts';
import type { BoundEffect, ServerCapability, ServerDispatchDecision } from './sdk-session.ts';
import type { ChannelTarget } from './return-channel.ts';

interface Provisioning {
  ownerId: string;
  /** Requester origin → requester context. */
  requesters: Readonly<Record<string, string>>;
  /** Creates the Firebase AI instance for one bound request. */
  createAi: (request: Record<string, unknown>) => unknown;
  authority:
    | { kind: 'local'; capabilityKeys: Readonly<Record<string, CryptoKey>> }
    | {
      kind: 'server';
      verifier: Parameters<typeof createServerCapabilityVerifier>[0];
      authorizeDispatch: (input: { capability: ServerCapability; effect: BoundEffect }) => Promise<ServerDispatchDecision>;
    };
}
/** No requester, key or Firebase app is distributed to this page yet. */
function provisioning(): Provisioning | null { return null; }

const output = document.getElementById('session');
try {
  const report = await describeSession({ sdkVersion: SDK_VERSION, firebaseAi });
  if (output) output.textContent = JSON.stringify(report, null, 1);
  const provided = provisioning();
  if (report.executable && provided) {
    const authority = provided.authority;
    if (authority.kind === 'server' && authority.verifier.subject.ownerId !== provided.ownerId) {
      throw new TypeError('INVALID_PROVISIONING_OWNER');
    }
    const verifier = authority.kind === 'server'
      ? createServerCapabilityVerifier(authority.verifier)
      : createLocalCapabilityVerifier({ ownerId: provided.ownerId, allowedOrigins: Object.keys(provided.requesters),
        authenticate: createOriginHmacAuthenticator(authority.capabilityKeys) });
    const store = await openCompanionStore({ ownerId: provided.ownerId });
    const session = await createCompanionSession({
      ownerId: provided.ownerId, firebaseAi, createAi: provided.createAi, sdkVersion: SDK_VERSION, store,
      verifier, authorizeServerDispatch: authority.kind === 'server' ? authority.authorizeDispatch : undefined,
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
