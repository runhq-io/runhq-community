/**
 * The web client running INSIDE the RunHQ mobile app.
 *
 * The app injects a handshake (`window.__RUNHQ_APP_HOST__`, read with
 * `readHostHandshake`) before any page script runs. When it is there, this
 * module is the page's side of the host protocol (`@runhq/ui`'s
 * `embed/hostProtocol`):
 *
 *  - it makes the app the auth store's SESSION AUTHORITY: a refresh is an
 *    `auth.refresh` question answered by `auth.tokens` / `auth.refreshFailed`,
 *    and signing out is an `auth.signOut` the app acts on — the page never
 *    holds a refresh token and never revokes anything itself;
 *  - it applies tokens the app rotated on its own (an `auth.tokens` that
 *    answers no question of ours);
 *  - it is how the embedded shell hands navigation the app owns back to it
 *    (`navigate`, `back`).
 *
 * With no handshake (an ordinary browser tab, RunHQ desktop) nothing is
 * installed and the page behaves exactly as it always has.
 *
 * Relation to `nativeBridge.ts`: that is the older `window.runhq` RPC for
 * native SERVICES (pickers, biometrics), keyed on `ReactNativeWebView` alone.
 * This is the session and the shell, keyed on the nonce'd handshake. Both
 * share the one `ReactNativeWebView.postMessage` channel; their messages never
 * collide (`runhq:request` vs `runhq-host`), so each ignores the other's.
 */
import {
  applySessionAuthorityTokens,
  configureSessionAuthority,
  encodeHostMessage,
  isAppPath,
  parseHostToEmbed,
  readHostHandshake,
  userAgentClaimsAppHost,
  type EmbedToHost,
  type HostHandshake,
  type SessionAuthorityRefreshResult,
} from '@runhq/ui';
import { setTheme } from './theme';

/** How long a refresh waits for the app's answer before it counts as transient. */
export const HOST_REFRESH_TIMEOUT_MS = 15_000;

export interface AppHost {
  readonly handshake: HostHandshake;
  /**
   * Leave the embedded surface for a place the app owns, named by a path in
   * the web's URL space (the app resolves it). A path that is not a plain
   * same-origin app path is refused.
   */
  navigate(path: string): void;
  /** The web's own "back" at its root: the app pops its screen. */
  back(): void;
  /**
   * Open the app's navigation drawer (servers, projects, home) — the embedded
   * bar's menu button. The app shows no header of its own on embedded
   * screens, so this is the page's one way to the app's navigation.
   */
  openDrawer(): void;
  /**
   * End the session: the app revokes and shows its own sign-in. Sent at most
   * once per ended session — a `signed_out` answer from the app already
   * counts — so the several paths that end up here (logout, an
   * unauthenticated route) never repeat it.
   */
  signOut(): void;
  /**
   * This page has no session (`auth.missing`): the app starts it over. Not a
   * sign-out — says nothing after the session already ended here (a sign-out
   * or the app's own "signed out"), and at most once per page.
   */
  reportMissingSession(): void;
  /** Detach from the page and hand the session back to the auth store (tests). */
  dispose(): void;
}

/** The page's `window`, narrowed to what the protocol touches. */
type HostWindow = Pick<Window, 'addEventListener' | 'removeEventListener'> & {
  document: Pick<Document, 'addEventListener' | 'removeEventListener'>;
  ReactNativeWebView?: { postMessage(payload: string): void };
};

let _installed: AppHost | null = null;

/** The app host this page runs in — null in an ordinary browser tab. */
export function appHost(): AppHost | null {
  return _installed;
}

/** Whether this page runs inside the RunHQ app. */
export function isEmbeddedInApp(): boolean {
  return _installed !== null;
}

