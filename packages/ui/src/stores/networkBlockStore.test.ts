import { beforeEach, describe, expect, it } from 'vitest';
import { useNetworkBlockStore } from './networkBlockStore';

beforeEach(() => useNetworkBlockStore.setState({ block: null, reports: 0 }));

describe('useNetworkBlockStore', () => {
  it('holds the refusal but never a bypass offer', () => {
    useNetworkBlockStore.getState().report({
      error: 'IP_NOT_ALLOWED', ip: '203.0.113.7', workspaces: [{ id: 'ws_1', name: 'Acme HQ' }],
      bypass: { challengeToken: 'secret', expiresAt: '', methods: ['totp'], grantTtlSeconds: 43200 },
    });
    expect(useNetworkBlockStore.getState().block).toEqual({
      error: 'IP_NOT_ALLOWED', ip: '203.0.113.7', workspaces: [{ id: 'ws_1', name: 'Acme HQ' }],
    });
  });

  it('a thinner later report (a bare 4403 close) keeps the address and workspaces already known', () => {
    const { report } = useNetworkBlockStore.getState();
    report({ error: 'IP_NOT_ALLOWED', ip: '203.0.113.7', workspaces: [{ id: 'ws_1', name: 'Acme HQ' }] });
    report({ error: 'IP_NOT_ALLOWED', ip: null, workspaces: [{ id: 'ws_2', name: 'Beta' }] });
    expect(useNetworkBlockStore.getState().block).toEqual({
      error: 'IP_NOT_ALLOWED', ip: '203.0.113.7',
      workspaces: [{ id: 'ws_1', name: 'Acme HQ' }, { id: 'ws_2', name: 'Beta' }],
    });
  });

  it('counts every report, repeats included, and clear() drops the block', () => {
    const body = { error: 'IP_NOT_ALLOWED' as const, ip: '203.0.113.7', workspaces: [] };
    useNetworkBlockStore.getState().report(body);
    useNetworkBlockStore.getState().report(body);
    expect(useNetworkBlockStore.getState().reports).toBe(2);
    useNetworkBlockStore.getState().clear();
    expect(useNetworkBlockStore.getState().block).toBeNull();
  });
});
