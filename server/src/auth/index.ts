import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Config, AuthMode } from '../config.js';
import { importSPKI, jwtVerify, decodeProtectedHeader, type JWTPayload } from 'jose';
import type { IpNotAllowedBody, WorkspaceNetworkClaim } from '@runhq/server-protocol';
import type { AuthNetworkContext } from './clientIp.js';
import { SIGNED_OUT_ERROR, credentialNetworkRefusal, type AccessPolicy, type NetworkCredential } from './accessPolicy.js';

export type { AuthNetworkContext } from './clientIp.js';

// Derived from importSPKI's return type so this compiles against both jose@5
// (workspace) and jose@6 (BE), which use different names for the key handle.
type ImportedKey = Awaited<ReturnType<typeof importSPKI>>;

/**
 * `network`: the credential is genuine but may not be used from this address.
 * Callers answer it with the `network` body — HTTP 403,
 * or `auth:result` + close 4403 on a socket — never with 401, which clients
 * answer by refreshing and signing out.
 */
export type AuthFailureReason = 'missing' | 'invalid' | 'scope' | 'server-mismatch' | 'network';

/**
 * The ONE scope a workspace session JWT ever carries.
 *
 * The RunHQ cloud API's session minter hardcodes it at mint time and
 * `CloudAuth.authenticate` below rejects everything else, so it is a constant
 * on both sides of the wire. Exported because the preview proxy recognises
 * RunHQ's own credentials by shape and must not drift from what this workspace
 * actually accepts — see `lineCarriesWorkspaceSessionJwt` in
 * `src/http/preview-proxy.ts`.
 */
export const SERVER_SESSION_SCOPE = 'server:connect';

export interface AuthResult {
  success: boolean;
  userId?: string;
  userName?: string;
  userEmail?: string;
  serverId?: string;
  isOwner?: boolean;
  error?: string;
  /** Machine-readable failure reason for callers that need to map to HTTP status codes. */
  reason?: AuthFailureReason;
  /** The refusal, when `reason === 'network'`. */
  network?: IpNotAllowedBody;
  /**
   * On success, what the network policy needs to re-judge this credential
   * later — a long-lived socket keeps it (see `NetworkSessionRegistry`).
   */
  credential?: NetworkCredential;
}

/** A request as an auth mode reads a credential from it: its method and its headers. */
export interface CredentialRequest {
  readonly method: string;
  /** A header's value; undefined when absent. */
  header(name: string): string | undefined;
}

/** A Node request as a {@link CredentialRequest}. A header sent more than once reads as absent (never guess which). */
export function credentialRequestOf(req: IncomingMessage): CredentialRequest {
  return {
    method: req.method ?? 'GET',
    header: (name) => {
      const value = req.headers[name.toLowerCase()];
      return typeof value === 'string' ? value : undefined;
    },
  };
}

/**
 * The credential a request carries besides a bearer token, as its auth mode
 * reads it: none, a session token, or a refusal (a cookie-borne write without
 * its CSRF token).
 */
export type RequestCredential =
  | { kind: 'none' }
  | { kind: 'token'; token: string }
  | { kind: 'refused'; code: string; error: string };

