import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalGitHubCredentials, NO_GITHUB_CREDENTIALS_MESSAGE } from './LocalGitHubCredentials.js';
import { FileGitHubTokenStore, ghCliToken, GITHUB_CREDENTIALS_FILE, type GitHubTokenStore, type SavedGitHubToken } from './credentialSources.js';
import { GitHubApiError, githubEndpoints, MAX_PAGES } from './GitHubRestClient.js';
import { executeMergePullRequest, humanizeMergeError } from '../../../services/github/mergeExecutor.js';
import { NOTHING_PRIVATE } from '../../../services/privacy/JobPrivacy.js';

/** A synthetic credential, made fresh per test — never a real token. */
/** The error a call rejected with (and a failed test when it resolved). */
const failure = (p: Promise<unknown>): Promise<GitHubApiError> =>
  p.then(() => { throw new Error('expected the call to fail'); }, (e: unknown) => e as GitHubApiError);

const fakeToken = () => `test_${randomBytes(16).toString('hex')}`;

interface Seen { method: string; url: string; headers: Record<string, string>; body: unknown }
type Reply = { status?: number; body?: unknown; headers?: Record<string, string> } | Error;

/** A scripted GitHub: route by `METHOD path?query`, record every request. */
function fakeGitHub(routes: Record<string, Reply | ((req: Seen) => Reply)>) {
  const seen: Seen[] = [];
  const fetchFn = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const u = new URL(url);
    const req: Seen = {
      method: init?.method ?? 'GET',
      url,
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    seen.push(req);
    const key = `${req.method} ${u.pathname}${u.search}`;
    const route = routes[key] ?? routes[`${req.method} ${u.pathname}`];
    if (!route) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    const reply = typeof route === 'function' ? route(req) : route;
    if (reply instanceof Error) throw reply;
    return new Response(reply.body === undefined ? '' : JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: reply.headers ?? {},
    });
  }) as typeof fetch;
  return { fetchFn, seen };
}

class MemoryStore implements GitHubTokenStore {
  value: SavedGitHubToken | null = null;
  read() { return this.value; }
  save(v: SavedGitHubToken) { this.value = v; }
  clear() { this.value = null; }
}

const REF = { owner: 'octo', repo: 'app' };
const API = 'https://api.github.com';

function pull(n: number, extra: Record<string, unknown> = {}) {
  return {
    number: n, title: `PR ${n}`, state: 'open', draft: false, merged_at: null, closed_at: null,
    user: { login: 'dev' }, head: { ref: `feat-${n}`, sha: `sha${n}`, repo: { full_name: 'octo/app' } },
    base: { ref: 'main' }, html_url: `https://github.com/octo/app/pull/${n}`, node_id: `PR_${n}`, body: `body ${n}`, ...extra,
  };
}

function withPat(routes: Parameters<typeof fakeGitHub>[0], token = fakeToken()) {
  const gh = fakeGitHub(routes);
  const store = new MemoryStore();
  store.value = { token, apiBaseUrl: null, savedAt: 1, savedByUserId: 'u1', login: 'dev' };
  const creds = new LocalGitHubCredentials({ store, fetch: gh.fetchFn, ghCli: false });
  return { creds, token, store, ...gh };
}

