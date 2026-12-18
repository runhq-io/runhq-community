/**
 * `cloud.reportUnreachable` — the bridge between BE's auto-heal decision and
 * the autoHealStore. BE answers a credit refusal with
 * `402 { action: 'credit_suspended', graceEndedAt }`; the bridge must carry
 * BOTH through, or the store cannot tell the user why the workspace will not
 * come back, or since when.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { configurePlatform } from '../platform';

vi.mock('../stores/authStore', () => ({
  useAuthStore: { getState: () => ({ token: 'test-token', user: { id: 'u1' } }) },
}));

// serverApi.ts's `apiUrl()` reads `platform().env` on every call — required
// even for a mocked fetch. Same pattern as serverApi.opLock.test.ts.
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

describe('cloud.reportUnreachable', () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it('carries a credit refusal through: action AND graceEndedAt', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false, status: 402,
      json: () => Promise.resolve({ action: 'credit_suspended', heartbeatFresh: false, graceEndedAt: '2026-09-08T10:00:00.000Z' }),
    }) as unknown as typeof fetch;

    const res = await cloud().reportUnreachable('ws_1');

    expect(res).toEqual({ httpStatus: 402, action: 'credit_suspended', attemptId: undefined, graceEndedAt: '2026-09-08T10:00:00.000Z' });
  });

  it('an action that carries no graceEndedAt leaves it undefined, and a non-string one is not passed through', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true, status: 202,
      json: () => Promise.resolve({ action: 'wake', attemptId: 'att_1', graceEndedAt: 12345 }),
    }) as unknown as typeof fetch;

    const res = await cloud().reportUnreachable('ws_1');

    expect(res.action).toBe('wake');
    expect(res.attemptId).toBe('att_1');
    expect(res.graceEndedAt).toBeUndefined();
  });

  it('no HTTP answer at all (fetch rejects) is `unreachable` — the client cannot reach RunHQ — not a BE `error`', async () => {
    global.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch')) as unknown as typeof fetch;

    const res = await cloud().reportUnreachable('ws_1');

    expect(res).toEqual({ httpStatus: 0, action: 'unreachable' });
  });
});
