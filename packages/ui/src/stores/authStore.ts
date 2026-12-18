import { create } from 'zustand';
import { platform } from '../platform';
import { OAuthRefreshError, type TokenPair } from '../lib/oauthPkce';
import { readIpNotAllowed } from '../lib/networkBlock';
import { useNetworkBlockStore } from './networkBlockStore';
import { desktopBridge } from '../platform/desktopBridge';
import type { PreviewTicketResponse } from '@runhq/server-protocol';

/**
 * Why `refresh()` did or did not produce a usable access token.
 *
 *  - `ok`         a fresh pair is in state (rotated here, or adopted from a
 *                 sibling tab that had already rotated).
 *  - `invalid`    the server ruled the refresh token dead (revoked / rotated
 *                 away / expired / reused). The session is over: clear it.
 *  - `transient`  the server could not be reached or did not answer about the
 *                 token (network, timeout, 429, 5xx). The credentials are still
 *                 presumed valid and MUST be kept — retry later.
 *  - `superseded` shared storage now holds a DIFFERENT session (another tab
 *                 logged out, or in as someone else). Drop this tab's state;
 *                 never touch that storage.
 *  - `none`       nothing to refresh with: no refresh token, or a logout landed
 *                 while the refresh was in flight.
 *  - `blocked`    the server refused this device's IP ADDRESS (an IP allowlist,
 *                 403 IP_NOT_ALLOWED) without ruling on the token. Credentials
 *                 are kept — they work again from an allowed network — and the
 *                 refusal is in `useNetworkBlockStore`.
 *
 * Only `transient` and `blocked` preserve credentials on failure. Collapsing these to a
 * boolean is what once let a Wi-Fi blip on cold start delete the user's only
 * copy of a valid refresh token.
 */
export type RefreshOutcome = 'ok' | 'invalid' | 'transient' | 'blocked' | 'superseded' | 'none';
// Note: platform() must NOT be called at module top level — it throws if
// configurePlatform() hasn't run yet. Call it inside function bodies only.

// Auth-flow tracing. Kept OFF in shipped builds so production consoles aren't
// noisy and token material (even a prefix) never lands in logs. Flip to true
// locally when debugging the login/refresh flow.
const AUTH_DEBUG = false;
function dlog(...args: unknown[]): void {
  if (AUTH_DEBUG) console.log(...args);
}

interface User {
  id: string;
  email: string;
  username?: string;
  name: string;
  avatarUrl?: string;
  isAdmin?: boolean;
  hasPassword?: boolean;
  mfaEnabled?: boolean;
  approved?: boolean;
}

export interface MfaEnforcement {
  status: 'ok' | 'grace' | 'required';
  serverId?: string;
  serverName?: string;
  deadline?: string;
}

/**
 * Every `platform().secureStorage` key the auth session persists — the single
 * source of truth for both platforms. On mobile these land in expo-secure-store,
 * which only accepts non-empty keys matching `[A-Za-z0-9._-]` (a bad key throws
 * at runtime, on a device, mid sign-in); `apps/mobile/src/auth/secureStoreKeys.test.ts`
 * guards this set against that charset, so a key added here is guarded too.
 */
export const AUTH_SECURE_STORAGE_KEYS = Object.freeze({
  /** Pre-migration 30-day session JWT. Read on boot; never written anymore. */
  legacy: 'auth_token',
  access: 'oauth_access_token',
  refresh: 'oauth_refresh_token',
  /** Epoch millis when the access token expires. */
  expiresAt: 'oauth_access_expires_at',
  /**
   * Identifies WHICH login the stored tokens belong to. Minted fresh on every
   * completeOAuthLogin. Storage is shared across tabs, so without this a tab could
   * "adopt" tokens that another tab wrote for a DIFFERENT user (log out, log in as
   * someone else) and replay its own pending request under that identity.
   */
  sessionId: 'oauth_session_id',
});

const STORAGE_KEY_LEGACY = AUTH_SECURE_STORAGE_KEYS.legacy;
const STORAGE_KEY_ACCESS = AUTH_SECURE_STORAGE_KEYS.access;
const STORAGE_KEY_REFRESH = AUTH_SECURE_STORAGE_KEYS.refresh;
const STORAGE_KEY_EXPIRES_AT = AUTH_SECURE_STORAGE_KEYS.expiresAt;
const STORAGE_KEY_SESSION_ID = AUTH_SECURE_STORAGE_KEYS.sessionId;

function newSessionId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

interface AuthState {
  user: User | null;
  token: string | null;                // current access token (JWT or legacy)
  refreshToken: string | null;         // null for legacy / unauthenticated
  accessTokenExpiresAt: number | null; // unix ms; null for legacy
  isAuthenticated: boolean;
  isLoading: boolean;
  /**
   * True when we hold a token but could not verify it because the server was
   * unreachable (network error, timeout, or 5xx) — i.e. a connection problem,
   * NOT a logout. The UI uses this to show a "Can't connect" screen instead of
   * the login page, which would be misleading (the token is still valid; we
   * just couldn't reach the server). Distinct from a 401/403, which clears the
   * token and is a genuine logout.
   */
  connectionError: boolean;
  mfaEnforcement: MfaEnforcement;
  signupInviteRequired: boolean;
  /**
   * In-flight refresh promise. Coalesces concurrent refresh() calls so a burst
   * of parallel authedFetch retries triggers only ONE /oauth/token round-trip;
   * otherwise the second caller would race the first on the same plaintext
   * refresh token, the server's atomic rotation would reject one, and the loser
   * would log the user out of an otherwise-valid session. Held in store state
   * (not a module variable) so it resets with the store across tests / HMR
   * instead of leaking a stale promise into the next run.
   */
  _refreshInFlight: Promise<RefreshOutcome> | null;
  /** Which login this tab belongs to (see STORAGE_KEY_SESSION_ID). */
  sessionId: string | null;
  /**
   * True when another tab replaced the stored session (logged out, or logged in
   * as a different user). This tab's credentials are gone, but the storage now
   * belongs to someone else — so we must NOT clear it, and must NOT reuse it for
   * this tab's in-flight requests.
   */
  sessionSuperseded: boolean;
  /** Clear THIS tab's in-memory auth state without touching shared storage. */
  abandonSupersededSession: () => void;
  completeOAuthLogin: (pair: { accessToken: string; refreshToken: string; expiresIn: number }) => Promise<void>;
  /** See RefreshOutcome. Only 'ok' means the access token in state is usable now. */
  refresh: () => Promise<RefreshOutcome>;
  /**
   * Clear local credential state. By default also POSTs /oauth/revoke for
   * the current refresh token. Pass { skipRevoke: true } when server-side
   * revocation has already happened (e.g. after /signout-all), to avoid
   * a guaranteed-to-fail second revoke call.
   */
  logout: (opts?: { skipRevoke?: boolean }) => Promise<void>;
  checkAuth: () => Promise<void>;
}