export interface AuthService {
  mode: AuthMode;
  /**
   * Auth modes whose browser session is a cookie (Community's local accounts):
   * the session token `req` carries when it has no bearer token, after the
   * mode's CSRF rule for writes. Absent: bearer tokens only.
   */
  requestCredential?(req: CredentialRequest): RequestCredential;
  /**
   * Authenticate a credential presented from `network` — the context the
   * request's ingress resolved (`networkContextOf(req)`). Required, so no
   * call site can authenticate without the network policy seeing it.
   */
  authenticate(token: string | undefined, network: AuthNetworkContext): Promise<AuthResult>;
  /** Verify a BE-minted server session JWT and enforce scope + serverId binding.
   *  Used by internal handlers like /permissions/check and /admin-list. */
  verifyServerSessionJwt?(token: string, network: AuthNetworkContext): Promise<AuthResult>;
  /**
   * Whether `token` is a genuine BE-internal session token for this workspace
   * (`beInternal: true` — minted by the BE for its own BE→workspace calls).
   * The ingress gate exempts those: they arrive from the BE's egress, not a
   * person's network. Absent on auth modes without BE-minted tokens.
   */
  isBeInternalToken?(token: string): Promise<boolean>;
  /**
   * Judge a credential DERIVED from an authenticated session — a preview
   * session token, a long-lived socket's token at re-check time — against the
   * network policy: why it may not be used from `network`, or null when it
   * may. The same rule `authenticate` applies to a session token.
   */
  networkRefusal(credential: NetworkCredential, network: AuthNetworkContext): IpNotAllowedBody | null;
  /** Update the server ID (only used by CloudAuth after registration) */
  updateServerId?(newServerId: string): void;
  /**
   * The serverId this workspace currently knows itself by, or null while it
   * does not yet know it — CloudAuth before cloud registration has answered
   * (the same window `authenticate()` waits on). The preview proxy uses it to
   * tell a session JWT minted for THIS workspace from one minted for another
   * — see `OwnedJwtScope` in `http/preview-proxy.ts`. Absent on auth modes
   * that have no workspace identity to compare against (`TokenAuth`).
   */
  knownServerId?(): string | null;
}

/**
 * No authentication - all requests are allowed
 */
class NoAuth implements AuthService {
  mode: AuthMode = 'none';

  constructor(private serverId: string) {}

  async authenticate(_token: string | undefined, _network: AuthNetworkContext): Promise<AuthResult> {
    return { success: true, userId: 'local', userName: 'You', isOwner: true, serverId: this.serverId };
  }

  knownServerId(): string | null {
    return this.serverId;
  }

  networkRefusal(credential: NetworkCredential, network: AuthNetworkContext): IpNotAllowedBody | null {
    return credentialNetworkRefusal(null, credential, network, Date.now());
  }
}

/**
 * Static token authentication
 */
class TokenAuth implements AuthService {
  mode: AuthMode = 'token';

  constructor(private staticToken: string) {}

  async authenticate(token: string | undefined, _network: AuthNetworkContext): Promise<AuthResult> {
    if (!token) {
      return { success: false, error: 'Token required', reason: 'missing' };
    }

    // Constant time: digests are equal length whatever was sent, so neither content nor length leaks.
    const digest = (v: string) => createHash('sha256').update(v).digest();
    if (timingSafeEqual(digest(token), digest(this.staticToken))) {
      return { success: true, userId: 'token-user' };
    }

    return { success: false, error: 'Invalid token', reason: 'invalid' };
  }

  networkRefusal(credential: NetworkCredential, network: AuthNetworkContext): IpNotAllowedBody | null {
    return credentialNetworkRefusal(null, credential, network, Date.now());
  }
}

/**
 * Cloud authentication — validates BE-minted server session JWTs (EdDSA).
 *
 * Workspaces hold only the Ed25519 public key; a user with root shell on the
 * machine can read it but cannot use it to sign tokens. That is the whole
 * point of the asymmetric split: verification ability is not signing ability.
 *
 * The public key is required in cloud mode (enforced in `config.ts`). There
 * is no cloud-API-verification fallback — a previous version silently fell
 * back to per-request HTTP calls when the key was missing, which (a) was a
 * massive latency hit that masked a configuration bug and (b) behaved
 * inconsistently between public endpoints (fell back) and internal ones
 * (failed). Fail-fast in config is simpler and safer.
 *
 * Network policy: a genuine token is still refused (`reason: 'network'`) when
 * presented from an address it may not be used from — its own `net` claim
 * (the allowlist snapshot the BE minted it with) AND the workspace's live
 * policy must both admit the address. BE-internal tokens and in-machine
 * callers are exempt.
 */
class CloudAuth implements AuthService {
  mode: AuthMode = 'cloud';
  private readonly publicKey: Promise<ImportedKey>;

