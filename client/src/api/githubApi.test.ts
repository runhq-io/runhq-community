import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { githubCall } from './githubApi';

/**
 * Regression: GitHub/PR requests must carry the workspace's machine-routing pin
 * (the `fly_instance_id` query param via `connection.buildUrl` and the
 * `fly-force-instance-id` header via `connection.getHeaders`). Without it an
 * un-pinned request round-robins across a Fly app that transiently has more than
 * one machine (e.g. a leftover machine after a recovery/rebuild) and can be
 * answered by a stale machine whose server token no longer matches the cloud
 * API — surfacing as "Couldn't load pull requests / Invalid server token".
 */
describe('githubCall machine routing', () => {
  const MACHINE = '0e000000000009';
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ success: true, data: [{ number: 1 }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    (globalThis as any).window = {
      server: {
        connection: {
          serverUrl: 'https://ws-x.example.test',
          getToken: () => 'sess-token',
          // Mirror packages/ui serverApi: pin via query param + header.
          buildUrl: (path: string) =>
            `https://ws-x.example.test${path}${path.includes('?') ? '&' : '?'}fly_instance_id=${MACHINE}`,
          getHeaders: (contentType?: string) => ({
            Authorization: 'Bearer sess-token',
            ...(contentType ? { 'Content-Type': contentType } : {}),
            'fly-force-instance-id': MACHINE,
          }),
        },
      },
    };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete (globalThis as any).window;
  });

  it('pins GET requests to the connected machine (query param + header)', async () => {
    await githubCall('GET', '/api/projects/p1/github/pulls?state=all');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain(`fly_instance_id=${MACHINE}`);
    expect(url).toContain('state=all');
    expect((init.headers as Record<string, string>)['fly-force-instance-id']).toBe(MACHINE);
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sess-token');
  });

  it('pins POST requests and sets JSON content type', async () => {
    await githubCall('POST', '/api/projects/p1/github/pulls/1/merge', { method: 'squash' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain(`fly_instance_id=${MACHINE}`);
    const headers = init.headers as Record<string, string>;
    expect(headers['fly-force-instance-id']).toBe(MACHINE);
    expect(headers['Content-Type']).toBe('application/json');
    expect(init.body).toBe(JSON.stringify({ method: 'squash' }));
  });

  it('returns null when there is no workspace connection', async () => {
    (globalThis as any).window = { server: { connection: { serverUrl: undefined } } };
    const result = await githubCall('GET', '/api/projects/p1/github/pulls');
    expect(result).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