/**
 * Where the signed-in session comes from.
 *
 * The cloud edition's session is this store's own: OAuth tokens from the
 * console, refreshed here. Another backend owns its session itself and keeps
 * this store's public state (`user`, `isAuthenticated`, `isLoading`,
 * `connectionError`) current, so every screen that reads the store works
 * unchanged; the store then hands it `checkAuth` and `logout`, and has nothing
 * to `refresh` (it holds no token). Chosen once at boot by the build — the
 * Community build configures its local backend (edition/localAuth.ts) before
 * bootstrapAuth(); the cloud build configures none.
 */
export interface AuthBackend {
  readonly kind: 'local';
  /** Learn whether there is a session and publish it to the store. */
  checkAuth(): Promise<void>;
  /** End the session (server-side too) and publish the signed-out state. */
  logout(): Promise<void>;
  /**
   * A single-use ticket that signs this browser in to port `port`'s preview
   * (PREVIEW_TICKET_QUERY_PARAM). For a backend whose session no page can read,
   * so the app cannot put a token in a preview's address. Absent: none needed.
   */
  previewTicket?(port: number): Promise<PreviewTicketResponse>;
}

let _authBackend: AuthBackend | null = null;

export function configureAuthBackend(backend: AuthBackend | null): void {
  _authBackend = backend;
}

/** The configured backend, or null for the cloud session this store runs itself. */
export function authBackend(): AuthBackend | null {
  return _authBackend;
}

const CHECK_AUTH_TIMEOUT_MS = 10_000;

// ─── Session authority ──────────────────────────────────────────────────────
/**
 * What a session authority answers to "give me a fresh access token":
 *  - the token and its expiry (epoch millis);
 *  - `signed_out`: the session is over (maps to RefreshOutcome `invalid`);
 *  - `transient`: no answer about the session right now — keep what we have
 *    and try again later (maps to RefreshOutcome `transient`).
 */
export type SessionAuthorityRefreshResult =
  | { accessToken: string; expiresAt: number }
  | 'signed_out'
  | 'transient';

/**
 * A party OTHER than this store that owns the session: it holds the refresh
 * token, and it alone refreshes and revokes. The web client running inside the
 * RunHQ mobile app is the case: the native app is
 * the authority, the page only ever holds an access token.
 *
 * With an authority configured:
 *  - `refresh()` asks it, instead of rotating a refresh token at /oauth/token
 *    (the in-tab coalescing and the logout epoch work exactly as before);
 *  - the session is "renewable" while an access token is held (there is no
 *    refresh token here to test for), so the proactive timer, the refocus
 *    hook and authedFetch's refresh-and-retry all go through the authority;
 *  - `logout()` tells it (`signOut`) and clears local state, revoking nothing
 *    itself — revoking is the authority's job;
 *  - `applySessionAuthorityTokens` takes a token the authority rotated on its
 *    own initiative.
 * Without one (every ordinary browser tab, RunHQ desktop, the mobile app's own
 * store) the store behaves exactly as it always has.
 */
export interface SessionAuthority {
  refresh(): Promise<SessionAuthorityRefreshResult>;
  /** The person signed out here: end the session. Must not throw. */
  signOut(): void;
}

let _sessionAuthority: SessionAuthority | null = null;

/**
 * Hand the session to `authority` (null: take it back). Call it once at boot,
 * BEFORE `bootstrapAuth()`, which reads the stored session differently when an
 * authority owns it.
 */
export function configureSessionAuthority(authority: SessionAuthority | null): void {
  _sessionAuthority = authority;
}

/** Whether a session authority (not this store) owns the session. */
export function hasSessionAuthority(): boolean {
  return _sessionAuthority !== null;
}

/**
 * Whether the session in `state` can be renewed when its access token runs out:
 * by the refresh token this store holds, or — with a session authority — by
 * asking the authority, which is possible while there is a session at all.
 */
export function canRenewSession(state: Pick<AuthState, 'token' | 'refreshToken'> = useAuthStore.getState()): boolean {
  return _sessionAuthority ? !!state.token : !!state.refreshToken;
}

function isUsableAuthorityToken(v: unknown): v is { accessToken: string; expiresAt: number } {
  const t = v as { accessToken?: unknown; expiresAt?: unknown } | null;
  return !!t && typeof t === 'object'
    && typeof t.accessToken === 'string' && t.accessToken !== ''
    && typeof t.expiresAt === 'number' && Number.isFinite(t.expiresAt);
}

/**
 * Make an authority-issued access token THE session's: storage first (a reload
 * boots onto it), then the store and the renewal timer. Under `epoch`: a
 * logout that lands meanwhile wins, and what was written is taken back rather
 * than left to sign the person in again on the next load.
 */