function newRequestId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  return `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** How long a page whose user agent claims the app waits for the handshake. */
export const HOST_HANDSHAKE_WAIT_MS = 3_000;
const HOST_HANDSHAKE_POLL_MS = 20;

/**
 * Install the app host, waiting for a late handshake when the page was told to
 * expect one. This is what boot calls, and it must settle BEFORE
 * `bootstrapAuth()` and the first render.
 *
 * Why wait: Android's WebView runs the app's injected script from
 * `onPageStarted` (`evaluateJavascript`), which can land AFTER this bundle has
 * started — so at that moment there is no handshake yet, AND the access token
 * the same script writes into storage is not there either. Booting then would
 * run as an ordinary signed-out tab: the web sign-in page inside the app. The
 * app also puts `RunHQApp/1` in the user agent, which is in place before the
 * first script on every platform, so a page whose user agent says so polls for
 * the handshake (up to `timeoutMs`) and only then decides. The user agent is
 * no credential — any page can claim it — so all it ever buys is the wait; a
 * handshake that never comes leaves an ordinary tab. Trust is the nonce.
 */
export async function awaitAppHost(
  win: HostWindow & { navigator?: Pick<Navigator, 'userAgent'> } = window as unknown as HostWindow & { navigator: Navigator },
  opts: { timeoutMs?: number; intervalMs?: number; refreshTimeoutMs?: number } = {},
): Promise<AppHost | null> {
  const now = installAppHost(win, opts);
  if (now || !userAgentClaimsAppHost(win.navigator?.userAgent)) return now;
  const timeoutMs = opts.timeoutMs ?? HOST_HANDSHAKE_WAIT_MS;
  const intervalMs = opts.intervalMs ?? HOST_HANDSHAKE_POLL_MS;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    const host = installAppHost(win, opts);
    if (host) return host;
  }
  // eslint-disable-next-line no-console
  console.warn('[appHost] the user agent names the RunHQ app but no handshake arrived; running as a browser tab');
  return null;
}

/**
 * Become the app's embedded page if the handshake is there NOW. Boot goes
 * through `awaitAppHost`, which also covers a handshake that lands late.
 * Returns null (and installs nothing) without a valid handshake.
 */
export function installAppHost(
  win: HostWindow = window as unknown as HostWindow,
  opts: { refreshTimeoutMs?: number } = {},
): AppHost | null {
  if (_installed) return _installed;
  const handshake = readHostHandshake(win);
  if (!handshake) return null;
  const { nonce } = handshake;
  const refreshTimeoutMs = opts.refreshTimeoutMs ?? HOST_REFRESH_TIMEOUT_MS;

  const send = (message: EmbedToHost): void => {
    const bridge = win.ReactNativeWebView;
    if (!bridge) throw new Error('[appHost] no ReactNativeWebView bridge on this page');
    bridge.postMessage(encodeHostMessage(message, nonce));
  };

  /** Refreshes waiting for the app's answer, by request id. */
  const pending = new Map<string, { settle: (r: SessionAuthorityRefreshResult) => void }>();
  /** The session is over as far as the app is concerned — don't tell it again. */
  let sessionEnded = false;

  const refresh = (): Promise<SessionAuthorityRefreshResult> =>
    new Promise((resolve, reject) => {
      const id = newRequestId();
      const timer = setTimeout(() => {
        pending.delete(id);
        // eslint-disable-next-line no-console
        console.warn('[appHost] the app did not answer a token refresh in time');
        resolve('transient');
      }, refreshTimeoutMs);
      pending.set(id, {
        settle: (r) => { clearTimeout(timer); pending.delete(id); resolve(r); },
      });
      try {
        send({ type: 'auth.refresh', id });
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });

  /** Fire-and-forget messages: nothing on the page can do better than log a missing bridge. */
  const tell = (message: EmbedToHost): void => {
    try {
      send(message);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(`[appHost] could not send ${message.type} to the app:`, err);
    }
  };

  const signOut = (): void => {
    if (sessionEnded) return;
    sessionEnded = true;
    tell({ type: 'auth.signOut' });
  };

  let missingReported = false;
  const reportMissingSession = (): void => {
    if (sessionEnded || missingReported) return;
    missingReported = true;
    tell({ type: 'auth.missing' });
  };

  // The app's messages arrive as `message` events: on `window` from
  // WKWebView, on `document` from Android's WebView — and an event can reach
  // both, so each is handled once. Every one is checked against the nonce:
  // any frame on the page (a preview iframe, a remote browser) can post here.
  let lastEvent: Event | null = null;
  const onMessage = (event: Event): void => {
    if (event === lastEvent) return;
    lastEvent = event;
    const message = parseHostToEmbed((event as MessageEvent).data, nonce);
    if (!message) return;
    if (message.type === 'theme') {
      // The app's theme: the page draws what the app around it draws.
      setTheme(message.theme);
      return;
    }
    if (message.type === 'auth.refreshFailed') {
      if (message.reason === 'signed_out') sessionEnded = true;
      pending.get(message.id)?.settle(message.reason);
      return;
    }
    // auth.tokens
    const token = { accessToken: message.accessToken, expiresAt: message.expiresAt };
    const waiting = message.id !== undefined ? pending.get(message.id) : undefined;
    if (waiting) {
      waiting.settle(token);
      return;
    }
    // A rotation the app made on its own — or the answer to a refresh that
    // already timed out, which is just as fresh. The store ignores it when
    // this page has no session (signed out meanwhile).
    void applySessionAuthorityTokens(token);
  };
  win.addEventListener('message', onMessage);
  win.document.addEventListener('message', onMessage);

  configureSessionAuthority({ refresh, signOut });

  const host: AppHost = {
    handshake,
    navigate: (path) => {
      if (!isAppPath(path)) {
        // eslint-disable-next-line no-console
        console.warn('[appHost] refused to hand the app a path that is not an app path:', path);
        return;
      }
      tell({ type: 'navigate', path });
    },
    back: () => tell({ type: 'back' }),
    openDrawer: () => tell({ type: 'drawer.open' }),
    signOut,
    reportMissingSession,
    dispose: () => {
      win.removeEventListener('message', onMessage);
      win.document.removeEventListener('message', onMessage);
      for (const waiting of [...pending.values()]) waiting.settle('transient');
      configureSessionAuthority(null);
      if (_installed === host) _installed = null;
    },
  };
  _installed = host;
  return host;
}
