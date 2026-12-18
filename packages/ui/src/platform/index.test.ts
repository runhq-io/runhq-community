import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { PlatformAdapters } from './index';

const makeStub = (): PlatformAdapters => ({
  storage: { get: async () => null, set: async () => {}, remove: async () => {} },
  secureStorage: { isSecure: true, get: async () => null, set: async () => {}, remove: async () => {} },
  env: { apiUrl: 'http://test', consoleUrl: 'http://test', isDev: true },
  navigator: { open: async () => {}, currentUrl: () => '', origin: () => '' },
  timing: { now: () => 0, scheduleFrame: () => ({ cancel: () => {} }) },
});

describe('platform', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('throws when accessed before configure', async () => {
    const { platform } = await import('./index');
    expect(() => platform()).toThrow(/not configured/);
  });

  it('returns the configured adapters', async () => {
    const { configurePlatform, platform } = await import('./index');
    const stub = makeStub();
    configurePlatform(stub);
    expect(platform()).toBe(stub);
  });

  it('refuses double-configure', async () => {
    const { configurePlatform } = await import('./index');
    configurePlatform(makeStub());
    expect(() => configurePlatform(makeStub())).toThrow(/already configured/);
  });
});