async function adoptAuthorityToken(token: { accessToken: string; expiresAt: number }, epoch: number): Promise<boolean> {
  const ss = platform().secureStorage;
  await Promise.all([
    ss.set(STORAGE_KEY_ACCESS, token.accessToken),
    ss.set(STORAGE_KEY_EXPIRES_AT, String(token.expiresAt)),
  ]);
  if (_authEpoch !== epoch) {
    await Promise.all([ss.remove(STORAGE_KEY_ACCESS), ss.remove(STORAGE_KEY_EXPIRES_AT)]);
    return false;
  }
  useAuthStore.setState({ token: token.accessToken, accessTokenExpiresAt: token.expiresAt, refreshToken: null });
  scheduleProactiveRefresh();
  return true;
}

/**
 * A token the session authority rotated on its own (not an answer to our
 * `refresh()`): store it and carry on. Ignored without a live session — a
 * token arriving after this page signed out (or before it ever had a session)
 * must not sign it in behind the person's back; an authority that signs
 * someone in again starts the page over.
 */
export async function applySessionAuthorityTokens(token: { accessToken: string; expiresAt: number }): Promise<void> {
  if (!_sessionAuthority) {
    // eslint-disable-next-line no-console
    console.warn('[authStore] session-authority tokens arrived with no authority configured; ignored');
    return;
  }
  if (!isUsableAuthorityToken(token) || !useAuthStore.getState().token) return;
  await adoptAuthorityToken(token, _authEpoch);
}

// ─── Proactive (silent) token refresh ───────────────────────────────────────
// The access token is short-lived (~15 min). authedFetch refreshes REACTIVELY
// on a 401, but many screens still call the cloud API with a plain
// fetch(token). To keep THOSE working through a long session, we ALSO refresh
// proactively — shortly before the access token expires — so the in-memory
// token is (almost) always valid regardless of which fetch wrapper a caller
// uses. A `visibilitychange` hook covers the case where a backgrounded tab's
// timer was throttled: on refocus we refresh immediately if near expiry.
const PROACTIVE_REFRESH_LEAD_MS = 60_000; // renew ~1 min before expiry
let _proactiveRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let _visibilityHookInstalled = false;

function clearProactiveRefresh(): void {
  if (_proactiveRefreshTimer) {
    clearTimeout(_proactiveRefreshTimer);
    _proactiveRefreshTimer = null;
  }
}

/** (Re)arm the pre-expiry refresh timer from the current store state. */
function scheduleProactiveRefresh(): void {
  clearProactiveRefresh();
  const state = useAuthStore.getState();
  const { accessTokenExpiresAt } = state;
  if (!accessTokenExpiresAt || !canRenewSession(state)) return; // legacy / logged out — nothing to renew
  const delay = Math.max(accessTokenExpiresAt - Date.now() - PROACTIVE_REFRESH_LEAD_MS, 0);
  _proactiveRefreshTimer = setTimeout(() => {
    // refresh() re-arms the timer on success (via its own scheduleProactiveRefresh
    // call); on failure the reactive paths (authedFetch/checkAuth) handle logout.
    void useAuthStore.getState().refresh();
  }, delay);
  // Don't let a pending renewal keep a Node process (tests) alive.
  (_proactiveRefreshTimer as { unref?: () => void }).unref?.();
}

/**
 * Work that must happen while the session being ended still works — e.g. the
 * mobile app telling the API to stop pushing this account's notifications to
 * the phone. `logout()` runs every task first, before it revokes anything,
 * and waits at most LOGOUT_TASK_TIMEOUT_MS for them: signing out never hangs
 * on a task, and a task's failure never stops it.
 */
type LogoutTask = () => Promise<void>;
const _logoutTasks = new Set<LogoutTask>();
const LOGOUT_TASK_TIMEOUT_MS = 3_000;

/** Run `task` at the start of every sign-out. Returns its unregister. */
export function registerLogoutTask(task: LogoutTask): () => void {
  _logoutTasks.add(task);
  return () => { _logoutTasks.delete(task); };
}

async function runLogoutTasks(): Promise<void> {
  if (_logoutTasks.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, LOGOUT_TASK_TIMEOUT_MS); });
  const tasks = Promise.all([..._logoutTasks].map(async (task) => {
    try {
      await task();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('[authStore] a logout task failed:', err);
    }
  }));
  try {
    await Promise.race([tasks, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Monotonic session generation. `logout()` bumps it, which invalidates any
 * refresh already in flight: when that refresh resolves it sees a changed epoch
 * and DISCARDS its result instead of writing the rotated tokens back into
 * storage. Without this, a proactive refresh landing just after the user hits
 * "Sign out" would repopulate storage and silently sign them back in on the
 * next boot.
 */
let _authEpoch = 0;

const REFRESH_LOCK_NAME = 'runhq-auth-refresh';

/**
 * Serialize token refresh ACROSS TABS via the Web Locks API.
 *
 * Coalescing inside the store only covers one tab. Tabs share localStorage but
 * not memory, so two tabs can each present the same refresh token; the loser's
 * token is already rotated, and once it falls outside the server's reuse grace
 * window the server (correctly) treats it as replay and revokes the whole
 * family — logging the user out of a healthy session. Holding a cross-tab lock
 * lets the loser wake up, re-read the rotated token from storage, and adopt it
 * instead of presenting a stale one. Falls back to running directly where
 * Web Locks is unavailable (React Native, tests, older browsers).
 */
async function withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = (globalThis as { navigator?: { locks?: { request?: unknown } } }).navigator?.locks as
    | { request<R>(name: string, cb: () => Promise<R>): Promise<R> }
    | undefined;
  if (typeof locks?.request === 'function') return locks.request(REFRESH_LOCK_NAME, fn);
  return fn();
}

function installVisibilityRefreshHook(): void {
  if (_visibilityHookInstalled || typeof document === 'undefined') return;
  _visibilityHookInstalled = true;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    const state = useAuthStore.getState();
    const { accessTokenExpiresAt } = state;
    if (canRenewSession(state) && accessTokenExpiresAt && accessTokenExpiresAt - Date.now() < PROACTIVE_REFRESH_LEAD_MS) {
      void useAuthStore.getState().refresh();
    }
  });
}