  // Readiness gate: when the server will register with the cloud, authenticate()
  // waits for registration to complete before checking serverId. This prevents
  // 401 "Token not valid for this server" errors during the brief window between
  // the server starting to listen and cloud registration updating the serverId.
  private _registrationReady: Promise<void>;
  private _resolveRegistration: (() => void) | null = null;

  constructor(
    private serverId: string,
    serverSessionPublicKeyPem: string,
    willRegisterWithCloud: boolean = false,
    /** See `Config.sessionNotBefore`: refuse sessions issued before this (unix seconds). */
    private readonly sessionNotBefore: number | null = null,
    /** The live policy (null: none — tokens' own `net` claims still apply). */
    private readonly networkPolicy: AccessPolicy | null = null,
    private readonly now: () => number = Date.now,
    /** See `AuthServiceOptions.onAuthenticated`. */
    private readonly onAuthenticated: ((identity: AuthenticatedIdentity) => void) | null = null,
  ) {
    const pem = serverSessionPublicKeyPem.includes('\\n')
      ? serverSessionPublicKeyPem.replace(/\\n/g, '\n')
      : serverSessionPublicKeyPem;
    this.publicKey = importSPKI(pem, 'EdDSA');
    console.log('[Auth] EdDSA verification enabled (SERVER_SESSION_PUBLIC_KEY_PEM)');

    if (willRegisterWithCloud) {
      this._registrationReady = new Promise<void>((resolve) => {
        this._resolveRegistration = resolve;
      });
      // Safety timeout: don't block auth forever if registration fails.
      // After timeout, auth proceeds with whatever serverId is currently set.
      const timeout = setTimeout(() => {
        if (this._resolveRegistration) {
          console.warn('[Auth] Cloud registration readiness timeout (15s) — proceeding with current serverId');
          this._resolveRegistration();
          this._resolveRegistration = null;
        }
      }, 15000);
      // Don't hold the process open if it's shutting down
      if (timeout.unref) timeout.unref();
    } else {
      this._registrationReady = Promise.resolve();
    }
  }

  /** Update the server ID (called after cloud registration) */
  updateServerId(newServerId: string): void {
    console.log(`[Auth] Updating serverId from ${this.serverId} to ${newServerId}`);
    this.serverId = newServerId;
    if (this._resolveRegistration) {
      this._resolveRegistration();
      this._resolveRegistration = null;
    }
  }

  knownServerId(): string | null {
    // Gated exactly as `authenticate()` is: until cloud registration has
    // answered (or its safety timeout has fired) the configured serverId is a
    // placeholder, and nothing should be compared against it.
    return this._resolveRegistration === null ? this.serverId : null;
  }

  async authenticate(token: string | undefined, network: AuthNetworkContext): Promise<AuthResult> {
    if (!token) {
      return { success: false, error: 'Token required', reason: 'missing' };
    }

    // Wait for cloud registration to complete before verifying tokens.
    // This resolves immediately if no cloud registration is expected,
    // or after updateServerId() is called, or after a 15s safety timeout.
    await this._registrationReady;
    // …and for this boot's first word from the BE on network policy (bounded;
    // see WorkspaceNetworkPolicy.expectSync).
    await this.networkPolicy?.whenSynced();

    return this.applyNetworkPolicy(await this.verifyLocally(token), network);
  }

  async verifyServerSessionJwt(token: string, network: AuthNetworkContext): Promise<AuthResult> {
    if (!token) return { success: false, error: 'Token required', reason: 'missing' };
    return this.applyNetworkPolicy(await this.verifyLocally(token), network);
  }

  async isBeInternalToken(token: string): Promise<boolean> {
    if (!token) return false;
    await this._registrationReady;
    const result = await this.verifyLocally(token);
    return result.success && result.credential?.beInternal === true;
  }

  networkRefusal(credential: NetworkCredential, network: AuthNetworkContext): IpNotAllowedBody | null {
    return credentialNetworkRefusal(this.networkPolicy, credential, network, this.now());
  }

