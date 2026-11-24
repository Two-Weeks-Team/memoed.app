import { MAX_AUTHORITY_ROUND_TRIP_MS, sha256Hex } from './sdk-session.ts';
import type { createCompanionSession } from './sdk-session.ts';

type AuthorizeDispatch = NonNullable<Parameters<typeof createCompanionSession>[0]['authorizeServerDispatch']>;

export type DispatchCredentialsProvider = (input: {
  bodySha256: string; signal: AbortSignal;
}) => Promise<{ idToken: string; appCheckToken: string; deviceProof: string }>;

/** The TLS front end serves both the Companion document and /v0/authority.
 * Only the exact capability consumption body is signed and sent. */
export function createSameOriginDispatchAuthorizer({ origin, getCredentials, fetcher }: {
  origin: string | null;
  getCredentials: DispatchCredentialsProvider;
  fetcher: typeof fetch;
}): AuthorizeDispatch {
  const parsed = origin ? URL.parse(origin) : null;
  if (parsed?.protocol !== 'https:' || parsed.origin !== origin) {
    throw new TypeError('INVALID_COMPANION_AUTHORITY_ORIGIN');
  }
  const endpoint = parsed.origin + '/v0/authority';

  return async ({ capability }) => {
    try {
      const signal = AbortSignal.timeout(MAX_AUTHORITY_ROUND_TRIP_MS);
      const body = JSON.stringify({ operation: 'consume_capability', workspaceId: capability.workspaceId, capability });
      const bodySha256 = await sha256Hex(body);
      const { idToken, appCheckToken, deviceProof } = await getCredentials({ bodySha256, signal });
      if (!idToken || !appCheckToken || !deviceProof) return { dispatch: false };
      signal.throwIfAborted();
      const response = await fetcher(endpoint, {
        method: 'POST', mode: 'same-origin', redirect: 'error', credentials: 'omit',
        cache: 'no-store', referrerPolicy: 'no-referrer', body, signal,
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + idToken,
          'x-firebase-appcheck': appCheckToken,
          'x-memoed-requester-proof': deviceProof,
        },
      });
      if (!response.ok) return { dispatch: false };
      const { result } = await response.json();
      if (result?.dispatch === true && result.nonce === capability.nonce
        && Number.isSafeInteger(result.observedAtMs) && result.observedAtMs >= capability.issuedAtMs) {
        return { dispatch: true, observedAtMs: result.observedAtMs, nonce: capability.nonce };
      }
    } catch { /* A failed proof, response, or timeout permits no SDK dispatch. */ }
    return { dispatch: false };
  };
}
