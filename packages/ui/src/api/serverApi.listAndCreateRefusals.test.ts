/**
 * A server list that could not be loaded must say so. `getServers` used to
 * answer a 500 or a network failure with an empty list — indistinguishable
 * from "this account has no workspaces" — and the store recorded no error, so
 * the welcome screen read the blip as "nothing yet" and could provision a
 * second machine for someone who already had one.
 *
 * And a refused create keeps its `code`, so the
 * create dialog can offer "Choose a plan" without reading the message text.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { configurePlatform } from '../platform';

vi.mock('../stores/authStore', () => ({
  useAuthStore: { getState: () => ({ token: 'test-token', user: { id: 'u1' } }) },
}));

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
import { useServerStore } from '../stores/serverStore';

function cloud() {
  return (initServerApi() as unknown as { cloud: Record<string, (...a: unknown[]) => Promise<any>> }).cloud;
}

describe('server list — a failed load is a failure, not an empty list', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    (globalThis as any).window = { ...(globalThis as any).window, server: { cloud: cloud() } };
    useServerStore.setState({
      cloudServers: new Map([['ws_a', { id: 'ws_a', name: 'A' } as any]]),
      cloudServersFetchedAt: null,
      error: null,
    });
  });

  it('reports an HTTP failure', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 500, json: () => Promise.resolve({}) }) as unknown as typeof fetch;
    const res = await cloud().getServers();
    expect(res.error).toBeTruthy();
  });

  it('reports a network failure', async () => {
    global.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch')) as unknown as typeof fetch;
    const res = await cloud().getServers();
    expect(res.error).toBeTruthy();
  });

  it('the store records the failure and keeps the list it already had', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 503, json: () => Promise.resolve({}) }) as unknown as typeof fetch;
    await useServerStore.getState().fetchCloudServers();
    const state = useServerStore.getState();
    expect(state.error).toBeTruthy();
    expect(state.cloudServers.has('ws_a')).toBe(true);
    expect(state.isLoading).toBe(false);
  });

  it('a successful load clears a previous failure', async () => {
    useServerStore.setState({ error: 'HTTP 503' });
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({ data: [], limits: null }) }) as unknown as typeof fetch;
    await useServerStore.getState().fetchCloudServers();
    expect(useServerStore.getState().error).toBeNull();
    expect(useServerStore.getState().cloudServers.size).toBe(0);
  });
});

describe('createServer — a plan refusal keeps its code', () => {
  beforeEach(() => { vi.restoreAllMocks(); });
  const refuse = (status: number, body: unknown) => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status, json: () => Promise.resolve(body) }) as unknown as typeof fetch;
  };

  it('no plan: plan_required travels with the message', async () => {
    refuse(402, { success: false, error: 'Choose a RunHQ plan to create a workspace.', code: 'plan_required' });
    const res = await cloud().createServer('A', 'remote', 'auto', 'shared-4x-4gb', undefined, 'fly');
    expect(res).toEqual({ success: false, error: 'Choose a RunHQ plan to create a workspace.', code: 'plan_required' });
  });

  it('server limit: coded, with the counted message', async () => {
    refuse(403, { error: 'Server limit reached', code: 'server_limit', maxServers: 1, currentCount: 1 });
    const res = await cloud().createServer('A', 'remote', 'auto', 'shared-4x-4gb', undefined, 'fly');
    expect(res.code).toBe('server_limit');
    expect(res.error).toMatch(/maximum of 1 server for your plan/);
  });

  it('server limit from an API that predates the code is still coded', async () => {
    refuse(403, { error: 'Server limit reached', maxServers: 3, currentCount: 3 });
    const res = await cloud().createServer('A', 'remote', 'auto', 'shared-4x-4gb', undefined, 'fly');
    expect(res.code).toBe('server_limit');
  });

  it('an uncoded failure carries no code', async () => {
    refuse(500, { error: 'Failed to create server' });
    const res = await cloud().createServer('A', 'remote', 'auto', 'shared-4x-4gb', undefined, 'fly');
    expect(res).toEqual({ success: false, error: 'Failed to create server' });
  });
});