/**
 * Make a freshly-granted token pair THE session: shared storage, the store, and
 * the renewal timer. Does not validate it — callers follow with `checkAuth()`.
 * Split out so bootstrap can persist while holding the cross-tab refresh lock
 * and validate after releasing it (checkAuth may itself refresh, which takes
 * that same, non-reentrant lock).
 */
async function persistOAuthSession({ accessToken, refreshToken, expiresIn }: {
  accessToken: string; refreshToken: string; expiresIn: number;
}): Promise<void> {
  const expiresAt = Date.now() + expiresIn * 1000;
  const sessionId = newSessionId();
  // ORDER MATTERS. Publish the session id BEFORE the tokens.
  //
  // Storage is shared across tabs and these writes are not atomic. Writing the
  // tokens first leaves a window where a sibling observes the NEW bearer under
  // the OLD (or absent) session id, passes its identity gate, and adopts
  // another user's credentials. Publishing the id first inverts that: any tab
  // that sees the new id fails the gate and refuses to adopt, and any tab that
  // still sees the old id also sees the old tokens.
  await platform().secureStorage.set(STORAGE_KEY_SESSION_ID, sessionId);
  await Promise.all([
    platform().secureStorage.set(STORAGE_KEY_ACCESS, accessToken),
    platform().secureStorage.set(STORAGE_KEY_REFRESH, refreshToken),
    platform().secureStorage.set(STORAGE_KEY_EXPIRES_AT, String(expiresAt)),
    platform().secureStorage.remove(STORAGE_KEY_LEGACY), // clear legacy
  ]);
  useAuthStore.setState({ token: accessToken, refreshToken, accessTokenExpiresAt: expiresAt, sessionId, sessionSuperseded: false });
  scheduleProactiveRefresh();
}

