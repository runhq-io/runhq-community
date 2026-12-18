import type { PlatformAdapters, Env } from './index';
import type { RunhqDesktopBridge } from './desktopBridge';

/**
 * Platform adapter for RunHQ desktop (apps/desktop, Electron). Every service
 * goes through the preload's `window.runhqDesktop` bridge to the main process:
 * storage is a JSON file in the app's data directory, and secure storage is
 * sealed with the OS keychain (Electron `safeStorage`). `isSecure` reports what
 * main actually has: false on a Linux machine with no keyring, where main keeps
 * the session in its memory only (signed in for this run, never on disk).
 */
export async function createElectronPlatform(env: Env, bridge: RunhqDesktopBridge): Promise<PlatformAdapters> {
  const isSecure = await bridge.secureStorage.isSecure();
  return {
    storage: bridge.storage,
    secureStorage: {
      isSecure,
      get: (key) => bridge.secureStorage.get(key),
      set: (key, value) => bridge.secureStorage.set(key, value),
      remove: (key) => bridge.secureStorage.remove(key),
    },
    env,
    navigator: {
      open: (url: string) => bridge.openExternal(url),
      currentUrl: () => window.location.href,
      origin: () => window.location.origin,
    },
    timing: {
      now: () => Date.now(),
      scheduleFrame: (cb: () => void) => {
        const id = requestAnimationFrame(cb);
        return { cancel: () => cancelAnimationFrame(id) };
      },
    },
  };
}
