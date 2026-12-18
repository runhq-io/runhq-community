import { describe, it, expect, vi } from 'vitest';
import { CloudGithubClient } from './CloudGithubClient.js';

const REF = { installationId: 5, owner: 'octo', repo: 'app' };

function client(fetchImpl: any) {
  return new CloudGithubClient({
    cloudApiUrl: 'https://cloud',
    serverId: 'ws_a',
    serverToken: 'wst_good',
    fetch: fetchImpl,
    sleep: async () => {},
  });
}
function ok(body: any) {
  return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response);
}

describe('CloudGithubClient', () => {
  it('getInstallationToken posts installationId + repo (repo-scoped) with X-Server-Token', async () => {
    const fetchMock = vi.fn(() => ok({ token: 'tok_5', expiresAt: 'soon' }));
    const c = client(fetchMock);
    const result = await c.getInstallationToken(5, 'octo', 'app');
    expect(result.token).toBe('tok_5');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, any];
    expect(url).toBe('https://cloud/api/internal/servers/ws_a/github/token');
    expect((init.headers as any)['X-Server-Token']).toBe('wst_good');
    expect(JSON.parse(init.body)).toEqual({ installationId: 5, owner: 'octo', repo: 'app' });
  });

  it('getRepo posts installationId + owner + repo with X-Server-Token and returns the repo', async () => {
    const repo = { full_name: 'octo/app', owner: 'octo', name: 'app', clone_url: 'https://github.com/octo/app.git', default_branch: 'main', private: true };
    const fetchMock = vi.fn(() => ok({ repo }));
    const c = client(fetchMock);
    expect(await c.getRepo(REF)).toEqual(repo);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, any];
    expect(url).toBe('https://cloud/api/internal/servers/ws_a/github/authorized-repo');
    expect(init.method).toBe('POST');
    expect((init.headers as any)['X-Server-Token']).toBe('wst_good');
    expect(JSON.parse(init.body)).toEqual({ installationId: 5, owner: 'octo', repo: 'app' });
  });

  it('never sends a user Bearer — this client has no member-identity calls', async () => {
    const fetchMock = vi.fn(() => ok({ repo: {} }));
    const c = client(fetchMock);
    await c.getRepo(REF);
    await c.getLinkHealth(REF);
    for (const [, init] of fetchMock.mock.calls as unknown as Array<[string, any]>) {
      expect((init.headers as any).Authorization).toBeUndefined();
    }
    // The member-identity surface is gone from this class entirely.
    for (const removed of ['getMyConnection', 'listMyInstallations', 'listMyRepos', 'createMyRepo', 'disconnectMe',
      'associateMyInstallation', 'authorizeRepo', 'getInstallUrl', 'getConnectUrl', 'listInstallations',
      'listUserInstallations', 'associateInstallation', 'listRepos']) {
      expect((c as any)[removed], removed).toBeUndefined();
    }
  });

  it('throws on a non-ok response, surfacing the BE error message + code', async () => {
    const c = client(vi.fn(() => Promise.resolve({ ok: false, status: 403, json: () => Promise.resolve({ error: 'connector only', code: 'all_repos_connector_only' }) } as Response)));
    await expect(c.getRepo(REF)).rejects.toMatchObject({ status: 403, code: 'all_repos_connector_only', message: 'connector only' });
  });

  it('throws on a non-ok response with a non-JSON body, falling back to the status', async () => {
    const c = client(vi.fn(() => Promise.resolve({ ok: false, status: 500, json: () => Promise.reject(new Error('not json')) } as unknown as Response)));
    await expect(c.getInstallationToken(5, 'octo', 'app')).rejects.toThrow('Cloud GitHub call failed: 500');
  });
});

describe('CloudGithubClient installation tokens', () => {
  function harness(mintStatuses: number[] = []) {
    let n = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/revoke-repo-grant')) return { ok: true, status: 200, json: async () => ({ ok: true }) } as Response;
      const status = mintStatuses.shift() ?? 200;
      if (status !== 200) return { ok: false, status, json: async () => ({ error: 'GitHub timed out' }) } as Response;
      n++;
      return { ok: true, status: 200, json: async () => ({ token: `tok_${n}`, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }) } as Response;
    });
    return { c: client(fetchMock), mints: () => n };
  }

  it('reuses one token across git commands instead of minting per command', async () => {
    const h = harness();
    await h.c.getInstallationToken(5, 'octo', 'app');
    expect((await h.c.getInstallationToken(5, 'octo', 'app')).token).toBe('tok_1');
    expect(h.mints()).toBe(1);
  });

  it('revoking the repo grant stops its token being handed out', async () => {
    const h = harness();
    await h.c.getInstallationToken(5, 'octo', 'app');
    await h.c.revokeRepoGrant('p1', REF);
    expect((await h.c.getInstallationToken(5, 'octo', 'app')).token).toBe('tok_2');
  });

  it('retries once in all: a 5xx followed by a dropped connection is not tried a third time', async () => {
    let calls = 0;
    const c = client(vi.fn(async () => {
      calls++;
      if (calls === 1) return { ok: false, status: 504, json: async () => ({}) } as Response;
      throw new Error('ECONNRESET');
    }));
    await expect(c.getInstallationToken(5, 'octo', 'app')).rejects.toThrow('ECONNRESET');
    expect(calls).toBe(2);
  });

  it('a token minted while the revoke was on its way is forgotten too', async () => {
    let n = 0;
    let c!: CloudGithubClient;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/revoke-repo-grant')) {
        await c.getInstallationToken(5, 'octo', 'app'); // a git command racing the revoke (the grant still stands)
        return { ok: true, status: 200, json: async () => ({ ok: true }) } as Response;
      }
      n++;
      return { ok: true, status: 200, json: async () => ({ token: `tok_${n}`, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }) } as Response;
    });
    c = client(fetchMock);
    await c.revokeRepoGrant('p1', REF);
    expect((await c.getInstallationToken(5, 'octo', 'app')).token).toBe('tok_2');
  });

  it('retries a mint the broker answered with a 5xx once, and gives up after that', async () => {
    const h = harness([502]);
    expect((await h.c.getInstallationToken(5, 'octo', 'app')).token).toBe('tok_1');
    const g = harness([502, 502]);
    await expect(g.c.getInstallationToken(5, 'octo', 'app')).rejects.toMatchObject({ status: 502 });
  });
});
