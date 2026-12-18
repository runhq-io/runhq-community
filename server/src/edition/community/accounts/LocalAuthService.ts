/**
 * `AUTH_MODE=local`: who a request or socket is, by its local session.
 *
 * The session token travels in the HttpOnly session cookie (browsers) or as a
 * bearer token (scripts holding one). A cookie-borne write must carry the
 * session's CSRF token (sessionCookies.ts); a bearer token needs none — no
 * page can make a browser attach one.
 *
 * A local session never leaves this server: it is not a credential for any
 * other service, and nothing forwards it.
 */
import type { IpNotAllowedBody } from '@runhq/server-protocol';
import type { AuthMode } from '../../../config.js';
import type { AuthNetworkContext, AuthResult, AuthService, CredentialRequest, RequestCredential } from '../../../auth/index.js';
import { credentialNetworkRefusal, type AccessPolicy, type NetworkCredential } from '../../../auth/accessPolicy.js';
import type { LocalAccounts } from './LocalAccounts.js';
import { CSRF_HEADER, CsrfTokens, isTokenShaped, parseCookies, type CookieNames } from './sessionCookies.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface LocalAuthServiceOptions {
  accounts: LocalAccounts;
  cookies: CookieNames;
  csrf: CsrfTokens;
  serverId: () => string;
  networkPolicy?: AccessPolicy | null;
  /** Called for every admitted person (redeems roles granted to their email while invited). */
  onAuthenticated?: (identity: { serverId: string; userId: string; userEmail: string }) => void;
  now?: () => number;
}

export class LocalAuthService implements AuthService {
  readonly mode: AuthMode = 'local';
  private readonly accounts: LocalAccounts;
  private readonly cookies: CookieNames;
  private readonly csrf: CsrfTokens;
  private readonly now: () => number;

  constructor(private readonly options: LocalAuthServiceOptions) {
    this.accounts = options.accounts;
    this.cookies = options.cookies;
    this.csrf = options.csrf;
    this.now = options.now ?? Date.now;
    // A session that ends signs its sockets (and anything else derived from it) out at once.
    options.networkPolicy?.addSessionSource({
      ended: (sessionId) => this.accounts.sessionEnded(sessionId),
      onEnded: (listener) => {
        this.accounts.on('sessions-ended', () => listener());
      },
    });
  }

  /** The session token in `req`'s session cookie, if it has one of the right shape. */
  sessionCookie(req: CredentialRequest): string | undefined {
    const value = parseCookies(req.header('cookie')).get(this.cookies.session);
    return isTokenShaped(value) ? value : undefined;
  }

  /** The visit cookie: what a CSRF token binds to before anyone signs in. */
  visitCookie(req: CredentialRequest): string | undefined {
    const value = parseCookies(req.header('cookie')).get(this.cookies.visit);
    return isTokenShaped(value) ? value : undefined;
  }

  /**
   * Whether `req` carries the CSRF token for what it is bound to: the live
   * session its cookie opens, else its visit. Safe methods need none.
   */
  csrfOk(req: CredentialRequest): boolean {
    if (SAFE_METHODS.has(req.method.toUpperCase())) return true;
    const presented = req.header(CSRF_HEADER);
    const token = this.sessionCookie(req);
    const session = token ? this.accounts.anySession(token) : null;
    if (session) return this.csrf.matches(presented, { sessionId: session.id });
    const visit = this.visitCookie(req);
    return !!visit && this.csrf.matches(presented, { visitId: visit });
  }

  requestCredential(req: CredentialRequest): RequestCredential {
    const token = this.sessionCookie(req);
    if (!token) return { kind: 'none' };
    if (!this.csrfOk(req)) {
      return { kind: 'refused', code: 'csrf', error: 'This request is missing its CSRF token. Reload the page and try again.' };
    }
    return { kind: 'token', token };
  }

  async authenticate(token: string | undefined, network: AuthNetworkContext): Promise<AuthResult> {
    if (!token) return { success: false, error: 'Sign in required', reason: 'missing' };
    const signedIn = isTokenShaped(token) ? this.accounts.signedIn(token) : null;
    if (!signedIn) return { success: false, error: 'Your session has ended. Sign in again.', reason: 'invalid' };
    const { account, session } = signedIn;
    const credential: NetworkCredential = { userId: account.id, issuedAtMs: session.createdAt, sessionId: session.id };
    const refusal = this.networkRefusal(credential, network);
    if (refusal) return { success: false, error: refusal.error, reason: 'network', network: refusal };
    const serverId = this.options.serverId();
    this.options.onAuthenticated?.({ serverId, userId: account.id, userEmail: account.email });
    return {
      success: true,
      userId: account.id,
      userName: account.name,
      userEmail: account.email,
      serverId,
      isOwner: account.isOwner,
      credential,
    };
  }

  networkRefusal(credential: NetworkCredential, network: AuthNetworkContext): IpNotAllowedBody | null {
    return credentialNetworkRefusal(this.options.networkPolicy ?? null, credential, network, this.now());
  }

  knownServerId(): string | null {
    return this.options.serverId();
  }
}
