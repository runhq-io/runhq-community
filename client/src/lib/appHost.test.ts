// @vitest-environment jsdom
//
// The embedded page's half of the host protocol,
// end to end through the real auth store: refreshes become `auth.refresh`
// questions answered by the app, sign-out becomes `auth.signOut`, and only
// messages carrying the page's nonce are believed.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HOST_GLOBAL,
  encodeHostMessage,
  hasSessionAuthority,
  parseEmbedToHost,
  useAuthStore,
  type HostToEmbed,
} from '@runhq/ui';
import { appHost, awaitAppHost, installAppHost, isEmbeddedInApp, type AppHost } from './appHost';

const NONCE = 'a'.repeat(43);
const posted: string[] = [];
let host: AppHost | null = null;

beforeAll(async () => {
  const { configurePlatform } = await import('@runhq/ui');
  const storage = {
    get: async (k: string) => localStorage.getItem(k),
    set: async (k: string, v: string) => { localStorage.setItem(k, v); },
    remove: async (k: string) => { localStorage.removeItem(k); },
  };
  try {
    configurePlatform({
      storage,
      secureStorage: { ...storage, isSecure: false },
      env: { apiUrl: '', consoleUrl: 'https://console.example.test', isDev: true },
      navigator: { open: async () => {}, currentUrl: () => '', origin: () => '' },
      timing: { now: () => 0, scheduleFrame: () => ({ cancel: () => {} }) },
    } as never);
  } catch {
    // Already configured by an earlier import in this module graph.
  }
});

function handshake(nonce = NONCE): void {
  Object.defineProperty(window, HOST_GLOBAL, { value: { protocol: 1, nonce, platform: 'android' }, configurable: true });
  (window as unknown as { ReactNativeWebView: unknown }).ReactNativeWebView = { postMessage: (m: string) => { posted.push(m); } };
}

/** What the page sent the app, decoded (null = not a valid protocol message). */
function sent() {
  return posted.map((m) => parseEmbedToHost(m, NONCE));
}