export const useAuthStore = create<AuthState>((set, get) => ({
  user: null,
  // Sync init is null; bootstrapAuth() hydrates from secureStorage at boot.
  token: null,
  refreshToken: null,
  accessTokenExpiresAt: null,
  isAuthenticated: false,
  // Stays true until bootstrapAuth resolves (either via checkAuth or
  // explicit set when there is no stored token).
  isLoading: true,
  connectionError: false,
  mfaEnforcement: { status: 'ok' },
  signupInviteRequired: false,
  _refreshInFlight: null,
  sessionId: null,
  sessionSuperseded: false,

  abandonSupersededSession: () => {
    clearProactiveRefresh();
    _authEpoch++;
    useNetworkBlockStore.getState().clear();
    set({
      user: null,
      token: null,
      refreshToken: null,
      accessTokenExpiresAt: null,
      isAuthenticated: false,
      isLoading: false,
      sessionId: null,
      // Deliberately STAYS true. This is a terminal state for the tab: any later
      // automatic-failure handler (checkAuth, bootstrapAuth) must also take the
      // "don't touch shared storage" branch. Cleared on the next login/bootstrap.
      sessionSuperseded: true,
      _refreshInFlight: null,
    });
  },

  completeOAuthLogin: async (pair) => {
    await persistOAuthSession(pair);
    await get().checkAuth();
  },

  refresh: async () => {
    // A backend's session is not a token this store can renew.
    if (_authBackend) return 'none';
    const inFlight = get()._refreshInFlight;
    if (inFlight) return inFlight;
    const authority = _sessionAuthority;
    if (authority) {
      if (!canRenewSession(get())) return 'none';
      const epoch = _authEpoch;
      // Same coalescing as below: published synchronously, so every caller in
      // this page shares ONE question to the authority. No Web Lock: there is
      // no refresh token here to race a sibling over — the authority is the
      // single party that rotates, and serializes its own refreshes.
      // eslint-disable-next-line prefer-const -- read (in `finally`) by the promise it holds
      let p: Promise<RefreshOutcome> | undefined;
      p = (async (): Promise<RefreshOutcome> => {
        try {
          // Asked on a later microtask, so even an authority that throws
          // synchronously settles AFTER `p` is published below.
          const result = await Promise.resolve().then(() => authority.refresh());
          if (_authEpoch !== epoch) return 'none'; // logged out while asking
          if (result === 'signed_out') return 'invalid';
          if (result === 'transient') return 'transient';
          if (!isUsableAuthorityToken(result)) {
            // eslint-disable-next-line no-console
            console.warn('[authStore] session authority answered a refresh with no usable token');
            return 'transient';
          }
          return (await adoptAuthorityToken(result, epoch)) ? 'ok' : 'none';
        } catch (err) {
          // No verdict on the session — keep it, exactly like a network error.
          // eslint-disable-next-line no-console
          console.warn('[authStore] session authority refresh failed:', err);
          return 'transient';
        } finally {
          // Only our own slot: a logout clears it, and a refresh started after
          // that one owns it now.
          if (get()._refreshInFlight === p) set({ _refreshInFlight: null });
        }
      })();
      set({ _refreshInFlight: p });
      return p;
    }
    if (!get().refreshToken) return 'none';
    const epoch = _authEpoch;
    // Build the promise, then publish it to state SYNCHRONOUSLY (before the
    // first await inside the IIFE yields) so a concurrent caller in THIS tab
    // coalesces onto it instead of starting a second refresh. Cross-tab
    // serialization is handled by withRefreshLock.
    const p = (async () => {
      try {
        return await withRefreshLock(async () => {
          const ss = platform().secureStorage;
          // Re-read under the lock: a sibling tab may have rotated the tokens
          // while we waited. Never present our (possibly stale) in-memory token.
          const [storedAccess, storedRefresh, storedExpiresAtStr, storedSessionId] = await Promise.all([
            ss.get(STORAGE_KEY_ACCESS),
            ss.get(STORAGE_KEY_REFRESH),
            ss.get(STORAGE_KEY_EXPIRES_AT),
            ss.get(STORAGE_KEY_SESSION_ID),
          ]);
          if (_authEpoch !== epoch) return 'none'; // logged out while queueing

          // Identity gate. Storage is shared across tabs: another tab may have
          // logged out (session id gone) or logged in as a DIFFERENT user (new
          // session id). Adopting those tokens would let this tab replay its
          // pending request under the wrong account. Never do that — and never
          // clear the storage that now belongs to the new session.
          //
          // The comparison must trip whenever EITHER side is set and they differ.
          // Gating only on `mySessionId &&` reopened the hole for a tab carrying
          // pre-upgrade tokens (sessionId === null): it would happily adopt a
          // sibling's freshly-written credentials for a different user.
          const mySessionId = get().sessionId;
          if ((mySessionId || storedSessionId) && storedSessionId !== mySessionId) {
            set({ sessionSuperseded: true });
            return 'superseded';
          }

          // Storage is the cross-tab source of truth. Never fall back to an
          // in-memory refresh token: if storage has none, this session was ended
          // elsewhere, and replaying our copy would look like reuse to the server
          // and revoke the user's whole family.
          if (!storedRefresh) {
            set({ sessionSuperseded: true });
            return 'superseded';
          }

          const storedExpiresAt = storedExpiresAtStr ? Number(storedExpiresAtStr) : null;
          // Same session, and a sibling already refreshed (stored access is not
          // yet inside the pre-expiry window) — adopt instead of rotating again.
          if (
            storedAccess && storedExpiresAt &&
            storedExpiresAt > Date.now() + PROACTIVE_REFRESH_LEAD_MS
          ) {
            set({ token: storedAccess, refreshToken: storedRefresh, accessTokenExpiresAt: storedExpiresAt });
            scheduleProactiveRefresh();
            return 'ok';
          }

          const rt = storedRefresh;

          // Dynamic import: authedFetch (in lib/) imports this store, so a static
          // import here would create a circular dep at module load.
          const { refreshTokens } = await import('../lib/oauthPkce');
          const pair = await refreshTokens(rt);

          // Logout landed while this was in flight — discard the rotated pair
          // rather than writing it back and resurrecting the session.
          if (_authEpoch !== epoch) return 'none';

          const expiresAt = Date.now() + pair.expiresIn * 1000;
          // Backfill a session id for pre-upgrade sessions that have none, so the
          // identity gate above has something to compare on subsequent refreshes.
          const sessionId = mySessionId ?? storedSessionId ?? newSessionId();
          await Promise.all([
            ss.set(STORAGE_KEY_ACCESS, pair.accessToken),
            ss.set(STORAGE_KEY_REFRESH, pair.refreshToken),
            ss.set(STORAGE_KEY_EXPIRES_AT, String(expiresAt)),
            ss.set(STORAGE_KEY_SESSION_ID, sessionId),
          ]);
          // Re-check: a logout could have cleared storage between the check above
          // and these writes (its own clear is async). Undo rather than leave a
          // resurrected session behind.
          if (_authEpoch !== epoch) {
            await Promise.all([
              ss.remove(STORAGE_KEY_ACCESS),
              ss.remove(STORAGE_KEY_REFRESH),
              ss.remove(STORAGE_KEY_EXPIRES_AT),
              ss.remove(STORAGE_KEY_SESSION_ID),
            ]);
            return 'none';
          }
          set({ token: pair.accessToken, refreshToken: pair.refreshToken, accessTokenExpiresAt: expiresAt, sessionId });
          scheduleProactiveRefresh();
          return 'ok';
        });
      } catch (err) {
        if (err instanceof OAuthRefreshError && err.kind === 'network_blocked' && err.network) {
          // The address is refused, not the grant: keep every credential.
          useNetworkBlockStore.getState().report(err.network);
          return 'blocked';
        }
        // eslint-disable-next-line no-console
        console.warn('[authStore] refresh failed:', err);
        // Only a server verdict on the grant (RFC 6749 §5.2 error) is `invalid`.
        // Anything else — including a thrown fetch (network) or an unexpected
        // exception — leaves the token's validity UNKNOWN, so it is transient
        // and the credentials stay.
        return err instanceof OAuthRefreshError && err.kind === 'invalid' ? 'invalid' : 'transient';
      } finally {
        set({ _refreshInFlight: null });
      }
    })();
    set({ _refreshInFlight: p });
    return p;
  },

  logout: async (opts) => {
    if (_authBackend) {
      useNetworkBlockStore.getState().clear();
      await runLogoutTasks();
      await _authBackend.logout();
      return;
    }
    // A network refusal belongs to the session being ended — drop it FIRST,
    // before the revoke round-trips below, which can hang (no answer from the
    // network that refused us) or throw (secure storage). Left until the end,
    // the blocked screen would outlive the session and cover the sign-in screen.
    useNetworkBlockStore.getState().clear();
    // While the session still works (see registerLogoutTask).
    await runLogoutTasks();
    clearProactiveRefresh();
    // Invalidate any refresh already in flight BEFORE we clear anything: when it
    // resolves it will see the bumped epoch and discard its rotated tokens
    // instead of writing them back into storage (which would sign the user
    // straight back in on the next boot).
    _authEpoch++;
    set({ _refreshInFlight: null });

    const authority = _sessionAuthority;
    if (authority) {
      // The authority owns the session: it revokes (and decides what comes
      // next — the app shows its own sign-in). Here we only drop our copy:
      // no /oauth/revoke, and no refresh token to sweep for, so no Web Lock.
      // `skipRevoke` changes nothing — this page revokes nothing either way.
      try {
        authority.signOut();
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn('[authStore] session authority sign-out failed:', err);
      }
      const ss = platform().secureStorage;
      await Promise.all([
        ss.remove(STORAGE_KEY_LEGACY),
        ss.remove(STORAGE_KEY_ACCESS),
        ss.remove(STORAGE_KEY_REFRESH),
        ss.remove(STORAGE_KEY_EXPIRES_AT),
        ss.remove(STORAGE_KEY_SESSION_ID),
      ]);
      set({
        user: null,
        token: null,
        refreshToken: null,
        accessTokenExpiresAt: null,
        isAuthenticated: false,
        connectionError: false,
        mfaEnforcement: { status: 'ok' },
        signupInviteRequired: false,
        _refreshInFlight: null,
        sessionId: null,
        sessionSuperseded: false,
      });
      return;
    }

    // Best-effort revoke. Revoke BOTH credentials: the refresh token (the
    // high-value, long-lived one) and the current access JWT — /oauth/revoke
    // denylists the access token's jti, so a copy of it stops working
    // immediately rather than lingering for the rest of its ~15-min TTL.
    // (A legacy session JWT harmlessly no-ops on the server's opaque path.)
    const rt = get().refreshToken;
    const accessToken = get().token;

    // If another tab already replaced the session, the shared storage belongs to
    // IT. Still revoke OUR OWN credentials below (the user did ask to sign out),
    // but never delete the newer session's keys. Handled by skipping the storage
    // sweep and taking the in-memory-only teardown at the end.
    const superseded = get().sessionSuperseded;

    // Serialize with refresh ACROSS TABS on the same Web Lock. Without it, a
    // sibling tab's in-flight rotation can complete after this logout: our
    // epoch bump only reaches THIS tab, so the sibling writes its successor pair
    // back into shared storage and stays signed in. Under the lock the sibling's
    // rotation has either finished — so the refresh token we re-read below IS
    // the successor, and revoking it ends the family — or it has not started,
    // and when it does it re-reads storage, finds it cleared, and stands down.
    await withRefreshLock(async () => {
      const ss = platform().secureStorage;
      // The token to revoke is whatever storage holds NOW (possibly a sibling's
      // successor), not only the copy this tab remembers. Skip storage when the
      // session was superseded — that storage belongs to another login.
      const storedRefresh = superseded ? null : await ss.get(STORAGE_KEY_REFRESH);

      if (!opts?.skipRevoke) {
        const consoleUrl = platform().env.consoleUrl;
        // /oauth/revoke of a refresh token revokes its whole rotation family,
        // so either copy ends the session; sending both covers a stale copy.
        const toRevoke = [...new Set([rt, storedRefresh, accessToken].filter((t): t is string => Boolean(t)))];
        await Promise.all(
          toRevoke.map(async (tok) => {
            try {
              await fetch(`${consoleUrl}/oauth/revoke`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ token: tok }).toString(),
              });
            } catch (err) {
              // Network failure during revoke — local state is still cleared
              // below; the stale refresh on the server will be invalidated
              // either by its 30-day expiry or by the next /signout-all call.
              // eslint-disable-next-line no-console
              console.warn('[authStore] /oauth/revoke failed during logout:', err);
            }
          }),
        );
      }
      if (superseded) return;

      await Promise.all([
        ss.remove(STORAGE_KEY_LEGACY),
        ss.remove(STORAGE_KEY_ACCESS),
        ss.remove(STORAGE_KEY_REFRESH),
        ss.remove(STORAGE_KEY_EXPIRES_AT),
        ss.remove(STORAGE_KEY_SESSION_ID),
      ]);
    });
    if (superseded) {
      // Our own credentials are revoked (above); drop only this tab's state.
      get().abandonSupersededSession();
      return;
    }
    set({
      user: null,
      token: null,
      refreshToken: null,
      accessTokenExpiresAt: null,
      isAuthenticated: false,
      connectionError: false,
      mfaEnforcement: { status: 'ok' },
      signupInviteRequired: false,
      _refreshInFlight: null,
      sessionId: null,
      sessionSuperseded: false,
    });
  },

  checkAuth: async () => {
    if (_authBackend) return _authBackend.checkAuth();
    const token = get().token;
    dlog('[authStore] checkAuth called', token ? '(token present)' : '(no token)');

    if (!token) {
      dlog('[authStore] No token, setting unauthenticated');
      set({ isLoading: false, isAuthenticated: false, connectionError: false });
      return;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), CHECK_AUTH_TIMEOUT_MS);

    try {
      const consoleUrl = platform().env.consoleUrl;
      const url = `${consoleUrl}/api/auth/web-me`;
      dlog('[authStore] Fetching:', url);

      // Dynamic import to dodge the circular: authedFetch imports from this store.
      const { authedFetch } = await import('../lib/authedFetch');
      const res = await authedFetch(url, {
        signal: controller.signal,
        // noRedirectOn401: we're inside the store and want to manage state
        // ourselves — authedFetch must NOT navigate to /login mid-checkAuth
        // (that would redirect before we clear local state consistently).
        noRedirectOn401: true,
      });

      dlog('[authStore] Response status:', res.status);

      if (!res.ok) {
        // An IP-allowlist refusal is a 403 like a revoked session, and must
        // never be treated like one: the token is fine, the ADDRESS is not.
        // Keep everything; the blocked screen takes it from here. (authedFetch
        // has already reported it — reporting again is harmless and keeps this
        // correct for any path that reaches here without it.)
        const network = await readIpNotAllowed(res);
        if (network) {
          useNetworkBlockStore.getState().report(network);
          set({ isLoading: false, connectionError: false });
          return;
        }
        const errorBody = await res.text();
        console.error('[authStore] Auth failed:', res.status, errorBody);
        if (res.status === 401 || res.status === 403) {
          // The access token is invalid/expired AND authedFetch's transparent
          // refresh-and-retry already failed (noRedirectOn401 is set) — so the
          // refresh token is stale/gone too. Clear local credential material
          // WITHOUT calling /oauth/revoke: a 401 here can be a transient
          // refresh hiccup or clock-skew immediately after login, and revoking
          // the refresh token server-side in that case would permanently kill a
          // session that was actually fine. skipRevoke makes this a pure local
          // clear (the token is already unusable; no server round-trip needed).
          //
          // If another tab replaced the session, the storage now belongs to IT —
          // drop only our in-memory state; logout() would delete their tokens.
          if (get().sessionSuperseded) {
            get().abandonSupersededSession();
          } else {
            await get().logout({ skipRevoke: true });
          }
          set({ isLoading: false });
        } else {
          // Server error (5xx etc.) — the server is reachable but unhealthy, so
          // we couldn't verify the token. Keep it and surface a connection
          // error so the UI shows "Can't connect", not the login page.
          set({ isLoading: false, connectionError: true });
        }
        return;
      }

      const data = await res.json();
      dlog('[authStore] Auth success');
      set({
        user: data.user,
        isAuthenticated: true,
        isLoading: false,
        connectionError: false,
        mfaEnforcement: data.mfaEnforcement ?? { status: 'ok' },
        signupInviteRequired: !!data.signupInviteRequired,
      });
    } catch (err) {
      // Network error or timeout — the server was unreachable, so we couldn't
      // verify the token. Keep the token (the failure is transient) and flag a
      // connection error so the UI shows "Can't connect" and retries, rather
      // than redirecting to a login page that can't work while offline.
      const isTimeout = err instanceof DOMException && err.name === 'AbortError';
      console.error(
        isTimeout ? '[authStore] checkAuth timed out' : '[authStore] checkAuth network error:',
        err,
      );
      set({ isLoading: false, connectionError: true });
    } finally {
      clearTimeout(timeoutId);
    }
  },
}));

