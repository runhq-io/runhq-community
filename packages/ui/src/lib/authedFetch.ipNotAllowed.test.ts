/**
 * An IP-allowlist refusal (403 IP_NOT_ALLOWED) is a verdict on the ADDRESS:
 * authedFetch reports it to the blocked screen and never signs out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../platform', () => ({
  platform: () => ({
    secureStorage: { get: async () => null, set: async () => undefined, remove: async () => undefined },
    env: { consoleUrl: 'https://console.example.test' },
  }),
}));

import { useAuthStore } from '../stores/authStore';
import { useNetworkBlockStore } from '../stores/networkBlockStore';
import { authedFetch } from './authedFetch';

const refusal = { error: 'IP_NOT_ALLOWED', ip: '203.0.113.7', workspaces: [{ id: 'ws_1', name: 'Acme HQ' }] };

beforeEach(() => {
  useNetworkBlockStore.setState({ block: null, reports: 0 });
  useAuthStore.setState({
    user: null, token: 'access-1', refreshToken: 'refresh-1', accessTokenExpiresAt: Date.now() + 60000,
    isAuthenticated: true, isLoading: false, connectionError: false,
    mfaEnforcement: { status: 'ok' }, signupInviteRequired: false,
  });
});

afterEach(() => vi.restoreAllMocks());

describe('authedFetch — IP_NOT_ALLOWED', () => {
  it('reports the refusal, keeps the session, and leaves the body readable', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify(refusal), { status: 403 })) as any;
    const logout = vi.spyOn(useAuthStore.getState(), 'logout').mockResolvedValue(undefined);
    const refresh = vi.spyOn(useAuthStore.getState(), 'refresh');
    const assign = vi.fn();
    (global as any).window = { location: { assign } };

    const res = await authedFetch('https://api.example.test/api/servers');

    expect(res.status).toBe(403);
    expect((await res.json()).ip).toBe('203.0.113.7');
    expect(useNetworkBlockStore.getState().block).toEqual(refusal);
    expect(logout).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(useAuthStore.getState().token).toBe('access-1');
    expect(useAuthStore.getState().refreshToken).toBe('refresh-1');
  });

  it('a refresh refused for the address answers with the same 403 — no logout, no redirect', async () => {
    global.fetch = vi.fn(async () => new Response('', { status: 401 })) as any;
    vi.spyOn(useAuthStore.getState(), 'refresh').mockImplementation(async () => {
      useNetworkBlockStore.getState().report(refusal as any);
      return 'blocked' as const;
    });
    const logout = vi.spyOn(useAuthStore.getState(), 'logout').mockResolvedValue(undefined);
    const assign = vi.fn();
    (global as any).window = { location: { assign } };

    const res = await authedFetch('https://api.example.test/api/servers');

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(refusal);
    expect(logout).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect((global.fetch as any).mock.calls).toHaveLength(1); // no retry of the original
  });

  it('an ordinary 403 is not a network block', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 })) as any;
    const res = await authedFetch('https://api.example.test/api/servers/x');
    expect(res.status).toBe(403);
    expect(useNetworkBlockStore.getState().block).toBeNull();
  });
});
