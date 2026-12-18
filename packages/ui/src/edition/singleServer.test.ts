import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadSingleServer, useSingleServerStore } from './singleServer';
import { useServerStatusStore } from '../stores/serverStatusStore';

afterEach(() => {
  vi.unstubAllGlobals();
  useSingleServerStore.setState({ server: null, error: null });
  useServerStatusStore.getState().reset();
});

describe('loadSingleServer', () => {
  it('reads the one server from /info and publishes its edition to the capability store', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      serverId: 'srv-1', name: 'HQ', version: 'abc', release: 'v1.0.0', authMode: 'token',
      edition: 'community', capabilities: ['tickets', 'localAccounts', 'byoModel', 'computers'],
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const server = await loadSingleServer('http://hq.local');
    expect(server).toEqual({ id: 'srv-1', name: 'HQ', url: 'http://hq.local', release: 'v1.0.0' });
    expect(fetchMock).toHaveBeenCalledWith('http://hq.local/info', { credentials: 'same-origin' });
    const edition = useServerStatusStore.getState().edition;
    expect(edition?.edition).toBe('community');
    // A Community server never switches on a cloud-only capability.
    expect([...(edition?.capabilities ?? [])].sort()).toEqual(['byoModel', 'localAccounts', 'tickets']);
  });

  it('says why when /info cannot be read', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 502 })));
    await expect(loadSingleServer('http://hq.local')).rejects.toThrow('/info answered HTTP 502');
    expect(useSingleServerStore.getState().error).toBe('/info answered HTTP 502');
    expect(useServerStatusStore.getState().edition).toBeNull();
  });
});
