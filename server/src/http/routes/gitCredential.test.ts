import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { createGitCredentialRoutes } from './gitCredential.js';
import type { RouteDeps, Variables } from './deps.js';

function makeApp(over: Partial<RouteDeps> = {}) {
  const projectService = {
    getAllByGithubRepo: (owner: string, repo: string) =>
      owner === 'octo' && repo === 'app' ? [{ id: 'p1', github: { installationId: 5 } }] : [],
  };
  const github = {
    gitHost: 'github.com',
    tokenFor: vi.fn(async () => ({ token: 'TKN', expiresAt: null })),
  };
  const deps = {
    config: { authMode: 'cloud', serverId: 'ws' } as any,
    gitCredentialSecret: 'sekret',
    projectService, github,
    ...over,
  } as unknown as RouteDeps;
  const app = new Hono<{ Variables: Variables }>();
  app.route('', createGitCredentialRoutes(deps));
  return { app, github };
}

const ok = { 'X-RunHQ-Cred': 'sekret' };

describe('git-credential endpoint', () => {
  it('returns x-access-token + a REPO-SCOPED token for a linked repo', async () => {
    const { app, github } = makeApp();
    const res = await app.request('/internal/git-credential?host=github.com&path=octo/app.git', { headers: ok });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ username: 'x-access-token', password: 'TKN' });
    // Scoped to the single repo (findings 3 & 4): (installationId, owner, repo).
    expect(github.tokenFor).toHaveBeenCalledWith({ installationId: 5, owner: 'octo', repo: 'app' });
  });
  it('401s without the secret', async () => {
    const { app } = makeApp();
    expect((await app.request('/internal/git-credential?host=github.com&path=octo/app')).status).toBe(401);
  });
  it('401s with a wrong secret', async () => {
    const { app } = makeApp();
    const res = await app.request('/internal/git-credential?host=github.com&path=octo/app', { headers: { 'X-RunHQ-Cred': 'nope' } });
    expect(res.status).toBe(401);
  });
  it('400s for a non-github host', async () => {
    const { app } = makeApp();
    expect((await app.request('/internal/git-credential?host=gitlab.com&path=octo/app', { headers: ok })).status).toBe(400);
  });
  it('404s for an unlinked repo', async () => {
    const { app } = makeApp();
    expect((await app.request('/internal/git-credential?host=github.com&path=octo/unlinked', { headers: ok })).status).toBe(404);
  });

  it('serves an installation-less (Community) link once, and only for the credentials\' own host', async () => {
    const projectService = {
      getAllByGithubRepo: () => [
        { id: 'a', github: { repoOwner: 'octo', repoName: 'app' } },
        { id: 'b', github: { repoOwner: 'octo', repoName: 'app' } },
      ],
    };
    const tokenFor = vi.fn(async () => ({ token: 'PAT', expiresAt: null }));
    const { app } = makeApp({ projectService, github: { gitHost: 'ghe.example.com', tokenFor } } as any);
    expect((await app.request('/internal/git-credential?host=github.com&path=octo/app.git', { headers: ok })).status).toBe(400);
    const res = await app.request('/internal/git-credential?host=ghe.example.com&path=octo/app.git', { headers: ok });
    expect(await res.json()).toEqual({ username: 'x-access-token', password: 'PAT' });
    expect(tokenFor).toHaveBeenCalledTimes(1);
    expect(tokenFor).toHaveBeenCalledWith({ owner: 'octo', repo: 'app' });
  });

  it('502s when the repo-scoped mint fails', async () => {
    const github = { gitHost: 'github.com', tokenFor: vi.fn(async () => { throw new Error('mint failed'); }) };
    const { app } = makeApp({ github } as any);
    const res = await app.request('/internal/git-credential?host=github.com&path=octo/app.git', { headers: ok });
    expect(res.status).toBe(502);
  });

  it('falls through to a valid installation when an earlier linked one is stale', async () => {
    // Two projects link the same repo; the first (stale) installation throws and
    // the second (valid) mints — the helper must return the valid token.
    const projectService = {
      getAllByGithubRepo: () => [
        { id: 'stale', github: { installationId: 99 } },
        { id: 'valid', github: { installationId: 5 } },
      ],
    };
    const tokenFor = vi.fn(async ({ installationId }: { installationId?: number }) => {
      if (installationId === 99) throw new Error('not authorized');
      return { token: 'GOOD', expiresAt: 'soon' };
    });
    const { app } = makeApp({ projectService, github: { gitHost: 'github.com', tokenFor } } as any);
    const res = await app.request('/internal/git-credential?host=github.com&path=octo/app.git', { headers: ok });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ username: 'x-access-token', password: 'GOOD' });
    expect(tokenFor).toHaveBeenCalledTimes(2);
  });

  it('502s only when EVERY linked installation fails to mint', async () => {
    const projectService = {
      getAllByGithubRepo: () => [
        { id: 'a', github: { installationId: 1 } },
        { id: 'b', github: { installationId: 2 } },
      ],
    };
    const tokenFor = vi.fn(async () => { throw new Error('nope'); });
    const { app } = makeApp({ projectService, github: { gitHost: 'github.com', tokenFor } } as any);
    const res = await app.request('/internal/git-credential?host=github.com&path=octo/app.git', { headers: ok });
    expect(res.status).toBe(502);
    expect(tokenFor).toHaveBeenCalledTimes(2);
  });

  it('de-duplicates repeated installation ids across projects (one mint call)', async () => {
    const projectService = {
      getAllByGithubRepo: () => [
        { id: 'a', github: { installationId: 5 } },
        { id: 'b', github: { installationId: 5 } },
      ],
    };
    const tokenFor = vi.fn(async () => ({ token: 'T', expiresAt: 's' }));
    const { app } = makeApp({ projectService, github: { gitHost: 'github.com', tokenFor } } as any);
    const res = await app.request('/internal/git-credential?host=github.com&path=octo/app.git', { headers: ok });
    expect(res.status).toBe(200);
    expect(tokenFor).toHaveBeenCalledTimes(1);
  });
});

