import { describe, it, expect, vi, beforeEach } from 'vitest';
import { configurePlatform } from '../platform';

vi.mock('../stores/authStore', () => ({
  useAuthStore: { getState: () => ({ token: 'test-token', user: { id: 'u1' } }) },
}));

// serverApi.ts's `apiUrl()` reads `platform().env` on every call — required
// even for a mocked fetch, since it throws ("Platform not configured") before
// fetch is ever reached. Same pattern as
// src/stores/projectStore.projectVisits.test.ts; the try/catch guards against
// double-configuration if another test module in the same run already did it.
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

describe('migrateHost', () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it('returns the structured error and code on 409', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false, status: 409,
      json: () => Promise.resolve({ error: 'A migration is already in progress.', code: 'already_migrating' }),
    }) as unknown as typeof fetch;

    const res = await cloud().migrateHost('ws_1');

    expect(res.success).toBe(false);
    expect(res.code).toBe('already_migrating');
    expect(res.error).toBe('A migration is already in progress.');
  });

  it('never returns a raw JSON string as the error message', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false, status: 400,
      json: () => Promise.resolve({ error: 'Only cloud servers can be migrated.' }),
    }) as unknown as typeof fetch;

    const res = await cloud().migrateHost('ws_1');

    expect(res.error).toBe('Only cloud servers can be migrated.');
    expect(res.error).not.toContain('{');
  });

  // The original bug: restartMachine returned `await res.text()`, so the UI
  // rendered the literal string `{"error":"Failed to restart server"}`.
  it('restartMachine surfaces the parsed error and code, not the raw body', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false, status: 409,
      json: () => Promise.resolve({ error: 'Host is out of capacity.', code: 'host_capacity' }),
    }) as unknown as typeof fetch;

    const res = await cloud().restartMachine('ws_1');

    expect(res.error).toBe('Host is out of capacity.');
    expect(res.code).toBe('host_capacity');
    expect(res.error).not.toContain('{');
  });
});
