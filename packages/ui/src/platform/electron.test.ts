import { describe, expect, it, vi } from 'vitest';
import { createElectronPlatform } from './electron';
import type { RunhqDesktopBridge } from './desktopBridge';

function fakeBridge(secure: boolean): RunhqDesktopBridge {
  const plain = new Map<string, string>();
  const sealed = new Map<string, string>();
  return {
    kind: 'electron',
    storage: {
      get: async (k) => plain.get(k) ?? null,
      set: async (k, v) => { plain.set(k, v); },
      remove: async (k) => { plain.delete(k); },
    },
    secureStorage: {
      isSecure: async () => secure,
      get: async (k) => sealed.get(k) ?? null,
      set: async (k, v) => { sealed.set(k, v); },
      remove: async (k) => { sealed.delete(k); },
    },
    openExternal: vi.fn(async () => {}),
    notifications: { permission: async () => 'granted', show: async () => {}, onAction: () => () => {} },
    updater: { check: async () => ({ available: false }), downloadAndInstall: async () => {}, relaunch: async () => {}, onCheckRequested: () => () => {} },
    appInfo: async () => ({ version: '0', platform: 'linux', arch: 'x64' }),
    links: { onOpen: () => () => {} },
    window: { setTitleBarColors: async () => {} },
    servers: { show: async () => {}, isForeground: async () => true, onForegroundChange: () => () => {}, onCycle: () => () => {}, closeOthers: async () => {}, shellReady: async () => {}, onPending: () => () => {} },
    auth: { browserSignInAvailable: async () => false, signInWithBrowser: async () => ({ ok: false as const, reason: 'test' }) },
    browser: { open: async () => {}, beginEnroll: async () => null, completeEnroll: async () => {}, unenroll: async () => {}, enrollments: async () => [], requests: async () => [], openRequest: async () => {}, setAccessToken: async () => {} },
  };
}

const env = { apiUrl: 'https://api', consoleUrl: 'https://console', isDev: false };

describe('createElectronPlatform', () => {
  it('keeps plain and secure storage apart, through the bridge', async () => {
    const p = await createElectronPlatform(env, fakeBridge(true));
    await p.storage.set('a', '1');
    await p.secureStorage.set('a', 'secret');
    expect(await p.storage.get('a')).toBe('1');
    expect(await p.secureStorage.get('a')).toBe('secret');
    await p.secureStorage.remove('a');
    expect(await p.secureStorage.get('a')).toBeNull();
  });

  it('reports secure storage as main reports it', async () => {
    expect((await createElectronPlatform(env, fakeBridge(true))).secureStorage.isSecure).toBe(true);
    expect((await createElectronPlatform(env, fakeBridge(false))).secureStorage.isSecure).toBe(false);
  });

  it('opens links through main, which only lets http(s) out', async () => {
    const bridge = fakeBridge(true);
    const p = await createElectronPlatform(env, bridge);
    await p.navigator.open('https://example.com');
    expect(bridge.openExternal).toHaveBeenCalledWith('https://example.com');
  });
});
