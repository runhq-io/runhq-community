/**
 * OAuth 2.0 Authorization Code + PKCE helpers for the web SPA.
 *
 * Two flows:
 *
 *   - Inline / bearer-handoff (LoginPage, MfaVerifyPage): once we hold a
 *     freshly-minted session JWT from /api/auth/login, we do the full PKCE
 *     dance via fetch — no full-page redirect. mintAuthCodeWithBearer
 *     wraps the existing POST /oauth/authorize endpoint that mobile uses.
 *
 *   - Redirect (OAuthCallbackPage): if some other flow (future Google SSO,
 *     direct visit to /oauth/authorize with the session cookie set) 302s
 *     us to /oauth/callback?code=…, the callback page reads the code+state
 *     from the URL, pulls the verifier from sessionStorage, and exchanges.
 *
 * Both flows call exchangeCodeForTokens, which POSTs /oauth/token.
 *
 * Token storage is the caller's job (see useAuthStore.completeOAuthLogin).
 */
import { platform } from '../platform';
import { getOAuthClientId, getWebOAuthRedirectUri } from './oauthClient';
import { NetworkBlockedError, readIpNotAllowed, type IpNotAllowedBody } from './networkBlock';

const PENDING_PKCE_KEY = 'oauth_pkce_pending';

interface PendingPkce {
  verifier: string;
  state: string;
  redirectUri: string;
  redirectAfter: string; // path to navigate to after token exchange
}

function base64UrlEncode(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256(input: string): Promise<Uint8Array> {
  const enc = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest('SHA-256', enc);
  return new Uint8Array(hash);
}

export async function generatePkce(): Promise<{ verifier: string; challenge: string }> {
  // 32 random bytes -> 43-char base64url verifier (RFC 7636 §4.1: 43-128 chars).
  const rand = crypto.getRandomValues(new Uint8Array(32));
  const verifier = base64UrlEncode(rand);
  const challenge = base64UrlEncode(await sha256(verifier));
  return { verifier, challenge };
}

export function generateState(): string {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));
}

export interface TokenPair {
  accessToken: string;     // JWT
  refreshToken: string;    // opaque
  expiresIn: number;       // seconds
  scope: string;
}

/**
 * Exchange an authorization code for an access + refresh token pair.
 */
export async function exchangeCodeForTokens(params: {
  code: string;
  codeVerifier: string;
  redirectUri: string;
}): Promise<TokenPair> {
  const consoleUrl = platform().env.consoleUrl;
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code: params.code,
    redirect_uri: params.redirectUri,
    client_id: getOAuthClientId(),
    code_verifier: params.codeVerifier,
  });
  const res = await fetch(`${consoleUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  if (!res.ok) {
    const network = await readIpNotAllowed(res);
    if (network) throw new NetworkBlockedError(network);
    const body = await res.text();
    throw new Error(`[oauth] token exchange failed: ${res.status} ${body}`);
  }
  return parseTokenResponse(await res.json(), 'exchangeCodeForTokens');
}

/**
 * Why a refresh failed — the one distinction that decides whether the caller
 * may DELETE the user's refresh token:
 *
 *  - `invalid`:   the authorization server answered, per RFC 6749 §5.2, that
 *                 this grant is dead (`invalid_grant`: revoked, rotated away,
 *                 expired, reused; `invalid_client` / `unauthorized_client`).
 *                 The token will never work again; clearing it is correct.
 *  - `transient`: we could not get an answer about the grant — network
 *                 failure, timeout, 429, 5xx, or an unparseable response. The
 *                 token is, as far as anyone knows, still valid. Clearing it
 *                 here would turn a Wi-Fi blip on cold start into a forced
 *                 re-login with no way back once connectivity returns.
 *  - `network_blocked`: the server refused this device's IP ADDRESS (403
 *                 IP_NOT_ALLOWED — an IP allowlist), before looking at the
 *                 grant. The token is untouched and works again from an
 *                 allowed network; never clear it for this.
 */
export type OAuthRefreshFailureKind = 'invalid' | 'transient' | 'network_blocked';

export class OAuthRefreshError extends Error {
  constructor(
    message: string,
    readonly kind: OAuthRefreshFailureKind,
    readonly status?: number,
    readonly oauthError?: string,
    /** Set with kind `network_blocked`: the IP-allowlist refusal (403 IP_NOT_ALLOWED). */
    readonly network?: IpNotAllowedBody,
  ) {
    super(message);
    this.name = 'OAuthRefreshError';
  }
}

/** RFC 6749 §5.2 error codes that mean "this grant is dead" (not retryable). */
const TERMINAL_OAUTH_ERRORS = new Set(['invalid_grant', 'invalid_client', 'unauthorized_client', 'unsupported_grant_type', 'invalid_scope']);

/**
 * Exchange a refresh token for a fresh access+refresh pair.
 *
 * Throws `OAuthRefreshError`; its `kind` tells the caller whether the refresh
 * token is dead (`invalid`) or merely unreachable right now (`transient`).
 */
export async function refreshTokens(refreshToken: string): Promise<TokenPair> {
  const consoleUrl = platform().env.consoleUrl;
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: getOAuthClientId(),
  });
  let res: Response;
  try {
    res = await fetch(`${consoleUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
  } catch (err) {
    throw new OAuthRefreshError(`[oauth] refresh unreachable: ${String(err)}`, 'transient');
  }
  if (!res.ok) {
    const network = await readIpNotAllowed(res);
    if (network) {
      throw new OAuthRefreshError('[oauth] refresh refused: IP_NOT_ALLOWED', 'network_blocked', res.status, undefined, network);
    }
    const text = await res.text().catch(() => '');
    // Only a well-formed OAuth error response on a 400/401 is a verdict on the
    // grant. Anything else (429, 5xx, a proxy's HTML page, an empty body) says
    // nothing about the token — treat it as transient and keep the credential.
    let oauthError: string | undefined;
    if (res.status === 400 || res.status === 401) {
      try {
        const parsed = JSON.parse(text) as { error?: unknown };
        if (typeof parsed.error === 'string') oauthError = parsed.error;
      } catch { /* not an OAuth error body */ }
    }
    const kind: OAuthRefreshFailureKind = oauthError && TERMINAL_OAUTH_ERRORS.has(oauthError) ? 'invalid' : 'transient';
    throw new OAuthRefreshError(`[oauth] refresh failed: ${res.status} ${text}`, kind, res.status, oauthError);
  }
  try {
    return parseTokenResponse(await res.json(), 'refreshTokens');
  } catch (err) {
    // A 200 we cannot parse is a server/proxy problem, not a dead grant.
    throw new OAuthRefreshError(`[oauth] refresh response malformed: ${String(err)}`, 'transient', res.status);
  }
}