/**
 * A job gets a git token for its own project's repository and nothing else: identified by the socket it called on
 * (isolated) or by its own job token (RUNHQ_JOB_ID + RUNHQ_READY_TOKEN), never by the repo it names. Job B must not
 * mint a token for job A's repo — a private browser job's repository included.
 */
describe('git-credential endpoint — scoped to the calling job’s project', async () => {
  const { tagSocketPrincipal } = await import('../../services/principals/PrincipalSockets.js');
  const { jobPrincipal } = await import('../../services/principals/Principal.js');
  const { createJobReadyToken } = await import('../../services/jobReadyToken.js');

  const projects = {
    pa: { id: 'pa', github: { installationId: 5, repoOwner: 'octo', repoName: 'private-a' } },
    pb: { id: 'pb', github: { installationId: 6, repoOwner: 'octo', repoName: 'team-b' } },
  } as const;
  const jobs: Record<string, { id: string; projectId: string }> = { jobA: { id: 'jobA', projectId: 'pa' }, jobB: { id: 'jobB', projectId: 'pb' } };

  function scopedApp() {
    const projectService = {
      get: (id: string) => (projects as Record<string, unknown>)[id] ?? null,
      getAllByGithubRepo: (owner: string, repo: string) =>
        Object.values(projects).filter((p) => p.github.repoOwner === owner && p.github.repoName === repo),
    };
    const jobService = { get: (id: string) => jobs[id] ?? null };
    return makeApp({ projectService, jobService } as any);
  }
  const onSocketOf = (jobId: string) => {
    const incoming = {} as never;
    tagSocketPrincipal(incoming, jobPrincipal(jobId));
    return { incoming };
  };
  const url = (repo: string) => `/internal/git-credential?host=github.com&path=octo/${repo}.git`;

  it('job B, on its own socket, gets no token for job A’s repo (nor any repo outside its project)', async () => {
    const { app, github } = scopedApp();
    for (const repo of ['private-a', 'unlinked']) {
      const res = await app.request(url(repo), {}, onSocketOf('jobB'));
      expect([repo, res.status]).toEqual([repo, 403]);
    }
    expect(github.tokenFor).not.toHaveBeenCalled();
    const own = await app.request(url('team-b'), {}, onSocketOf('jobB'));
    expect(own.status).toBe(200);
    expect(github.tokenFor).toHaveBeenCalledWith({ installationId: 6, owner: 'octo', repo: 'team-b' });
  });

  it('job B with the shared secret and its own job token is scoped the same; a forged job token is refused', async () => {
    const { app, github } = scopedApp();
    const asJobB = { ...ok, 'X-RunHQ-Job-Id': 'jobB', 'X-RunHQ-Job-Token': createJobReadyToken('jobB', 'sekret') };
    expect((await app.request(url('private-a'), { headers: asJobB })).status).toBe(403);
    // Claiming to be job A without its token.
    expect((await app.request(url('private-a'), { headers: { ...ok, 'X-RunHQ-Job-Id': 'jobA', 'X-RunHQ-Job-Token': 'forged' } })).status).toBe(401);
    expect(github.tokenFor).not.toHaveBeenCalled();
    expect((await app.request(url('team-b'), { headers: asJobB })).status).toBe(200);
  });

  it('a job whose record is gone gets nothing', async () => {
    const { app } = scopedApp();
    expect((await app.request(url('team-b'), {}, onSocketOf('jobGone'))).status).toBe(403);
  });
});

/**
 * Two credentials, never one: the server-only secret (`<dataDir>/.runhq-cred-token`, root's alone, never bound into a
 * sandbox nor put in a job's environment) for callers that are no job, and a job's own identity (its socket, or its
 * job id + ready token) for jobs — scoped to its project. Nothing a job can hold gets an unscoped token.
 */
