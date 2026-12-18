import { describe, it, expect, vi } from 'vitest';
import { CloudGithubClient } from './CloudGithubClient.js';

const REF = { installationId: 5, owner: 'octo', repo: 'app' };

function client(fetchImpl: any) {
  return new CloudGithubClient({ cloudApiUrl: 'https://cloud', serverId: 'ws_a', serverToken: 'wst', fetch: fetchImpl });
}
const ok = (body: any) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response);

describe('CloudGithubClient pull requests', () => {
  it('listPullRequests hits the broker with owner/repo/state', async () => {
    const f = vi.fn(() => ok({ pulls: [{ number: 7 }] }));
    const prs = await client(f).listPullRequests(REF, 'open');
    expect(prs[0].number).toBe(7);
    expect((f.mock.calls[0] as unknown as [string, any])[0]).toContain('/installations/5/pulls?owner=octo&repo=app&state=open');
  });
  it('getPullRequest fetches a single PR by number (deep-link fast path)', async () => {
    const f = vi.fn(() => ok({ pull: { number: 7, title: 'Target', state: 'merged' } }));
    const pr = await client(f).getPullRequest(REF, 7);
    expect(pr.number).toBe(7);
    expect(pr.state).toBe('merged');
    expect((f.mock.calls[0] as unknown as [string, any])[0]).toContain('/installations/5/pulls/7?owner=octo&repo=app');
  });
  it('getPullRequestDiff returns the diff', async () => {
    const c = client(vi.fn(() => ok({ diff: { sha: '7', files: [], patch: 'p' } })));
    expect((await c.getPullRequestDiff(REF, 7)).patch).toBe('p');
  });
  it('mergePullRequest posts owner/repo/method', async () => {
    const f = vi.fn(() => ok({ merged: true, message: 'ok' }));
    const r = await client(f).mergePullRequest(REF, 7, 'squash');
    expect(r.merged).toBe(true);
    const [url, init] = f.mock.calls[0] as unknown as [string, any];
    expect(url).toContain('/installations/5/pulls/7/merge');
    expect(JSON.parse(init.body)).toEqual({ owner: 'octo', repo: 'app', method: 'squash' });
  });
  it('closePullRequest posts owner/repo', async () => {
    const f = vi.fn(() => ok({ closed: true, message: '' }));
    const r = await client(f).closePullRequest(REF, 7);
    expect(r.closed).toBe(true);
    const [url, init] = f.mock.calls[0] as unknown as [string, any];
    expect(url).toContain('/installations/5/pulls/7/close');
    expect(JSON.parse(init.body)).toEqual({ owner: 'octo', repo: 'app' });
  });
});

describe('CloudGithubClient as GitHubCredentials', () => {
  it('lists a repo ref\'s pull requests through its installation', async () => {
    const f = vi.fn(() => ok({ pulls: [{ number: 7 }] }));
    await client(f).listPullRequests({ installationId: 5, owner: 'octo', repo: 'app' }, 'closed');
    expect((f.mock.calls[0] as unknown as [string, any])[0]).toContain('/installations/5/pulls?owner=octo&repo=app&state=closed');
  });
  it('refuses a repo ref without an installation before calling the broker', async () => {
    const f = vi.fn(() => ok({ pulls: [] }));
    await expect(client(f).listPullRequests({ owner: 'octo', repo: 'app' })).rejects.toMatchObject({ status: 400, code: 'no_installation' });
    expect(f).not.toHaveBeenCalled();
  });
  it('tokenFor answers the installation token with an epoch-ms expiry', async () => {
    const expiresAt = '2030-01-01T00:00:00.000Z';
    const c = new CloudGithubClient({
      cloudApiUrl: 'https://cloud', serverId: 'ws_a', serverToken: 'wst',
      fetch: vi.fn(() => ok({ token: 'tok_x', expiresAt })) as any,
      now: () => Date.parse('2029-12-31T00:00:00.000Z'), sleep: async () => {},
    });
    expect(await c.tokenFor(REF)).toEqual({ token: 'tok_x', expiresAt: Date.parse(expiresAt) });
    expect(await c.currentSource()).toBe('runhq-app');
  });
});
