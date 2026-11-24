import {
  createCompanionSession, createLocalCapabilityVerifier,
  createOriginHmacAuthenticator, createServerCapabilityVerifier,
  describeSession, openCompanionStore,
} from './sdk-session.ts';
import { createReturnChannel } from './return-channel.ts';
import type { ChannelTarget } from './return-channel.ts';
import { createSameOriginDispatchAuthorizer } from './authority-client.ts';
import type { DispatchCredentialsProvider } from './authority-client.ts';

type SessionOptions = Parameters<typeof createCompanionSession>[0];

export interface DocumentProvisioning {
  ownerId: SessionOptions['ownerId'];
  requesters: Readonly<Record<string, string>>;
  createAi: SessionOptions['createAi'];
  authority:
    | { kind: 'local'; capabilityKeys: Readonly<Record<string, CryptoKey>> }
    | {
      kind: 'server';
      verifier: Parameters<typeof createServerCapabilityVerifier>[0];
      getCredentials: DispatchCredentialsProvider;
    };
}

/** The host entry point supplies provisioning through trusted code. The
 * opener can submit bound effects only after the return channel is installed. */
export async function connectCompanionDocument({
  host, firebaseAi, sdkVersion, provision, clock = Date.now,
}: {
  host: Window;
  firebaseAi: SessionOptions['firebaseAi'];
  sdkVersion: string;
  provision: () => DocumentProvisioning | null | Promise<DocumentProvisioning | null>;
  clock?: SessionOptions['clock'];
}) {
  const environment = host as unknown as SessionOptions['environment'];
  const opener = host.opener;
  let store: Awaited<ReturnType<typeof openCompanionStore>> | undefined;
  let session: Awaited<ReturnType<typeof createCompanionSession>> | undefined;
  let channel: ReturnType<typeof createReturnChannel> | undefined;
  let closed = false;
  const close = () => {
    closed = true;
    host.removeEventListener('pagehide', close);
    channel?.close();
    store?.close();
    session?.dispose();
  };

  host.addEventListener('pagehide', close, { once: true });
  try {
    const report = await describeSession({ sdkVersion, firebaseAi, environment });
    if (closed || !report.executable || !opener || opener === host) return { report, connected: false };
    const provided = await provision();
    if (closed || !provided || host.opener !== opener) return { report, connected: false };

    const { ownerId, requesters, createAi, authority } = provided;
    if (authority.kind === 'server') {
      const { subject } = authority.verifier;
      if (subject.ownerId !== ownerId || subject.companionOrigin !== report.origin
        || !Object.hasOwn(requesters, subject.origin) || requesters[subject.origin] !== subject.context
        || typeof authority.getCredentials !== 'function') {
        throw new TypeError('INVALID_DOCUMENT_PROVISIONING');
      }
    }
    const verifier = authority.kind === 'server'
      ? createServerCapabilityVerifier(authority.verifier)
      : createLocalCapabilityVerifier({ ownerId, allowedOrigins: Object.keys(requesters),
        authenticate: createOriginHmacAuthenticator(authority.capabilityKeys) });
    const authorizeServerDispatch = authority.kind === 'server'
      ? createSameOriginDispatchAuthorizer({
        origin: report.origin, getCredentials: authority.getCredentials, fetcher: host.fetch.bind(host),
      })
      : undefined;
    store = await openCompanionStore({ ownerId });
    if (closed) return { report, connected: false };
    session = await createCompanionSession({
      ownerId, firebaseAi, createAi, sdkVersion, store, verifier, environment, clock,
      authorizeServerDispatch,
    });
    if (closed || !session.report.executable || host.opener !== opener) return { report, connected: false };
    channel = createReturnChannel({
      session, store, requesters, target: host as unknown as ChannelTarget, self: host, clock,
      expectedSource: () => host.opener === opener ? opener : null,
    });
    return { report, connected: true };
  } finally {
    if (!channel) close();
  }
}
