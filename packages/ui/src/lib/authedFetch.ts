/**
 * Drop-in fetch wrapper that:
 *   - injects the current access token as Authorization: Bearer
 *   - on 401, transparently refreshes via the OAuth refresh-token flow
 *     and retries the request ONCE
 *   - on refresh failure (or a 401 on the retry), clears auth state LOCALLY
 *     (without a server-side /oauth/revoke) and navigates the user to /login.
 *     We deliberately skip the revoke here: reaching this path means the
 *     access token is expired and the refresh already failed — which may be a
 *     transient network error, not an invalid refresh token. Revoking on a
 *     transient failure would permanently kill a session that was actually
 *     fine. Only an explicit user-initiated logout revokes server-side.
 *
 * Concurrent refresh coalescing happens inside useAuthStore.refresh(),
 * so a burst of parallel 401s only triggers one network call to
 * /oauth/token.
 *
 * Legacy session-JWT users (pre-migration) have no refresh token; for
 * them a 401 is a genuine logout and we proceed straight to the redirect.
 *
 * A refresh that fails because the server was UNREACHABLE (network, 429, 5xx)
 * is not a logout either: the credentials are kept and the call rejects with
 * `AuthRefreshUnavailableError` — the same failure class as `fetch` itself
 * throwing on a network error, which every caller already has to handle
 * (checkAuth turns it into `connectionError`, whose retry loop recovers the
 * session once the server answers again).
 *
 * A 403 `IP_NOT_ALLOWED` (an IP allowlist refused this device's address) is
 * not a logout either, and never triggers one: it is reported to
 * `useNetworkBlockStore` — the app-root blocked screen — and handed back to
 * the caller unchanged. A refresh refused the same way is answered with that
 * same 403, so every caller sees one shape for "this address is refused".
 */
import { canRenewSession, useAuthStore } from '../stores/authStore';
import { IS_COMMUNITY } from '../edition/edition';
import { useNetworkBlockStore } from '../stores/networkBlockStore';
import { ipNotAllowedResponse, readIpNotAllowed } from './networkBlock';

/** The access token expired and could not be renewed because the auth server was unreachable. */
export class AuthRefreshUnavailableError extends Error {
  constructor() {
    super('[auth] access token expired and the refresh could not reach the server');
    this.name = 'AuthRefreshUnavailableError';
  }
}

interface AuthedFetchOptions extends RequestInit {
  /** If true, do not redirect to /login on 401 — caller will handle. */
  noRedirectOn401?: boolean;
}

function applyAuthHeader(token: string | null, headers: HeadersInit | undefined): Headers {
  const h = new Headers(headers ?? {});
  if (token) h.set('Authorization', `Bearer ${token}`);
  return h;
}

/** The code of {@link notInEditionResponse}. */
export const NOT_IN_EDITION = 'not_in_edition' as const;

/**
 * What a call to RunHQ's cloud API answers in the Community edition, without
 * leaving the page: there is no cloud API, so nothing is sent anywhere. 501 —
 * this edition does not implement it — never a 401 that would read as a
 * sign-out, nor a network error that would read as "can't connect".
 */
export function notInEditionResponse(): Response {
  return new Response(
    JSON.stringify({ success: false, error: 'Not available in RunHQ Community', code: NOT_IN_EDITION }),
    { status: 501, headers: { 'Content-Type': 'application/json' } },
  );
}

export async function authedFetch(
  input: RequestInfo | URL,
  init: AuthedFetchOptions = {},
): Promise<Response> {
  // Every authedFetch is a call to the cloud API (the workspace is reached
  // through its connection's own headers), which Community does not have.
  if (IS_COMMUNITY) return notInEditionResponse();
  const { noRedirectOn401, ...fetchInit } = init;
  const state = useAuthStore.getState();
  const firstAttempt = await fetch(input, {
    ...fetchInit,
    headers: applyAuthHeader(state.token, fetchInit.headers),
  });

  if (firstAttempt.status !== 401) return noteIpRefusal(firstAttempt);

  // 401 — try to refresh (only meaningful for a renewable session: OAuth users
  // with a refresh token, or a session a session authority renews).
  if (!canRenewSession()) {
    await fail(noRedirectOn401);
    return firstAttempt;
  }

  const outcome = await useAuthStore.getState().refresh();
  if (outcome === 'blocked') {
    // The refresh was refused for the ADDRESS, not the grant (refresh() kept
    // the credentials and reported the block). Answer as the API would have.
    const block = useNetworkBlockStore.getState().block;
    if (block) return ipNotAllowedResponse(block);
    throw new AuthRefreshUnavailableError();
  }
  if (outcome === 'transient') {
    // Not a verdict on the session — keep the credentials, surface it as the
    // network-class failure it is. Never clear state or redirect here.
    throw new AuthRefreshUnavailableError();
  }
  if (outcome !== 'ok') {
    await fail(noRedirectOn401);
    return firstAttempt;
  }

  // Retry with the new access token. We deliberately do NOT chain a
  // second refresh — one shot, then logout.
  const retried = await fetch(input, {
    ...fetchInit,
    headers: applyAuthHeader(useAuthStore.getState().token, fetchInit.headers),
  });
  if (retried.status === 401) await fail(noRedirectOn401);
  return noteIpRefusal(retried);
}

/** Report an IP-allowlist refusal to the blocked screen; the response is returned untouched. */
async function noteIpRefusal(res: Response): Promise<Response> {
  if (res.status !== 403) return res;
  const network = await readIpNotAllowed(res);
  if (network) useNetworkBlockStore.getState().report(network);
  return res;
}

async function fail(noRedirect: boolean | undefined): Promise<void> {
  const state = useAuthStore.getState();
  if (state.sessionSuperseded) {
    // Another tab replaced the stored session (logged out, or logged in as a
    // different user). Those credentials are NOT ours to revoke or delete —
    // drop only this tab's in-memory state and let it re-bootstrap under
    // whatever session now owns storage.
    state.abandonSupersededSession();
  } else {
    // skipRevoke: this is an automatic reaction to an already-failed session, not
    // a user pressing "sign out" — don't revoke a refresh token that may still be
    // valid behind a transient network error.
    await state.logout({ skipRevoke: true });
  }
  if (!noRedirect && typeof window !== 'undefined') {
    // Use full reload so any in-flight subscriptions/WS reset cleanly.
    window.location.assign('/login');
  }
}
