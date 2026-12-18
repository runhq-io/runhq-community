import type { PlatformAdapters, Env } from './index';

export function createWebPlatform(env: Env): PlatformAdapters {
  const storage = {
    async get(key: string) { return localStorage.getItem(key); },
    async set(key: string, value: string) { localStorage.setItem(key, value); },
    async remove(key: string) { localStorage.removeItem(key); },
  };

  return {
    storage,
    // The browser has no OS-backed secure storage — this is localStorage, which
    // is XSS-readable. Report isSecure: false honestly so callers can make
    // storage decisions on fact, not on a flag that claimed otherwise. (Mobile
    // uses real Keychain/Keystore and reports true.) The refresh token living
    // here is the same exposure the pre-migration session token already had;
    // the long-term fix is a BFF / HttpOnly-cookie refresh.
    secureStorage: { isSecure: false, ...storage },
    env,
    navigator: {
      async open(url: string) { window.open(url); },
      currentUrl: () => window.location.href,
      origin: () => window.location.origin,
    },
    timing: {
      now: () => Date.now(),
      scheduleFrame: (cb) => {
        const id = requestAnimationFrame(cb);
        return { cancel: () => cancelAnimationFrame(id) };
      },
    },
  };
}