  /**
   * A verified credential, refused when its holder signed out of all devices
   * since it was issued, or when the network policy does not admit `network`.
   * Signed out is a plain auth failure (401): the client re-mints through the
   * BE, which refuses the dead cloud session and sends the user to sign in.
   */
  private applyNetworkPolicy(result: AuthResult, network: AuthNetworkContext): AuthResult {
    if (!result.success || !result.credential) return result;
    if (this.networkPolicy?.signedOut(result.credential)) {
      return { success: false, error: SIGNED_OUT_ERROR, reason: 'invalid' };
    }
    const refusal = this.networkRefusal(result.credential, network);
    if (!refusal) {
      this.announceAdmitted(result);
      return result;
    }
    return { success: false, error: refusal.error, reason: 'network', network: refusal };
  }

  /**
   * Tell `onAuthenticated` who just got in. A listener failure must not turn
   * a valid session into a refusal; it is logged, and since the listener's
   * work is keyed to the person (not this request) it simply runs again on
   * their next request.
   */
  private announceAdmitted(result: AuthResult): void {
    if (!this.onAuthenticated || !result.userId || !result.userEmail || !result.serverId) return;
    if (result.credential?.beInternal) return;
    try {
      this.onAuthenticated({ serverId: result.serverId, userId: result.userId, userEmail: result.userEmail });
    } catch (err) {
      console.error('[Auth] onAuthenticated listener failed:', err);
    }
  }

  private async verifyLocally(token: string): Promise<AuthResult> {
    let alg: string | undefined;
    try {
      alg = decodeProtectedHeader(token).alg;
    } catch {
      return { success: false, error: 'Malformed token', reason: 'invalid' };
    }

    if (alg !== 'EdDSA') {
      return { success: false, error: `Unsupported JWT algorithm: ${alg}`, reason: 'invalid' };
    }

    try {
      const key = await this.publicKey;
      const { payload } = await jwtVerify(token, key, { algorithms: ['EdDSA'] });

      const tokenPayload = payload as JWTPayload & {
        iatMs?: unknown;
        userId?: string;
        serverId?: string;
        scope?: string;
        userName?: string;
        userEmail?: string;
        serverRole?: string;
        net?: unknown;
        beInternal?: unknown;
      };

      if (!tokenPayload.userId || !tokenPayload.serverId) {
        return { success: false, error: 'Invalid token format', reason: 'invalid' };
      }

      if (tokenPayload.serverId !== this.serverId) {
        console.error(`[Auth] Token server mismatch: expected "${this.serverId}", got "${tokenPayload.serverId}"`);
        return { success: false, error: 'Token not valid for this server', reason: 'server-mismatch' };
      }

      if (tokenPayload.scope !== SERVER_SESSION_SCOPE) {
        return { success: false, error: 'Invalid token scope', reason: 'scope' };
      }

      // A session minted before the server changed hands is dead here no
      // matter how long it has left: the previous owner's client reconnects
      // with the token it holds, and only the BE (which re-checks membership
      // when minting) may decide whether they get a new one. A missing `iat`
      // is treated as "before" — the BE always sets it.
      //
      // `<=`, not `<`: `iat` is whole seconds, so a token stamped in the SAME
      // second as the cutoff cannot be told apart from one the previous owner
      // minted a few hundred milliseconds before the handover. The boundary
      // falls on the safe side; the new owner's client re-mints a second later
      // (it already re-mints on a refusal), which costs one round trip.
      if (this.sessionNotBefore !== null && (payload.iat ?? 0) <= this.sessionNotBefore) {
        return { success: false, error: 'Session predates the current server ownership — sign in again', reason: 'invalid' };
      }

      // The BE signed the claim, but a malformed one must narrow access, never
      // widen it: a `net` that is present but not a well-formed claim refuses
      // every address (`networkClaimAllows` answers false for it).
      const net = tokenPayload.net === undefined ? undefined : asNetworkClaim(tokenPayload.net);

      return {
        success: true,
        userId: tokenPayload.userId,
        userName: tokenPayload.userName,
        userEmail: tokenPayload.userEmail,
        serverId: this.serverId,
        isOwner: tokenPayload.serverRole === 'owner',
        credential: {
          userId: tokenPayload.userId,
          ...(net && { net }),
          ...(tokenPayload.beInternal === true && { beInternal: true }),
          issuedAtMs: issuedAtMsOf(tokenPayload),
        },
      };
    } catch (error) {
      if (error instanceof Error) {
        console.log('[Auth] Local JWT verification failed:', error.message);
      }
      return { success: false, error: 'Invalid or expired token', reason: 'invalid' };
    }
  }
}