/**
 * RunHQ desktop holds the member's current access token for RunHQ Browser's "is this click important?" check:
 * every sign-in, refresh, adoption and sign-out passes through this store's `token`, so
 * one subscription keeps the desktop's copy current — a new token on each change, null once signed out. No-op on the
 * web and mobile (no desktop bridge).
 *
 * At boot it is told what bootstrapAuth() found, and only then: the desktop runs one copy of this UI per recently
 * visited server and holds ONE token for all of them, so a copy that told its pre-hydration null would sign every
 * other copy out for a moment. A copy that finds no session tells null, so a reload signed out still never leaves the
 * previous session's token there.
 */
let toldDesktop: { token: string | null } | null = null;
function tellDesktopAccessToken(token: string | null): void {
  const bridge = desktopBridge();
  if (!bridge || toldDesktop?.token === token) return;
  toldDesktop = { token };
  bridge.browser.setAccessToken(token).catch((err: unknown) => {
    // eslint-disable-next-line no-console
    console.warn('[authStore] RunHQ desktop did not take the access token:', err);
  });
}
useAuthStore.subscribe((state, prev) => {
  if (state.token !== prev.token) tellDesktopAccessToken(state.token);
});

/**
 * Hydrates the auth tokens from secureStorage and (if present) validates them.
 * Apps MUST call this exactly once at boot, AFTER configurePlatform().
 *
 * Priority:
 *  1. OAuth tokens (access + refresh) — full OAuth flow with auto-refresh.
 *  2. Legacy session JWT (auth_token) — pre-migration users. Upgraded to an
 *     OAuth session via `opts.upgradeLegacySession` when the app provides one;
 *     otherwise (or if the upgrade fails) used as-is until it expires.
 *  3. Nothing — fresh install; sets isLoading=false.
 *
 * On a returning OAuth user whose access token is already expired, this will
 * attempt a token refresh before validating. If the refresh also fails, the
 * user is logged out (stale credentials, nothing to do).
 */