describe('LocalGitHubCredentials — REST calls', () => {
  it('lists pull requests across pages, mapping merged state, with the token only on api.github.com', async () => {
    const { creds, seen, token } = withPat({
      'GET /repos/octo/app/pulls?per_page=100&state=all': {
        body: [pull(1), pull(2, { state: 'closed', merged_at: '2026-01-01T00:00:00Z', closed_at: '2026-01-01T00:00:00Z' })],
        headers: { link: `<${API}/repos/octo/app/pulls?per_page=100&state=all&page=2>; rel="next", <${API}/repos/octo/app/pulls?page=2>; rel="last"` },
      },
      'GET /repos/octo/app/pulls?per_page=100&state=all&page=2': { body: [pull(3, { draft: true })] },
    });
    const prs = await creds.listPullRequests(REF, 'all');
    expect(prs.map((p) => [p.number, p.state, p.isDraft])).toEqual([[1, 'open', false], [2, 'merged', false], [3, 'open', true]]);
    expect(prs[0]).toMatchObject({ author: 'dev', headRef: 'feat-1', headSha: 'sha1', baseRef: 'main', url: 'https://github.com/octo/app/pull/1' });
    expect(seen).toHaveLength(2);
    for (const r of seen) {
      expect(r.url.startsWith(`${API}/`)).toBe(true);
      expect(r.headers.authorization).toBe(`Bearer ${token}`);
      expect(r.headers['x-github-api-version']).toBe('2022-11-28');
    }
  });

  it('never follows a pagination link off the API base with the token', async () => {
    const { creds, seen } = withPat({
      'GET /repos/octo/app/pulls?per_page=100&state=open': {
        body: [pull(1)],
        headers: { link: '<https://evil.example.com/steal?page=2>; rel="next"' },
      },
    });
    expect(await creds.listPullRequests(REF)).toHaveLength(1);
    expect(seen.map((s) => new URL(s.url).host)).toEqual(['api.github.com']);
  });

  it('stops a listing at MAX_PAGES', async () => {
    let calls = 0;
    const { creds } = withPat({
      'GET /repos/octo/app/pulls': () => {
        calls++;
        return { body: [pull(calls)], headers: { link: `<${API}/repos/octo/app/pulls?state=open&page=${calls + 1}>; rel="next"` } };
      },
    });
    expect(await creds.listPullRequests(REF)).toHaveLength(MAX_PAGES);
  });

  it('reads one pull request with its head repository and description', async () => {
    const { creds } = withPat({ 'GET /repos/octo/app/pulls/7': { body: pull(7, { head: { ref: 'x', sha: 's', repo: { full_name: 'fork/app' } } }) } });
    expect(await creds.getPullRequest(REF, 7)).toMatchObject({ number: 7, headRepo: 'fork/app', body: 'body 7', headRef: 'x' });
  });

  it('builds a PR diff from its files', async () => {
    const { creds } = withPat({
      'GET /repos/octo/app/pulls/7/files?per_page=100': {
        body: [{ filename: 'a.ts', additions: 2, deletions: 1, patch: '@@ -1 +1,2 @@' }, { filename: 'bin.png' }],
      },
    });
    const diff = await creds.getPullRequestDiff(REF, 7);
    expect(diff.files).toEqual([{ path: 'a.ts', added: 2, deleted: 1 }, { path: 'bin.png', added: null, deleted: null }]);
    expect(diff.patch).toBe('diff --git a/a.ts b/a.ts\n@@ -1 +1,2 @@\n\ndiff --git a/bin.png b/bin.png\n');
  });

  it('merges with the requested method and closes without merging', async () => {
    const { creds, seen } = withPat({
      'PUT /repos/octo/app/pulls/7/merge': { body: { merged: true, message: 'Pull Request successfully merged' } },
      'PATCH /repos/octo/app/pulls/8': { body: { state: 'closed' } },
    });
    expect(await creds.mergePullRequest(REF, 7, 'squash')).toEqual({ merged: true, message: 'Pull Request successfully merged' });
    expect(seen[0].body).toEqual({ merge_method: 'squash' });
    expect(await creds.closePullRequest(REF, 8)).toEqual({ closed: true, message: '' });
    expect(seen[1].body).toEqual({ state: 'closed' });
  });

  it('describes a repository, including whether the credential can push', async () => {
    const { creds } = withPat({
      'GET /repos/octo/app': {
        body: { name: 'app', full_name: 'octo/app', owner: { login: 'octo' }, clone_url: 'https://github.com/octo/app.git', default_branch: 'trunk', private: true, permissions: { push: false } },
      },
    });
    expect(await creds.getRepo(REF)).toEqual({
      name: 'app', full_name: 'octo/app', owner: 'octo', clone_url: 'https://github.com/octo/app.git', default_branch: 'trunk', private: true, canPush: false,
    });
  });

  it('opens a pull request, finds an open one by head (never a fork\'s), and marks a draft ready over GraphQL', async () => {
    const { creds, seen } = withPat({
      'POST /repos/octo/app/pulls': (req) => ({ status: 201, body: pull(9, { draft: (req.body as { draft: boolean }).draft, head: { ref: 'ticket-1', repo: { full_name: 'octo/app' } } }) }),
      'GET /repos/octo/app/pulls?per_page=100&state=open&head=octo%3Aticket-1': {
        body: [pull(4, { head: { ref: 'ticket-1', repo: { full_name: 'someone/app' } } }), pull(9, { draft: true, head: { ref: 'ticket-1', repo: { full_name: 'Octo/App' } } })],
      },
      'GET /repos/octo/app/pulls/9': { body: pull(9, { draft: true }) },
      'POST /graphql': { body: { data: { markPullRequestReadyForReview: { pullRequest: { id: 'PR_9', isDraft: false } } } } },
    });
    expect(await creds.createPullRequest(REF, { title: 'T', head: 'ticket-1', base: 'main', draft: true }))
      .toEqual({ number: 9, url: 'https://github.com/octo/app/pull/9', headRef: 'ticket-1', nodeId: 'PR_9', isDraft: true });
    expect(seen[0].body).toEqual({ title: 'T', head: 'ticket-1', base: 'main', body: '', draft: true });
    expect(await creds.findOpenPullRequestByHead(REF, 'ticket-1')).toEqual({ number: 9, url: 'https://github.com/octo/app/pull/9', nodeId: 'PR_9', isDraft: true });
    await creds.markPullRequestReady(REF, 9);
    const gql = seen.at(-1)!;
    expect(gql.url).toBe(`${API}/graphql`);
    expect(gql.body).toMatchObject({ variables: { id: 'PR_9' } });
  });

  it('reports a GraphQL error as a failure, not a success', async () => {
    const { creds } = withPat({
      'GET /repos/octo/app/pulls/9': { body: pull(9, { draft: true }) },
      'POST /graphql': { body: { errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by personal access token' }] } },
    });
    await expect(creds.markPullRequestReady(REF, 9)).rejects.toMatchObject({ status: 403, code: 'forbidden' });
  });

  it('reads a branch head (a slashed name stays one path segment); no such branch is null, other failures reject', async () => {
    const { creds, seen } = withPat({
      'GET /repos/octo/app/branches/ticket-1': { body: { name: 'ticket-1', commit: { sha: 'abc123' } } },
      'GET /repos/octo/app/branches/feat%2Fticket-2': { body: { name: 'feat/ticket-2', commit: { sha: 'def456' } } },
      'GET /repos/octo/app/branches/broken': { status: 502, body: { message: 'Bad gateway' } },
    });
    expect(await creds.getBranchHead(REF, 'ticket-1')).toBe('abc123');
    expect(await creds.getBranchHead(REF, 'feat/ticket-2')).toBe('def456');
    expect(seen[1].url).toBe(`${API}/repos/octo/app/branches/feat%2Fticket-2`);
    expect(await creds.getBranchHead(REF, 'gone')).toBeNull();
    await expect(creds.getBranchHead(REF, 'broken')).rejects.toMatchObject({ status: 502, code: 'github_unavailable' });
  });
});

describe('LocalGitHubCredentials — error mapping', () => {
  const at = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    withPat({ 'GET /repos/octo/app/pulls/1': { status, body, headers } });

  it('401 → bad_credentials, naming the source and never the token', async () => {
    const { creds, token } = at(401, { message: 'Bad credentials' });
    const err = await failure(creds.getPullRequest(REF, 1));
    expect(err).toMatchObject({ status: 401, code: 'bad_credentials' });
    expect(err.message).toContain('saved personal access token');
    expect(err.message).not.toContain(token);
    expect(JSON.stringify(err)).not.toContain(token);
  });

  it('403 with the primary limit used up → rate_limited, with the reset time', async () => {
    const reset = Math.floor(Date.parse('2026-12-16T18:00:00Z') / 1000);
    const { creds } = at(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) });
    await expect(creds.getPullRequest(REF, 1)).rejects.toMatchObject({ status: 403, code: 'rate_limited', retryAt: reset * 1000 });
  });

  it('secondary rate limit and 429 → rate_limited (Retry-After honoured)', async () => {
    const a = at(403, { message: 'You have exceeded a secondary rate limit' }, { 'retry-after': '60' });
    await expect(a.creds.getPullRequest(REF, 1)).rejects.toMatchObject({ code: 'rate_limited' });
    const b = at(429, { message: 'Too Many Requests' });
    await expect(b.creds.getPullRequest(REF, 1)).rejects.toMatchObject({ status: 429, code: 'rate_limited' });
  });

  it('403 otherwise → forbidden; 404 → not_found; 5xx → github_unavailable', async () => {
    await expect(at(403, { message: 'Resource not accessible by personal access token' }, { 'x-ratelimit-remaining': '4000' }).creds.getPullRequest(REF, 1))
      .rejects.toMatchObject({ status: 403, code: 'forbidden' });
    await expect(at(404, { message: 'Not Found' }).creds.getPullRequest(REF, 1)).rejects.toMatchObject({ status: 404, code: 'not_found' });
    await expect(at(502, { message: 'Server Error' }).creds.getPullRequest(REF, 1)).rejects.toMatchObject({ status: 502, code: 'github_unavailable' });
  });

  it('422 keeps GitHub\'s own words, validation detail included', async () => {
    const { creds } = withPat({
      'POST /repos/octo/app/pulls': { status: 422, body: { message: 'Validation Failed', errors: [{ message: 'No commits between main and ticket-1' }] } },
    });
    await expect(creds.createPullRequest(REF, { title: 't', head: 'ticket-1', base: 'main' }))
      .rejects.toMatchObject({ status: 422, message: 'Validation Failed: No commits between main and ticket-1' });
  });

  it('a 405 merge refusal reaches the merge button as the humanized sentence', async () => {
    const { creds } = withPat({ 'PUT /repos/octo/app/pulls/7/merge': { status: 405, body: { message: 'Pull Request is not mergeable' } } });
    const err = await failure(creds.mergePullRequest(REF, 7));
    expect(err.status).toBe(405);
    expect(humanizeMergeError(err.message)).toMatch(/merge conflicts, is missing required approvals/);
  });

  it('no answer at all carries no status (callers treat it as "unknown"); a timeout is a TimeoutError', async () => {
    const a = withPat({ 'GET /repos/octo/app/pulls/1': new TypeError('fetch failed') });
    const e1 = await failure(a.creds.getPullRequest(REF, 1));
    expect(e1.status).toBeUndefined();
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    const b = withPat({ 'GET /repos/octo/app/pulls/1': timeout });
    const e2 = await failure(b.creds.getPullRequest(REF, 1));
    expect(e2).toMatchObject({ name: 'TimeoutError', status: undefined });
  });

  it('drives the shared merge executor end to end: a lost answer is re-read, not reported as failure', async () => {
    let merges = 0;
    const { creds } = withPat({
      'PUT /repos/octo/app/pulls/7/merge': () => { merges++; return new TypeError('socket hang up'); },
      'GET /repos/octo/app/pulls/7': { body: pull(7, { state: 'closed', merged_at: '2026-01-01T00:00:00Z' }) },
    });
    const result = await executeMergePullRequest(
      { github: creds, serverId: 'srv', privacy: NOTHING_PRIVATE },
      { projectId: 'p1', link: REF, prNumber: 7, method: 'merge', baseRef: null, headRef: null },
    );
    expect(merges).toBe(1);
    expect(result.merged).toBe(true);
  });
});

