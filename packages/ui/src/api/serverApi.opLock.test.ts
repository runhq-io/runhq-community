import { describe, it, expect, vi, beforeEach } from 'vitest';
import { configurePlatform } from '../platform';

vi.mock('../stores/authStore', () => ({
  useAuthStore: { getState: () => ({ token: 'test-token', user: { id: 'u1' } }) },
}));

// serverApi.ts's `apiUrl()` reads `platform().env` on every call — required
// even for a mocked fetch, since it throws ("Platform not configured") before
// fetch is ever reached. Same pattern as serverApi.hostMigration.test.ts.
try {
  configurePlatform({
    storage: { get: async () => null, set: async () => {}, remove: async () => {} },
    secureStorage: { get: async () => null, set: async () => {}, remove: async () => {}, isSecure: true },
    env: { apiUrl: '', consoleUrl: '', isDev: true },
    navigator: { open: async () => {}, currentUrl: () => '', origin: () => '' },
    timing: { now: () => 0, scheduleFrame: () => ({ cancel: () => {} }) },
  } as any);
} catch {
  // Already configured by an earlier import in this module graph.
}

import { initServerApi } from './serverApi';

function cloud() {
  return (initServerApi() as unknown as { cloud: Record<string, (...a: unknown[]) => Promise<any>> }).cloud;
}

describe('server_busy op-lock error surfacing', () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it('restartMachine surfaces server_busy and the human-readable reason', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false, status: 409,
      json: () => Promise.resolve({
        error: 'Another operation (host_migration) is in progress on this server. Please try again once it completes.',
        code: 'server_busy',
      }),
    }) as unknown as typeof fetch;

    const res = await cloud().restartMachine('ws_1');

    expect(res.success).toBe(false);
    expect(res.code).toBe('server_busy');
    expect(res.error).toContain('host_migration');
    expect(res.error).not.toContain('{');   // never the raw JSON body
  });

  it('rebuildMachine surfaces server_busy and code', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false, status: 409,
      json: () => Promise.resolve({
        error: 'Another operation (change_tier) is in progress on this server. Please try again once it completes.',
        code: 'server_busy',
      }),
    }) as unknown as typeof fetch;

    const res = await cloud().rebuildMachine('ws_1');

    expect(res.success).toBe(false);
    expect(res.code).toBe('server_busy');
    expect(res.error).toContain('change_tier');
    expect(res.error).not.toContain('{');
  });

  it('deleteServer surfaces server_busy and code', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false, status: 409,
      json: () => Promise.resolve({
        error: 'Another operation (host_migration) is in progress on this server. Please try again once it completes.',
        code: 'server_busy',
      }),
    }) as unknown as typeof fetch;

    const res = await cloud().deleteServer('ws_1', 'my-workspace');

    expect(res.success).toBe(false);
    expect(res.code).toBe('server_busy');
    expect(res.error).toContain('host_migration');
    expect(res.error).not.toContain('{');
  });

  it('changeRegion surfaces server_busy and code', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false, status: 409,
      json: () => Promise.resolve({
        error: 'Another operation (rebuild) is in progress on this server. Please try again once it completes.',
        code: 'server_busy',
      }),
    }) as unknown as typeof fetch;

    const res = await cloud().changeRegion('ws_1', 'iad');

    expect(res.success).toBe(false);
    expect(res.code).toBe('server_busy');
    expect(res.error).toContain('rebuild');
    expect(res.error).not.toContain('{');
  });

  it('changeTier surfaces server_busy and code', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false, status: 409,
      json: () => Promise.resolve({
        error: 'Another operation (restart) is in progress on this server. Please try again once it completes.',
        code: 'server_busy',
      }),
    }) as unknown as typeof fetch;

    const res = await cloud().changeTier('ws_1', 'pro');

    expect(res.success).toBe(false);
    expect(res.code).toBe('server_busy');
    expect(res.error).toContain('restart');
    expect(res.error).not.toContain('{');
  });
});