export interface BootstrapAuthOptions {
  /**
   * Exchange a still-valid pre-migration session JWT for an OAuth token pair
   * (web: the PKCE bearer handoff LoginPage runs after a password sign-in).
   * Without it a legacy session has no renewal at all and signs the user out
   * mid-work 30 days after their last password login.
   */
  upgradeLegacySession?: (legacyJwt: string) => Promise<TokenPair>;
}

export async function bootstrapAuth(opts: BootstrapAuthOptions = {}): Promise<void> {
  try {
    await hydrateSession(opts);
  } finally {
    // What this copy found, now that it knows (see tellDesktopAccessToken): its token, or null with no session.
    tellDesktopAccessToken(useAuthStore.getState().token);
  }
}

async function hydrateSession(opts: BootstrapAuthOptions): Promise<void> {
  if (_authBackend) return _authBackend.checkAuth();
  if (_sessionAuthority) return bootstrapAuthoritySession();
  const [access, refresh, expiresAtStr, legacy, sessionId] = await Promise.all([
    platform().secureStorage.get(STORAGE_KEY_ACCESS),
    platform().secureStorage.get(STORAGE_KEY_REFRESH),
    platform().secureStorage.get(STORAGE_KEY_EXPIRES_AT),
    platform().secureStorage.get(STORAGE_KEY_LEGACY),
    platform().secureStorage.get(STORAGE_KEY_SESSION_ID),
  ]);

  if (refresh) {
    const expiresAt = expiresAtStr ? Number(expiresAtStr) : null;
    // Adopt the stored session's identity so refresh()'s cross-tab gate can tell
    // "my session" from "a session another tab created after me". A fresh boot
    // always owns whatever session storage currently holds, so clear the flag.
    useAuthStore.setState({
      token: access, refreshToken: refresh, accessTokenExpiresAt: expiresAt, sessionId,
      sessionSuperseded: false,
    });
    // If the stored access is missing, already expired, or expiring within
    // 5 s, refresh before checkAuth so we don't immediately get a 401. (A
    // refresh token alone is a complete session: the access token is derived.)
    if (!access || (expiresAt && expiresAt < Date.now() + 5000)) {
      const outcome = await useAuthStore.getState().refresh();
      if (outcome === 'transient') {
        // Could not reach the server to rotate. The credentials are presumed
        // valid, so KEEP them and surface a connection error: ProtectedRoute
        // shows "Can't connect" (token present) and its retry loop runs
        // checkAuth, whose authedFetch refreshes and recovers the session once
        // connectivity returns. Logging out here would delete the only copy of
        // a good refresh token over a Wi-Fi blip.
        useAuthStore.setState({ isLoading: false, connectionError: true });
        return;
      }
      if (outcome === 'blocked') {
        // This address is refused (IP allowlist). The session is intact: keep
        // it, let the blocked screen show, and let its "Try again" re-run
        // checkAuth (which refreshes through authedFetch) once allowed.
        installVisibilityRefreshHook();
        useAuthStore.setState({ isLoading: false });
        return;
      }
      if (outcome !== 'ok') {
        // The grant is dead, or the session was ended/superseded elsewhere:
        // clear locally but do NOT revoke server-side (nothing to revoke, or
        // another tab's storage that is not ours to touch).
        const st = useAuthStore.getState();
        if (st.sessionSuperseded) st.abandonSupersededSession();
        else await st.logout({ skipRevoke: true });
        useAuthStore.setState({ isLoading: false });
        return;
      }
    }
    // Keep the token fresh for the whole session (covers raw-fetch callers) and
    // renew on refocus after a backgrounded tab.
    installVisibilityRefreshHook();
    scheduleProactiveRefresh();
    await useAuthStore.getState().checkAuth();
    return;
  }

  if (legacy) {
    if (opts.upgradeLegacySession) {
      const upgraded = await upgradeLegacySession(legacy, opts.upgradeLegacySession);
      // A sibling tab upgraded first: boot again onto the session it stored.
      // Exactly once, and without the upgrade: whatever storage holds now is
      // what this tab runs on, so the re-boot cannot land back here.
      if (upgraded === 'adopt') return hydrateSession({});
      if (upgraded === 'ok') {
        installVisibilityRefreshHook();
        await useAuthStore.getState().checkAuth();
        return;
      }
    }
    // Pre-migration user with the 30-day session JWT and no way (or, this
    // boot, no luck) upgrading it — keep working until it expires naturally.
    // No refresh available; checkAuth uses it as-is.
    useAuthStore.setState({ token: legacy });
    await useAuthStore.getState().checkAuth();
    return;
  }

  useAuthStore.setState({ isLoading: false });
}

