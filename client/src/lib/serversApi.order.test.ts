import { describe, it, expect, vi, afterEach } from 'vitest';

// serversApi calls authedFetch (Bearer injection + refresh-on-401 are covered
// by authedFetch.test.ts). Mock it as a thin passthrough to the stubbed global
// fetch so this test exercises saveServerOrder's own contract: URL, method, body.
vi.mock('@runhq/ui', () => ({
  authedFetch: (input: any, init?: any) => (globalThis.fetch as any)(input, init),
}));

import { saveServerOrder } from './serversApi';

afterEach(() => { vi.unstubAllGlobals(); });

describe('saveServerOrder', () => {
  it('PUTs the rail order as {serverId, sortOrder} pairs', async () => {
    // The rail reorders optimistically, so a body the BE does not understand
    // fails silently: the drag looks right and the order is gone on reload.
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);

    await saveServerOrder(['s3', 's1', 's2']);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/servers\/order$/);
    expect(init.method).toBe('PUT');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(init.body)).toEqual({
      order: [
        { serverId: 's3', sortOrder: 0 },
        { serverId: 's1', sortOrder: 1 },
        { serverId: 's2', sortOrder: 2 },
      ],
    });
  });
});