describe('LocalGitHubCredentials — where the credential comes from', () => {
  it('prefers the saved token, then the gh CLI login, then none', async () => {
    const store = new MemoryStore();
    const ghTok = fakeToken();
    const asked: string[] = [];
    const creds = new LocalGitHubCredentials({ store, fetch: fakeGitHub({}).fetchFn, ghToken: async (host) => { asked.push(host); return ghTok; } });
    expect(await creds.currentSource()).toBe('gh-cli');
    expect(await creds.tokenFor(REF)).toEqual({ token: ghTok, expiresAt: null });
    expect(asked).toEqual(['github.com']); // cached: asked once

    const pat = fakeToken();
    store.value = { token: pat, apiBaseUrl: null, savedAt: 1, savedByUserId: null, login: null };
    const fresh = new LocalGitHubCredentials({ store, fetch: fakeGitHub({}).fetchFn, ghToken: async () => ghTok });
    expect(await fresh.currentSource()).toBe('pat');
    expect((await fresh.tokenFor(REF)).token).toBe(pat);

    const none = new LocalGitHubCredentials({ store: new MemoryStore(), fetch: fakeGitHub({}).fetchFn, ghToken: async () => null });
    expect(await none.currentSource()).toBe('none');
    await expect(none.tokenFor(REF)).rejects.toMatchObject({ status: 401, code: 'no_credentials', message: NO_GITHUB_CREDENTIALS_MESSAGE });
    await expect(none.listPullRequests(REF)).rejects.toMatchObject({ code: 'no_credentials' });
  });

  it('drops a gh token GitHub rejects, so a fresh `gh auth login` takes effect on the next call', async () => {
    const tokens = [fakeToken(), fakeToken()];
    let lookups = 0;
    const gh = fakeGitHub({
      'GET /repos/octo/app/pulls/1': (req) => (req.headers.authorization === `Bearer ${tokens[0]}`
        ? { status: 401, body: { message: 'Bad credentials' } }
        : { body: pull(1) }),
    });
    const creds = new LocalGitHubCredentials({ store: new MemoryStore(), fetch: gh.fetchFn, ghToken: async () => tokens[lookups++] });
    await expect(creds.getPullRequest(REF, 1)).rejects.toMatchObject({ code: 'bad_credentials', message: expect.stringContaining('GitHub CLI login') });
    expect((await creds.getPullRequest(REF, 1)).number).toBe(1);
    expect(lookups).toBe(2);
  });

  it('saves a token only after GitHub accepts it, and never returns it', async () => {
    const good = fakeToken();
    const gh = fakeGitHub({
      'GET /user': (req) => (req.headers.authorization === `Bearer ${good}` ? { body: { login: 'octocat' } } : { status: 401, body: { message: 'Bad credentials' } }),
    });
    const store = new MemoryStore();
    const creds = new LocalGitHubCredentials({ store, fetch: gh.fetchFn, ghToken: async () => null, now: () => 42 });

    await expect(creds.saveToken({ token: fakeToken(), savedByUserId: 'u1' })).rejects.toMatchObject({ code: 'bad_credentials' });
    expect(store.value).toBeNull();

    const status = await creds.saveToken({ token: `  ${good}\n`, savedByUserId: 'u1' });
    expect(status).toEqual({
      source: 'pat', login: 'octocat', apiBaseUrl: API, gitHost: 'github.com', tokenSaved: true, savedAt: 42, savedByUserId: 'u1',
    });
    expect(JSON.stringify(status)).not.toContain(good);
    expect(store.value?.token).toBe(good);

    expect(await creds.clearToken()).toMatchObject({ source: 'none', tokenSaved: false });
  });

  it('a token for GitHub Enterprise talks only to that host, and git is pointed there', async () => {
    const good = fakeToken();
    const gh = fakeGitHub({
      'GET /api/v3/user': { body: { login: 'ent' } },
      'GET /api/v3/repos/octo/app/pulls/1': { body: pull(1) },
    });
    const creds = new LocalGitHubCredentials({ store: new MemoryStore(), fetch: gh.fetchFn, ghToken: async () => null });
    await creds.saveToken({ token: good, apiBaseUrl: 'https://ghe.example.com/api/v3/', savedByUserId: null });
    expect(creds.gitHost).toBe('ghe.example.com');
    await creds.getPullRequest(REF, 1);
    expect(gh.seen.map((s) => new URL(s.url).host)).toEqual(['ghe.example.com', 'ghe.example.com']);
  });

  it('link health: none / rejected / invisible / read-only are breaks; a GitHub blip is not', async () => {
    const none = new LocalGitHubCredentials({ store: new MemoryStore(), fetch: fakeGitHub({}).fetchFn, ghToken: async () => null });
    expect(await none.getLinkHealth(REF)).toEqual({ healthy: false, code: 'no_grant', reason: NO_GITHUB_CREDENTIALS_MESSAGE });

    const repo = (push: boolean) => ({ name: 'app', full_name: 'octo/app', owner: { login: 'octo' }, clone_url: 'c', default_branch: 'trunk', permissions: { push } });
    expect(await withPat({ 'GET /repos/octo/app': { body: repo(true) } }).creds.getLinkHealth(REF))
      .toEqual({ healthy: true, code: 'ok', reason: null, defaultBranch: 'trunk' });
    expect(await withPat({ 'GET /repos/octo/app': { body: repo(false) } }).creds.getLinkHealth(REF))
      .toMatchObject({ healthy: false, code: 'push_blocked', defaultBranch: 'trunk' });
    expect(await withPat({ 'GET /repos/octo/app': { status: 401, body: { message: 'Bad credentials' } } }).creds.getLinkHealth(REF))
      .toMatchObject({ healthy: false, code: 'no_grant' });
    expect(await withPat({}).creds.getLinkHealth(REF)).toMatchObject({ healthy: false, code: 'no_grant' });
    expect(await withPat({ 'GET /repos/octo/app': { status: 503, body: { message: 'down' } } }).creds.getLinkHealth(REF))
      .toEqual({ healthy: true, code: 'unknown', reason: null });
  });
});