/**
 * Boot onto the session a session authority owns. The authority put an ACCESS
 * token (and its expiry) where storage is read; there is never a refresh token
 * or a legacy JWT to fall back on, and none is looked for — a leftover one
 * belongs to no session this page may use. No access token means the
 * authority has no session for us: unauthenticated.
 */
async function bootstrapAuthoritySession(): Promise<void> {
  const ss = platform().secureStorage;
  const [access, expiresAtStr] = await Promise.all([ss.get(STORAGE_KEY_ACCESS), ss.get(STORAGE_KEY_EXPIRES_AT)]);
  if (!access) {
    useAuthStore.setState({ isLoading: false });
    return;
  }
  const parsed = expiresAtStr ? Number(expiresAtStr) : NaN;
  const expiresAt = Number.isFinite(parsed) ? parsed : null;
  useAuthStore.setState({
    token: access, refreshToken: null, accessTokenExpiresAt: expiresAt, sessionId: null, sessionSuperseded: false,
  });
  // Expired, or about to: ask for a fresh one before checkAuth meets a 401 —
  // the same rule, and the same reading of each outcome, as a stored OAuth
  // session above.
  if (expiresAt !== null && expiresAt < Date.now() + 5000) {
    const outcome = await useAuthStore.getState().refresh();
    if (outcome === 'transient') {
      useAuthStore.setState({ isLoading: false, connectionError: true });
      return;
    }
    if (outcome !== 'ok') {
      await useAuthStore.getState().logout({ skipRevoke: true });
      useAuthStore.setState({ isLoading: false });
      return;
    }
  }
  installVisibilityRefreshHook();
  scheduleProactiveRefresh();
  await useAuthStore.getState().checkAuth();
}

/**
 * Trade the legacy JWT for an OAuth session, under the cross-tab refresh lock so
 * tabs booting together upgrade it ONCE: the others find the refresh token the
 * winner stored and adopt it. (Two upgrades would each write their own pair to
 * shared storage, and the overwritten tab would read as superseded — signed out
 * — at its first refresh.)
 *
 * Any failure leaves the legacy session exactly as it was: an expired or
 * revoked JWT is refused by the server and the caller's checkAuth signs out as
 * before; a network blip is simply retried on the next boot.
 */
async function upgradeLegacySession(
  legacy: string,
  upgrade: (legacyJwt: string) => Promise<TokenPair>,
): Promise<'ok' | 'adopt' | 'failed'> {
  const ss = platform().secureStorage;
  const siblingUpgraded = async () =>
    !!(await ss.get(STORAGE_KEY_REFRESH)) || (await ss.get(STORAGE_KEY_LEGACY)) !== legacy;
  try {
    return await withRefreshLock(async () => {
      if (await siblingUpgraded()) return 'adopt';
      const pair = await upgrade(legacy);
      // Re-check: without Web Locks a sibling can finish while we were minting.
      // Its session is the one in storage; ours is left unused and expires.
      if (await siblingUpgraded()) return 'adopt';
      await persistOAuthSession(pair);
      return 'ok';
    });
  } catch (err) {
    console.warn('[authStore] legacy session upgrade failed; keeping it until it expires:', err);
    return 'failed';
  }
}