/** The app answering, as react-native-webview delivers it. */
function fromHost(message: HostToEmbed, opts: { nonce?: string; target?: 'window' | 'document' } = {}): void {
  const event = new MessageEvent('message', { data: encodeHostMessage(message, opts.nonce ?? NONCE) });
  (opts.target === 'document' ? document : window).dispatchEvent(event);
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function signedIn(): void {
  localStorage.setItem('oauth_access_token', 'access-1');
  localStorage.setItem('oauth_access_expires_at', String(Date.now() + 10 * 60_000));
  useAuthStore.setState({
    user: { id: 'u1', email: 'a@b.c', name: 'A' } as never, token: 'access-1', refreshToken: null,
    accessTokenExpiresAt: Date.now() + 10 * 60_000, isAuthenticated: true, isLoading: false,
    connectionError: false, _refreshInFlight: null, sessionId: null, sessionSuperseded: false,
  });
}

beforeEach(() => {
  posted.length = 0;
  localStorage.clear();
  global.fetch = vi.fn(async () => new Response('{}', { status: 200 })) as never;
});

afterEach(() => {
  host?.dispose();
  host = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (window as unknown as Record<string, unknown>)[HOST_GLOBAL];
  delete (window as unknown as Record<string, unknown>).ReactNativeWebView;
});

describe('installAppHost', () => {
  it('installs nothing in an ordinary browser tab', () => {
    expect(installAppHost()).toBeNull();
    expect(isEmbeddedInApp()).toBe(false);
    expect(hasSessionAuthority()).toBe(false);
  });

  it('installs nothing for a malformed handshake (short nonce)', () => {
    handshake('short');
    expect(installAppHost()).toBeNull();
    expect(hasSessionAuthority()).toBe(false);
  });

  it('with a handshake, becomes the app host and the session authority', () => {
    handshake();
    host = installAppHost();
    expect(host).not.toBeNull();
    expect(appHost()).toBe(host);
    expect(hasSessionAuthority()).toBe(true);
  });
});

describe('awaitAppHost — a handshake that lands after the page started (Android)', () => {
  const APP_UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126 Mobile Safari/537.36 RunHQApp/1';
  let ua: string;
  beforeEach(() => {
    ua = navigator.userAgent;
    vi.spyOn(navigator, 'userAgent', 'get').mockImplementation(() => ua);
  });

  it('a plain browser tab settles at once, as a tab', async () => {
    vi.useFakeTimers();
    const pending = awaitAppHost();
    await vi.advanceTimersByTimeAsync(0);
    expect(await pending).toBeNull();
  });

  it('a user agent naming the app waits — and the late handshake gives the session authority', async () => {
    ua = APP_UA;
    vi.useFakeTimers();
    let settled = false;
    const pending = awaitAppHost(undefined, { timeoutMs: 3_000, intervalMs: 20 }).then((h) => { settled = true; return h; });
    await vi.advanceTimersByTimeAsync(200);
    expect(settled).toBe(false);
    expect(hasSessionAuthority()).toBe(false);

    // The injected script runs now: handshake + access token in storage.
    handshake();
    localStorage.setItem('oauth_access_token', 'late-access');
    localStorage.setItem('oauth_access_expires_at', String(Date.now() + 10 * 60_000));
    await vi.advanceTimersByTimeAsync(40);

    host = await pending;
    expect(host).not.toBeNull();
    expect(hasSessionAuthority()).toBe(true);
  });

  it('a user agent naming the app but no handshake within the budget: an ordinary tab', async () => {
    ua = APP_UA;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    const pending = awaitAppHost(undefined, { timeoutMs: 3_000, intervalMs: 20 });
    await vi.advanceTimersByTimeAsync(3_100);
    expect(await pending).toBeNull();
    expect(hasSessionAuthority()).toBe(false);
  });

  it('a handshake already there needs no wait', async () => {
    ua = APP_UA;
    handshake();
    host = await awaitAppHost();
    expect(host).not.toBeNull();
  });
});

describe('refresh through the app', () => {
  beforeEach(() => {
    handshake();
    host = installAppHost(undefined, { refreshTimeoutMs: 15_000 });
    signedIn();
  });

  it('asks with auth.refresh and adopts the matching auth.tokens answer', async () => {
    const pending = useAuthStore.getState().refresh();
    await flush();
    const [ask] = sent();
    expect(ask).toMatchObject({ type: 'auth.refresh' });
    const id = (ask as { id: string }).id;

    const expiresAt = Date.now() + 900_000;
    fromHost({ type: 'auth.tokens', id, accessToken: 'access-2', expiresAt });

    expect(await pending).toBe('ok');
    expect(useAuthStore.getState().token).toBe('access-2');
    expect(localStorage.getItem('oauth_access_token')).toBe('access-2');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('hears answers dispatched on document (Android)', async () => {
    const pending = useAuthStore.getState().refresh();
    await flush();
    const id = (sent()[0] as { id: string }).id;
    fromHost({ type: 'auth.tokens', id, accessToken: 'access-2', expiresAt: Date.now() + 900_000 }, { target: 'document' });
    expect(await pending).toBe('ok');
  });

  it('coalesces concurrent refreshes into ONE auth.refresh', async () => {
    const calls = [useAuthStore.getState().refresh(), useAuthStore.getState().refresh()];
    await flush();
    expect(sent()).toHaveLength(1);
    fromHost({ type: 'auth.tokens', id: (sent()[0] as { id: string }).id, accessToken: 'access-2', expiresAt: Date.now() + 900_000 });
    expect(await Promise.all(calls)).toEqual(['ok', 'ok']);
  });

  it("auth.refreshFailed 'transient' keeps the session", async () => {
    const pending = useAuthStore.getState().refresh();
    await flush();
    fromHost({ type: 'auth.refreshFailed', id: (sent()[0] as { id: string }).id, reason: 'transient' });
    expect(await pending).toBe('transient');
    expect(useAuthStore.getState().token).toBe('access-1');
  });

  it("auth.refreshFailed 'signed_out' is 'invalid' — and the logout that follows does not echo auth.signOut", async () => {
    const pending = useAuthStore.getState().refresh();
    await flush();
    fromHost({ type: 'auth.refreshFailed', id: (sent()[0] as { id: string }).id, reason: 'signed_out' });
    expect(await pending).toBe('invalid');

    await useAuthStore.getState().logout({ skipRevoke: true });
    expect(useAuthStore.getState().token).toBeNull();
    expect(sent().map((m) => m?.type)).toEqual(['auth.refresh']);
    expect(global.fetch).not.toHaveBeenCalled();
    // …nor does the sign-in gate's "no session here": the app ended it.
    host!.reportMissingSession();
    expect(sent().map((m) => m?.type)).toEqual(['auth.refresh']);
  });

  it("draws the app's theme when the app switches it", async () => {
    const { readTheme } = await import('./theme');
    fromHost({ type: 'theme', theme: 'sand' });
    expect(readTheme()).toBe('sand');
    expect(document.documentElement.classList.contains('theme-sand')).toBe(true);
    fromHost({ type: 'theme', theme: 'dark' });
    expect(readTheme()).toBe('dark');
    expect(sent()).toEqual([]);
  });

  it('reportMissingSession tells the app once — the page lost its session, not a sign-out', () => {
    host!.reportMissingSession();
    host!.reportMissingSession();
    expect(sent()).toEqual([{ type: 'auth.missing' }]);
  });

  it('an unanswered refresh times out as transient', async () => {
    vi.useFakeTimers();
    const pending = useAuthStore.getState().refresh();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await pending).toBe('transient');
    expect(useAuthStore.getState().token).toBe('access-1');
    expect(useAuthStore.getState()._refreshInFlight).toBeNull();
  });

  it('IGNORES a forged answer (wrong nonce) — the refresh still waits for the real one', async () => {
    const pending = useAuthStore.getState().refresh();
    await flush();
    const id = (sent()[0] as { id: string }).id;

    fromHost({ type: 'auth.tokens', id, accessToken: 'forged', expiresAt: Date.now() + 900_000 }, { nonce: 'b'.repeat(43) });
    window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ kind: 'runhq-host', v: 1, type: 'auth.tokens', id, accessToken: 'forged', expiresAt: 1 }) }));
    await flush();
    expect(useAuthStore.getState().token).toBe('access-1');

    fromHost({ type: 'auth.tokens', id, accessToken: 'real', expiresAt: Date.now() + 900_000 });
    expect(await pending).toBe('ok');
    expect(useAuthStore.getState().token).toBe('real');
  });
});