describe('githubEndpoints', () => {
  it('derives github.com and GHES endpoints, and refuses anything that would leak a token', () => {
    expect(githubEndpoints()).toEqual({ apiBaseUrl: API, graphqlUrl: `${API}/graphql`, gitHost: 'github.com', webBaseUrl: 'https://github.com' });
    expect(githubEndpoints('https://ghe.example.com:8443/api/v3')).toEqual({
      apiBaseUrl: 'https://ghe.example.com:8443/api/v3', graphqlUrl: 'https://ghe.example.com:8443/api/graphql',
      gitHost: 'ghe.example.com:8443', webBaseUrl: 'https://ghe.example.com:8443',
    });
    expect(() => githubEndpoints('http://ghe.example.com/api/v3')).toThrow(/https/);
    expect(() => githubEndpoints('https://user:pw@ghe.example.com/api/v3')).toThrow(/credentials/);
    expect(() => githubEndpoints('https://ghe.example.com/')).toThrow(/api\/v3/);
    expect(githubEndpoints('http://127.0.0.1:9000/api/v3').gitHost).toBe('127.0.0.1:9000');
  });
});

describe('gh CLI fallback (a fake `gh` on PATH)', () => {
  let dir: string;
  const writeGh = (script: string) => {
    const p = join(dir, 'gh');
    writeFileSync(p, `#!/bin/sh\n${script}\n`);
    chmodSync(p, 0o755);
  };
  const env = () => ({ PATH: dir, HOME: dir });

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'fake-gh-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('reads `gh auth token --hostname <host>` without a shell', async () => {
    const token = fakeToken();
    // Echo the token only for exactly the expected argv; record the argv.
    writeGh(`printf '%s\\n' "$@" > "${dir}/argv"\n[ "$1 $2 $3 $4" = "auth token --hostname github.com" ] && echo "${token}" || exit 1`);
    expect(await ghCliToken('github.com', { env: env() })).toBe(token);
    expect(readFileSync(join(dir, 'argv'), 'utf8').trim().split('\n')).toEqual(['auth', 'token', '--hostname', 'github.com']);
    // A hostile host string is one argv element, never shell syntax.
    expect(await ghCliToken('github.com; touch pwned', { env: env() })).toBeNull();
    expect(() => statSync(join(dir, 'pwned'))).toThrow();
    expect(() => statSync('pwned')).toThrow();
  });

  it('is null when gh is missing, not logged in, prints garbage, or hangs', async () => {
    expect(await ghCliToken('github.com', { env: env() })).toBeNull(); // no gh at all
    writeGh('echo "You are not logged into any GitHub hosts." >&2; exit 1');
    expect(await ghCliToken('github.com', { env: env() })).toBeNull();
    writeGh('echo "not a token at all"');
    expect(await ghCliToken('github.com', { env: env() })).toBeNull();
    writeGh('sleep 5');
    expect(await ghCliToken('github.com', { env: env(), timeoutMs: 200 })).toBeNull();
  });

  it('feeds LocalGitHubCredentials when no token is saved', async () => {
    const token = fakeToken();
    writeGh(`echo "${token}"`);
    const creds = new LocalGitHubCredentials({ store: new MemoryStore(), fetch: fakeGitHub({}).fetchFn, ghCli: { env: env() } });
    expect(await creds.currentSource()).toBe('gh-cli');
    expect((await creds.tokenFor(REF)).token).toBe(token);
  });
});

describe('FileGitHubTokenStore', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'gh-store-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('round-trips through a 0600 file of its own, never the server-wide .env', () => {
    const store = new FileGitHubTokenStore(dir);
    expect(store.read()).toBeNull();
    const value = { token: fakeToken(), apiBaseUrl: 'https://ghe.example.com/api/v3', savedAt: 123, savedByUserId: 'u1', login: 'octocat' };
    store.save(value);
    expect(store.read()).toEqual(value);
    expect(statSync(join(dir, GITHUB_CREDENTIALS_FILE)).mode & 0o777).toBe(0o600);
    expect(() => statSync(join(dir, '.env'))).toThrow();
    store.clear();
    expect(store.read()).toBeNull();
  });
});