/**
 * When a session token was issued, in epoch ms: its `iatMs` claim, else (tokens
 * minted before the BE stamped one) `iat` seconds — which can only read EARLIER
 * than the truth, so a sign-out cutoff errs toward refusing, never admitting.
 * A token with neither is from the epoch: older than any cutoff.
 */
function issuedAtMsOf(payload: JWTPayload & { iatMs?: unknown }): number {
  if (typeof payload.iatMs === 'number' && Number.isFinite(payload.iatMs)) return payload.iatMs;
  return (payload.iat ?? 0) * 1000;
}

/** A token's `net` claim as the protocol type; a malformed one becomes a claim that admits nothing. */
function asNetworkClaim(value: unknown): WorkspaceNetworkClaim {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const claim = value as Partial<WorkspaceNetworkClaim>;
    if (claim.v === 1 && Array.isArray(claim.allow) && claim.allow.every((e) => typeof e === 'string')) {
      const bypass = claim.bypass;
      const bypassOk = bypass === undefined
        || (!!bypass && typeof bypass === 'object' && typeof bypass.ip === 'string' && typeof bypass.exp === 'number');
      if (bypassOk) return claim as WorkspaceNetworkClaim;
    }
  }
  return { v: 1, allow: [] };
}

/** A person admitted by a session whose email the BE attested. */
export interface AuthenticatedIdentity {
  serverId: string;
  userId: string;
  userEmail: string;
}

export interface AuthServiceOptions {
  /** The workspace's live network policy, enforced by `CloudAuth`. */
  networkPolicy?: AccessPolicy | null;
  /**
   * Called synchronously for every admitted person session that carries an
   * email, before `authenticate()` resolves — so whatever it records (roles
   * granted to an invited email) already holds for the request being
   * authenticated. Not called for BE-internal tokens: those are the BE acting,
   * not the person signing in.
   */
  onAuthenticated?: (identity: AuthenticatedIdentity) => void;
}

/**
 * Create authentication service based on config
 */
export function createAuthService(config: Config, options: AuthServiceOptions = {}): AuthService {
  switch (config.authMode) {
    case 'none':
      return new NoAuth(config.serverId);

    case 'token':
      if (!config.staticToken) {
        throw new Error('STATIC_TOKEN required for token auth mode');
      }
      return new TokenAuth(config.staticToken);

    case 'cloud':
      if (!config.cloudApiUrl) {
        throw new Error('CLOUD_API_URL required for cloud auth mode');
      }
      if (!config.serverSessionPublicKey) {
        // config.ts should have thrown already; belt-and-suspenders against a
        // caller that constructs a Config object directly in tests.
        throw new Error('SERVER_SESSION_PUBLIC_KEY_PEM required for cloud auth mode');
      }
      return new CloudAuth(
        config.serverId,
        config.serverSessionPublicKey,
        !!(config.serverToken && config.cloudApiUrl), // will register with cloud
        config.sessionNotBefore ?? null,
        options.networkPolicy ?? null,
        Date.now,
        options.onAuthenticated ?? null,
      );

    case 'local':
      // Local accounts are RunHQ Community's own (edition/community/accounts/), composed by its entry point.
      throw new Error('AUTH_MODE=local is RunHQ Community’s sign-in: start the server with main.community');

    default:
      throw new Error(`Unknown auth mode: ${config.authMode}`);
  }
}

// Re-export types
export type { AuthMode };
