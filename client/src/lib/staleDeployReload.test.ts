// @vitest-environment jsdom
//
// A page whose deploy was replaced under it: every code-split import from
// then on fetches a chunk that no longer exists. The only recovery is a
// reload, and this decides when the page does that by itself.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { installStaleDeployReload, STALE_DEPLOY_RELOAD_KEY } from './staleDeployReload';

function preloadError(message = 'Failed to fetch dynamically imported module: /assets/CodeEditorLazyEntry-CJd3VB4r.js') {
  const e = new Event('vite:preloadError', { cancelable: true }) as VitePreloadErrorEvent;
  e.payload = new TypeError(message);
  window.dispatchEvent(e);
  return e;
}

/** Lets the repair-then-reload chain settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
    removeItem: (k: string) => { map.delete(k); },
    map,
  };
}

const noRepair = async () => [];

describe('installStaleDeployReload', () => {
  let uninstall: (() => void) | null = null;
  beforeEach(() => { uninstall?.(); uninstall = null; });

  it('reloads the page once when a chunk fails to load, remembering which build it reloaded for', async () => {
    const reload = vi.fn();
    const storage = memoryStorage();
    uninstall = installStaleDeployReload({ repair: noRepair, reload, storage, buildId: 'https://app/assets/index-AAAA.js' });

    const e = preloadError();
    await settle();

    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.map.get(STALE_DEPLOY_RELOAD_KEY)).toBe('https://app/assets/index-AAAA.js');
    // The import still rejects: the error boundary shows its screen until the
    // reload lands (or, if the user keeps the page, as the fallback).
    expect(e.defaultPrevented).toBe(false);
  });

  it('does NOT reload again when the SAME build fails after the reload — that is not a replaced deploy', async () => {
    // Offline, or a genuinely broken deploy: reloading would loop forever
    // (a route-level chunk fails at boot → reload → fails at boot → …).
    const reload = vi.fn();
    const storage = memoryStorage({ [STALE_DEPLOY_RELOAD_KEY]: 'https://app/assets/index-AAAA.js' });
    uninstall = installStaleDeployReload({ repair: noRepair, reload, storage, buildId: 'https://app/assets/index-AAAA.js' });

    preloadError();
    preloadError();
    await settle();

    expect(reload).not.toHaveBeenCalled();
  });

  it('reloads for a NEW build even though an older build once reloaded in this tab', async () => {
    // Two deploys in one tab's life: the first reload picked up build BBBB,
    // then BBBB was replaced too.
    const reload = vi.fn();
    const storage = memoryStorage({ [STALE_DEPLOY_RELOAD_KEY]: 'https://app/assets/index-AAAA.js' });
    uninstall = installStaleDeployReload({ repair: noRepair, reload, storage, buildId: 'https://app/assets/index-BBBB.js' });

    preloadError();
    await settle();

    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.map.get(STALE_DEPLOY_RELOAD_KEY)).toBe('https://app/assets/index-BBBB.js');
  });

  it('never reloads without storage — nothing could stop a loop', async () => {
    const reload = vi.fn();
    uninstall = installStaleDeployReload({ repair: noRepair, reload, storage: null, buildId: 'https://app/assets/index-AAAA.js' });
    preloadError();
    await settle();
    expect(reload).not.toHaveBeenCalled();
  });

  it('treats storage that throws (blocked site data) as no storage', async () => {
    const reload = vi.fn();
    const storage = {
      getItem: () => { throw new DOMException('blocked', 'SecurityError'); },
      setItem: () => { throw new DOMException('blocked', 'SecurityError'); },
      removeItem: () => {},
    };
    uninstall = installStaleDeployReload({ repair: noRepair, reload, storage, buildId: 'https://app/assets/index-AAAA.js' });
    expect(() => preloadError()).not.toThrow();
    await settle();
    expect(reload).not.toHaveBeenCalled();
  });

  it('stops listening once uninstalled', async () => {
    const reload = vi.fn();
    const storage = memoryStorage();
    const off = installStaleDeployReload({ repair: noRepair, reload, storage, buildId: 'https://app/assets/index-AAAA.js' });
    off();
    preloadError();
    await settle();
    expect(reload).not.toHaveBeenCalled();
  });

  it('remembers in sessionStorage by default — the tab’s memory across its own reload', async () => {
    const reload = vi.fn();
    sessionStorage.removeItem(STALE_DEPLOY_RELOAD_KEY);
    uninstall = installStaleDeployReload({ repair: noRepair, reload, buildId: 'https://app/assets/index-AAAA.js' });
    preloadError();
    await settle();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(STALE_DEPLOY_RELOAD_KEY)).toBe('https://app/assets/index-AAAA.js');
    sessionStorage.removeItem(STALE_DEPLOY_RELOAD_KEY);
  });

  it('repairs the browser cache before reloading, given the build file the error names', async () => {
    const order: string[] = [];
    let finishRepair: () => void = () => {};
    const repair = vi.fn((urls: string[]) => {
      order.push(`repair ${urls.join(',')}`);
      return new Promise<void>((resolve) => { finishRepair = resolve; });
    });
    const reload = vi.fn(() => { order.push('reload'); });
    uninstall = installStaleDeployReload({ repair, reload, storage: memoryStorage(), buildId: 'https://app/assets/index-AAAA.js' });

    preloadError(`Failed to fetch dynamically imported module: ${location.origin}/assets/ServerPage-CsyCytpA.js`);
    await settle();
    // The reload waits: reloading before the cache is fixed loads the same wrong copy.
    expect(reload).not.toHaveBeenCalled();

    finishRepair();
    await settle();
    expect(order).toEqual([`repair ${location.origin}/assets/ServerPage-CsyCytpA.js`, 'reload']);
  });

  it('still reloads when the repair fails', async () => {
    const reload = vi.fn();
    uninstall = installStaleDeployReload({
      repair: () => Promise.reject(new Error('offline')),
      reload,
      storage: memoryStorage(),
      buildId: 'https://app/assets/index-AAAA.js',
    });
    preloadError();
    await settle();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