describe('tokens the app pushes on its own', () => {
  beforeEach(() => {
    handshake();
    host = installAppHost();
    signedIn();
  });

  it('an auth.tokens with no id updates the store and storage', async () => {
    const expiresAt = Date.now() + 900_000;
    fromHost({ type: 'auth.tokens', accessToken: 'pushed', expiresAt });
    await flush();
    expect(useAuthStore.getState()).toMatchObject({ token: 'pushed', accessTokenExpiresAt: expiresAt });
    expect(localStorage.getItem('oauth_access_token')).toBe('pushed');
  });

  it('a forged push (wrong nonce) is ignored', async () => {
    fromHost({ type: 'auth.tokens', accessToken: 'forged', expiresAt: Date.now() + 900_000 }, { nonce: 'c'.repeat(43) });
    await flush();
    expect(useAuthStore.getState().token).toBe('access-1');
  });
});

describe('sign-out and navigation', () => {
  beforeEach(() => {
    handshake();
    host = installAppHost();
    signedIn();
  });

  it('logout() sends auth.signOut once, clears the page, and revokes nothing', async () => {
    await useAuthStore.getState().logout();
    host!.signOut(); // e.g. the sign-in gate, after the store already signed out
    expect(sent()).toEqual([{ type: 'auth.signOut' }]);
    expect(useAuthStore.getState().token).toBeNull();
    expect(localStorage.getItem('oauth_access_token')).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('navigate, back and drawer.open reach the app; a path that is not an app path does not', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    host!.navigate('/settings');
    host!.navigate('//evil.example/x');
    host!.back();
    host!.openDrawer();
    expect(sent()).toEqual([{ type: 'navigate', path: '/settings' }, { type: 'back' }, { type: 'drawer.open' }]);
  });
});