/**
 * Strict parser for the /oauth/token response. The BE always returns all
 * four fields for first-party clients; if any is missing it indicates a
 * misconfigured OAuth client row or a BE rolled back to a pre-migration
 * version. Failing loud here is safer than storing `undefined` as a
 * string in secureStorage.
 */
function parseTokenResponse(data: unknown, caller: string): TokenPair {
  if (!data || typeof data !== 'object') {
    throw new Error(`[oauth] ${caller}: malformed token response`);
  }
  const d = data as Record<string, unknown>;
  if (typeof d.access_token !== 'string' || !d.access_token) {
    throw new Error(`[oauth] ${caller}: response missing access_token`);
  }
  if (typeof d.refresh_token !== 'string' || !d.refresh_token) {
    throw new Error(`[oauth] ${caller}: response missing refresh_token`);
  }
  if (typeof d.expires_in !== 'number' || d.expires_in <= 0) {
    throw new Error(`[oauth] ${caller}: response missing or invalid expires_in`);
  }
  return {
    accessToken: d.access_token,
    refreshToken: d.refresh_token,
    expiresIn: d.expires_in,
    scope: typeof d.scope === 'string' ? d.scope : '',
  };
}

/**
 * BEARER-HANDOFF flow: caller already has a session JWT from
 * /api/auth/login. We mint a one-time auth code and immediately exchange
 * it for the access+refresh pair, all without leaving the page.
 *
 * Returns the new token pair. Caller passes it to completeOAuthLogin.
 */
export async function runPkceBearerHandoff(sessionJwt: string): Promise<TokenPair> {
  const consoleUrl = platform().env.consoleUrl;
  const redirectUri = getWebOAuthRedirectUri();
  const { verifier, challenge } = await generatePkce();
  const state = generateState();

  const authorizeRes = await fetch(`${consoleUrl}/oauth/authorize`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${sessionJwt}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      client_id: getOAuthClientId(),
      redirect_uri: redirectUri,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      scope: 'profile',
    }),
  });
  if (!authorizeRes.ok) {
    const network = await readIpNotAllowed(authorizeRes);
    if (network) throw new NetworkBlockedError(network);
    const body = await authorizeRes.text();
    throw new Error(`[oauth] /oauth/authorize failed: ${authorizeRes.status} ${body}`);
  }
  const { redirectUrl } = await authorizeRes.json();
  // Defense-in-depth: the bearer-handoff transaction is a same-process
  // synchronous fetch (no traditional CSRF surface), but we still echo
  // and re-check `state` so any future surface that returns a server-
  // controlled redirectUrl cannot smuggle a code minted for a different
  // session through this flow.
  const parsed = new URL(redirectUrl);
  if (parsed.origin !== window.location.origin) {
    throw new Error('[oauth] /oauth/authorize returned unexpected origin');
  }
  if (parsed.searchParams.get('state') !== state) {
    throw new Error('[oauth] /oauth/authorize returned mismatched state');
  }
  const code = parsed.searchParams.get('code');
  if (!code) {
    throw new Error('[oauth] /oauth/authorize did not return a code');
  }
  return exchangeCodeForTokens({ code, codeVerifier: verifier, redirectUri });
}

/**
 * REDIRECT-based flow setup: stash verifier + state in sessionStorage,
 * return the URL the caller should navigate to. The matching consumer is
 * consumePendingPkce + exchangeCodeForTokens in OAuthCallbackPage.
 */
export async function beginRedirectPkce(opts: { redirectAfter: string }): Promise<string> {
  const consoleUrl = platform().env.consoleUrl;
  const redirectUri = getWebOAuthRedirectUri();
  const { verifier, challenge } = await generatePkce();
  const state = generateState();
  const pending: PendingPkce = {
    verifier,
    state,
    redirectUri,
    redirectAfter: opts.redirectAfter,
  };
  sessionStorage.setItem(PENDING_PKCE_KEY, JSON.stringify(pending));
  const params = new URLSearchParams({
    client_id: getOAuthClientId(),
    redirect_uri: redirectUri,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    scope: 'profile',
  });
  return `${consoleUrl}/oauth/authorize?${params.toString()}`;
}

export function consumePendingPkce(): PendingPkce | null {
  const raw = sessionStorage.getItem(PENDING_PKCE_KEY);
  if (!raw) return null;
  sessionStorage.removeItem(PENDING_PKCE_KEY);
  try {
    return JSON.parse(raw) as PendingPkce;
  } catch {
    return null;
  }
}