describe('git-credential endpoint — what a job can hold never mints an unscoped token', async () => {
  const { createJobReadyToken } = await import('../../services/jobReadyToken.js');
  const projects = {
    pa: { id: 'pa', github: { installationId: 5, repoOwner: 'octo', repoName: 'private-a' } },
    pb: { id: 'pb', github: { installationId: 6, repoOwner: 'octo', repoName: 'team-b' } },
  } as const;
  const jobs: Record<string, { id: string; projectId: string; untrusted?: boolean }> = {
    jobB: { id: 'jobB', projectId: 'pb' },
    ticket: { id: 'ticket', projectId: 'pb', untrusted: true },
  };
  const app = () => makeApp({
    projectService: {
      get: (id: string) => (projects as Record<string, unknown>)[id] ?? null,
      getAllByGithubRepo: (owner: string, repo: string) => Object.values(projects).filter((p) => p.github.repoOwner === owner && p.github.repoName === repo),
    },
    jobService: { get: (id: string) => jobs[id] ?? null },
  } as any);
  const url = (repo: string) => `/internal/git-credential?host=github.com&path=octo/${repo}.git`;
  const jobToken = (id: string) => createJobReadyToken(id, 'sekret');

  it('a job that leaves its id off and sends only what its environment holds (its token) is refused', async () => {
    const { app: a, github } = app();
    for (const headers of [
      { 'X-RunHQ-Job-Token': jobToken('jobB') } as Record<string, string>,
      {},
      { 'X-RunHQ-Cred': jobToken('jobB') },
      { 'X-RunHQ-Job-Id': 'jobB' },
    ]) {
      const res = await a.request(url('private-a'), { headers });
      expect([JSON.stringify(headers), res.status]).toEqual([JSON.stringify(headers), 401]);
    }
    expect(github.tokenFor).not.toHaveBeenCalled();
  });

  it('a job proven by its own id and token alone (no server secret) gets its project’s repository, and only that', async () => {
    const { app: a, github } = app();
    const asJobB = { 'X-RunHQ-Job-Id': 'jobB', 'X-RunHQ-Job-Token': jobToken('jobB') };
    expect((await a.request(url('private-a'), { headers: asJobB })).status).toBe(403);
    expect((await a.request(url('team-b'), { headers: asJobB })).status).toBe(200);
    expect(github.tokenFor).toHaveBeenCalledTimes(1);
  });

  it('a customer ticket’s (untrusted) job gets no token at all', async () => {
    const { app: a } = app();
    expect((await a.request(url('team-b'), { headers: { 'X-RunHQ-Job-Id': 'ticket', 'X-RunHQ-Job-Token': jobToken('ticket') } })).status).toBe(403);
  });
});

describe('runhq-git-credential (the helper) inside a job', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const helper = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../git-credential-runhq');

  function run(env: Record<string, string>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitcred-'));
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const seen = path.join(dir, 'curl-args');
    fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh\nprintf '%s\\n' "$@" >> '${seen}'\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, '.runhq-cred-token'), 'SERVER-ONLY-SECRET');
    spawnSync('/bin/sh', [helper, 'get'], {
      input: 'protocol=https\nhost=github.com\npath=octo/app.git\n\n',
      env: { PATH: `${bin}:/usr/bin:/bin`, RUNHQ_DATA_DIR: dir, ...env },
    });
    const args = fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8') : '';
    fs.rmSync(dir, { recursive: true, force: true });
    return args;
  }

  it('authenticates as the job and never sends the server’s secret, even where it could read it', () => {
    const args = run({ RUNHQ_JOB_ID: 'jobB', RUNHQ_READY_TOKEN: 'tok' });
    expect(args).toContain('X-RunHQ-Job-Id: jobB');
    expect(args).not.toContain('SERVER-ONLY-SECRET');
  });

  it('outside a job (the server’s own git), uses the server’s secret', () => {
    expect(run({})).toContain('X-RunHQ-Cred: SERVER-ONLY-SECRET');
  });
});

describe('git-credential endpoint — a private browser job', () => {
  it('mints nothing for a private job, proven by its own ready token, even for its own project’s repository', async () => {
    const { resolveJobReadyTokenSecret, createJobReadyToken } = await import('../../services/jobReadyToken.js');
    const secret = resolveJobReadyTokenSecret({ gitCredentialSecret: 'sekret', serverToken: null, staticToken: null });
    const jobs: Record<string, { id: string; projectId: string; untrusted: boolean }> = {
      j_private: { id: 'j_private', projectId: 'p1', untrusted: false },
      j_team: { id: 'j_team', projectId: 'p1', untrusted: false },
    };
    const { app, github } = makeApp({
      jobService: { get: (id: string) => jobs[id] ?? null } as never,
      jobPrivacy: { holderOfJob: (id: string) => (id === 'j_private' ? 'charlie' : null) } as never,
    });
    const ask = (jobId: string) => app.request('/internal/git-credential?host=github.com&path=octo/app.git', {
      headers: { 'X-RunHQ-Job-Id': jobId, 'X-RunHQ-Job-Token': createJobReadyToken(jobId, secret!) },
    });
    expect((await ask('j_private')).status).toBe(403);
    expect(github.tokenFor).not.toHaveBeenCalled();
    // A team job of the same project still gets its repository's token.
    expect((await ask('j_team')).status).toBe(200);
  });
});
