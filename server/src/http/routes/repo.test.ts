import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { runGit } from '../../services/git/gitExec.js';
import { ProjectRepoService } from '../../services/repo/ProjectRepoService.js';
import { createRepoRoutes } from './repo.js';
import { ProjectWorktreeRemoval } from '../../services/ProjectWorktreeRemoval.js';
import type { RouteDeps, Variables } from './deps.js';

function makeConfig() {
  return { authMode: 'none', serverId: 'ws_test_repo' } as unknown as RouteDeps['config'];
}

async function commit(dir: string, message: string, file = 'f.txt', content = 'x') {
  const target = path.join(dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  await runGit(dir, ['add', '.']);
  await runGit(dir, ['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-m', message]);
}

describe('repo routes', () => {
  let dir: string;
  let app: Hono<{ Variables: Variables }>;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-routes-'));
    const projects = { get: (id: string) => (id === 'p1' ? { startingFolder: dir } : null) };
    const projectRepoService = new ProjectRepoService(projects);
    const deps = {
      config: makeConfig(),
      roleService: {} as RouteDeps['roleService'],
      projectRepoService,
    } as unknown as RouteDeps;
    app = new Hono<{ Variables: Variables }>();
    app.route('', createRepoRoutes(deps));
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('GET status reports a non-repo folder', async () => {
    const res = await app.request('/projects/p1/repo/status');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: { isGitRepo: false, currentBranch: null, head: null, isEmpty: true } });
  });

  it('POST init then GET commits returns the commit', async () => {
    await app.request('/projects/p1/repo/init', { method: 'POST' });
    await commit(dir, 'hello');
    const res = await app.request('/projects/p1/repo/commits?limit=10');
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data).toHaveLength(1);
    expect(body.data[0].subject).toBe('hello');
  });

  it('GET commit diff returns files + patch', async () => {
    await app.request('/projects/p1/repo/init', { method: 'POST' });
    await commit(dir, 'add', 'a.txt', 'one\n');
    const list = await (await app.request('/projects/p1/repo/commits?limit=1')).json();
    const sha = list.data[0].sha;
    const res = await app.request(`/projects/p1/repo/commits/${sha}/diff`);
    const body = await res.json();
    expect(body.data.files).toEqual([{ path: 'a.txt', added: 1, deleted: 0 }]);
    expect(body.data.patch).toContain('+one');
  });

  it('returns 409 when the project has no folder', async () => {
    const res = await app.request('/projects/unknown/repo/status');
    expect(res.status).toBe(409);
  });

  it('GET remote-branches proxies ProjectRepoService.listRemoteBranches', async () => {
    const stub = {
      listRemoteBranches: async (id: string) => (id === 'p1' ? ['main', 'release'] : []),
    } as unknown as ProjectRepoService;
    const stubbedApp = new Hono<{ Variables: Variables }>();
    stubbedApp.route('', createRepoRoutes({
      config: makeConfig(),
      roleService: {} as RouteDeps['roleService'],
      projectRepoService: stub,
    } as unknown as RouteDeps));

    const res = await stubbedApp.request('/projects/p1/repo/remote-branches');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: ['main', 'release'] });
  });

  it('GET remote-branches passes through `null` (outage) rather than squashing it to []', async () => {
    // Finding 6: `null` means "unknown" (the remote couldn't be reached), a
    // GitHubSection is entitled to distinguish from a genuinely empty repo —
    // the route must forward it as-is, not normalize it away.
    const stub = { listRemoteBranches: async () => null } as unknown as ProjectRepoService;
    const stubbedApp = new Hono<{ Variables: Variables }>();
    stubbedApp.route('', createRepoRoutes({
      config: makeConfig(),
      roleService: {} as RouteDeps['roleService'],
      projectRepoService: stub,
    } as unknown as RouteDeps));

    const res = await stubbedApp.request('/projects/p1/repo/remote-branches');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: null });
  });

  it('POST branch-statuses returns lean merge signals for many branches at once', async () => {
    await app.request('/projects/p1/repo/init', { method: 'POST' });
    await commit(dir, 'base', 'base.txt');
    await runGit(dir, ['checkout', '-b', 'feat-a']);
    await commit(dir, 'a1', 'a1.txt');
    await runGit(dir, ['checkout', 'main']);

    const res = await app.request('/projects/p1/repo/branch-statuses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ branches: ['feat-a', 'no-such'] }),
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.statuses).toHaveLength(1);
    expect(body.data.statuses[0]).toMatchObject({ branch: 'feat-a', ahead: 1, mergedIntoBase: false });
    // Not requested → the expensive merge-tree probe is skipped, reported null.
    expect(body.data.statuses[0].conflictsWithBase).toBeNull();
    expect(body.data.unknown).toEqual(['no-such']);
  });

  it('POST branch-statuses rejects a missing/!array branches field with 400', async () => {
    const res = await app.request('/projects/p1/repo/branch-statuses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ branches: 'feat-a' }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/array of strings/);
  });

  it('POST branch-statuses runs the conflict probe only for branches in conflictsFor', async () => {
    await app.request('/projects/p1/repo/init', { method: 'POST' });
    await commit(dir, 'base', 'shared.txt', 'base');
    await runGit(dir, ['checkout', '-b', 'feat-x']);
    await commit(dir, 'branch side', 'shared.txt', 'from-branch');
    await runGit(dir, ['checkout', 'main']);
    await commit(dir, 'main side', 'shared.txt', 'from-main');

    const res = await app.request('/projects/p1/repo/branch-statuses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ branches: ['feat-x'], conflictsFor: ['feat-x'] }),
    });
    const body = await res.json();
    expect(body.data.statuses[0].conflictsWithBase).toBe(true);
  });

  it('GET commits rejects an invalid branch name with 400', async () => {
    await app.request('/projects/p1/repo/init', { method: 'POST' });
    const res = await app.request('/projects/p1/repo/commits?branch=foo;rm%20-rf');
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toBe('Invalid branch name');
  });

  it('GET commits clamps limit to the 1..200 range', async () => {
    // Stub the service so we observe exactly what limit the route forwards,
    // independent of how many commits the repo actually has.
    const seen: Array<{ limit: number; branch?: string }> = [];
    const stub = {
      listCommits: async (_id: string, opts: { limit: number; branch?: string }) => {
        seen.push(opts);
        return [];
      },
    } as unknown as ProjectRepoService;
    const stubbedApp = new Hono<{ Variables: Variables }>();
    stubbedApp.route('', createRepoRoutes({
      config: makeConfig(),
      roleService: {} as RouteDeps['roleService'],
      projectRepoService: stub,
    } as unknown as RouteDeps));

    await stubbedApp.request('/projects/p1/repo/commits?limit=9999');
    await stubbedApp.request('/projects/p1/repo/commits?limit=0');
    await stubbedApp.request('/projects/p1/repo/commits?limit=-5');
    await stubbedApp.request('/projects/p1/repo/commits?limit=notanumber');
    await stubbedApp.request('/projects/p1/repo/commits');

    expect(seen.map((o) => o.limit)).toEqual([200, 1, 1, 50, 50]);
  });

  // ── Worktrees ──────────────────────────────────────────────────────────────
  // The worktrees endpoint composes worktreeManager + jobService + taskReadService
  // rather than ProjectRepoService, so these build their own app with stubs.
  function worktreesApp(deps: Partial<RouteDeps>): Hono<{ Variables: Variables }> {
    const a = new Hono<{ Variables: Variables }>();
    // The bulk delete goes through the shared removal service, built here from
    // the same fakes the route reads — as server.ts builds it from the real ones.
    const projectWorktreeRemoval = deps.projectService && deps.worktreeManager
      ? new ProjectWorktreeRemoval({
        projectService: deps.projectService as never,
        worktreeManager: deps.worktreeManager as never,
        jobService: deps.jobService as never,
        prPreviewService: deps.prPreviewService as never,
        eventBus: deps.eventBus as never,
      })
      : undefined;
    a.route('', createRepoRoutes({
      config: makeConfig(),
      roleService: {} as RouteDeps['roleService'],
      projectWorktreeRemoval,
      ...deps,
    } as unknown as RouteDeps));
    return a;
  }

  it('GET worktrees joins each worktree to its task via the provisioning job', async () => {
    // One batched commit-time lookup for ALL worktrees, and the size/divergence
    // columns read SYNCHRONOUSLY from the metrics service — the response never
    // waits on a walk or a rev-list.
    const commitTimesMs = vi.fn(async () => new Map([['abc123', 1500], ['def456', 2500]]));
    const read = vi.fn((req: { worktreePath: string }) =>
      req.worktreePath.endsWith('aaaa1111')
        ? { sizeBytes: 2048, sizePending: false, aheadOfBase: 0, mergedIntoBase: true, divergencePending: false }
        // Never measured yet: nulls, flagged pending — the push fills them in.
        : { sizeBytes: null, sizePending: true, aheadOfBase: null, mergedIntoBase: null, divergencePending: true });
    const app2 = worktreesApp({
      projectService: { get: (id: string) => (id === 'p1' ? { startingFolder: '/proj' } : null) } as any,
      worktreeManager: {
        list: async () => [
          { branch: 'ticket-aaaa1111', worktreePath: '/wt/ticket-aaaa1111', headCommit: 'abc123' },
          { branch: 'ticket-bbbb2222', worktreePath: '/wt/ticket-bbbb2222', headCommit: 'def456' },
        ],
        resolveBaseBranch: async () => 'master',
        // Divergence is measured against what origin holds for the base.
        baseMeasureRef: async (_repo: string, base: string) => `origin/${base}`,
        resolveCommit: async (_repo: string, ref: string) => (ref === 'origin/master' ? 'origin-base-sha' : 'local-base-sha'),
        commitTimesMs,
        createdAtMs: async (p: string) => (p.endsWith('aaaa1111') ? 1000 : 2000),
      } as any,
      worktreeMetricsService: { read } as any,
      jobService: {
        // Two jobs on the first branch (same ticket) → first wins; second branch
        // has no job → its worktree resolves to no task.
        listByProject: () => [
          { gitBranch: 'ticket-aaaa1111', todoId: 'canon-1' },
          { gitBranch: 'ticket-aaaa1111', todoId: 'canon-1' },
        ],
      } as any,
      taskReadService: {
        list: async () => [
          { id: 'local-1', canonicalTaskId: 'canon-1', title: 'First task', channelId: 'chan-1' },
        ],
      } as any,
    });
    const res = await app2.request('/projects/p1/repo/worktrees');
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.worktrees).toEqual([
      {
        branch: 'ticket-aaaa1111',
        worktreePath: '/wt/ticket-aaaa1111',
        headCommit: 'abc123',
        task: { id: 'local-1', title: 'First task', channelId: 'chan-1' },
        sizeBytes: 2048,
        sizePending: false,
        createdAt: 1000,
        updatedAt: 1500,
        mergedIntoBase: true,
        aheadOfBase: 0,
        divergencePending: false,
      },
      {
        branch: 'ticket-bbbb2222',
        worktreePath: '/wt/ticket-bbbb2222',
        headCommit: 'def456',
        task: null,
        sizeBytes: null,
        sizePending: true,
        createdAt: 2000,
        updatedAt: 2500,
        mergedIntoBase: null,
        aheadOfBase: null,
        divergencePending: true,
      },
    ]);
    // Commit times resolved in ONE call carrying every worktree head.
    expect(commitTimesMs).toHaveBeenCalledTimes(1);
    expect(commitTimesMs).toHaveBeenCalledWith('/proj', ['abc123', 'def456']);
    // Each read is addressed to the asking project (for the push) and keyed by
    // (worktree head, base tip) so the divergence memo can hit exactly.
    // The memo is keyed on the MEASURED ref and its tip (origin/master), not the
    // local base — a local base lagging origin must not pin a stale answer.
    expect(read).toHaveBeenCalledWith({ projectId: 'p1', worktreePath: '/wt/ticket-aaaa1111', headSha: 'abc123', base: { branch: 'origin/master', sha: 'origin-base-sha' } });
    expect(read).toHaveBeenCalledWith({ projectId: 'p1', worktreePath: '/wt/ticket-bbbb2222', headSha: 'def456', base: { branch: 'origin/master', sha: 'origin-base-sha' } });
  });

  it('GET worktrees still lists worktrees when base resolution blows up (divergence degrades to null)', async () => {
    const read = vi.fn(() => ({ sizeBytes: 512, sizePending: false, aheadOfBase: null, mergedIntoBase: null, divergencePending: false }));
    const app2 = worktreesApp({
      projectService: { get: () => ({ startingFolder: '/proj' }) } as any,
      worktreeManager: {
        list: async () => [{ branch: 'ticket-y', worktreePath: '/wt/ticket-y', headCommit: 'h1' }],
        resolveBaseBranch: async () => { throw new Error('git exploded'); },
        resolveCommit: async () => null,
        commitTimesMs: async () => new Map([['h1', 1500]]),
        createdAtMs: async () => 1000,
      } as any,
      worktreeMetricsService: { read } as any,
      jobService: { listByProject: () => [] } as any,
      taskReadService: { list: async () => [] } as any,
    });
    const res = await app2.request('/projects/p1/repo/worktrees');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.worktrees).toEqual([
      {
        branch: 'ticket-y',
        worktreePath: '/wt/ticket-y',
        headCommit: 'h1',
        task: null,
        sizeBytes: 512,
        sizePending: false,
        createdAt: 1000,
        updatedAt: 1500,
        mergedIntoBase: null,
        aheadOfBase: null,
        divergencePending: false,
      },
    ]);
    // No base → the metrics service is told so (null), and schedules no divergence work.
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ base: null }));
  });

  it('GET worktrees returns an empty list when the project has no working folder', async () => {
    const app2 = worktreesApp({
      projectService: { get: () => null } as any,
      worktreeManager: { list: async () => [] } as any,
      worktreeMetricsService: { read: () => { throw new Error('must not be consulted'); } } as any,
    });
    const res = await app2.request('/projects/unknown/repo/worktrees');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: { worktrees: [] } });
  });

  it('GET worktrees still lists worktrees (task=null) when task resolution fails', async () => {
    const app2 = worktreesApp({
      projectService: { get: () => ({ startingFolder: '/proj' }) } as any,
      worktreeManager: {
        list: async () => [{ branch: 'ticket-z', worktreePath: '/wt/ticket-z', headCommit: 'h' }],
        // No base resolves → divergence is skipped entirely (left null), and the
        // size/created probes report nothing measurable.
        resolveBaseBranch: async () => null,
        resolveCommit: async () => null,
        commitTimesMs: async () => new Map<string, number>(),
        createdAtMs: async () => null,
      } as any,
      worktreeMetricsService: {
        read: () => ({ sizeBytes: null, sizePending: false, aheadOfBase: null, mergedIntoBase: null, divergencePending: false }),
      } as any,
      jobService: { listByProject: () => [{ gitBranch: 'ticket-z', todoId: 'canon-z' }] } as any,
      taskReadService: { list: async () => { throw new Error('BE down'); } } as any,
    });
    const res = await app2.request('/projects/p1/repo/worktrees');
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.worktrees).toEqual([
      {
        branch: 'ticket-z',
        worktreePath: '/wt/ticket-z',
        headCommit: 'h',
        task: null,
        sizeBytes: null,
        sizePending: false,
        createdAt: null,
        updatedAt: null,
        mergedIntoBase: null,
        aheadOfBase: null,
        divergencePending: false,
      },
    ]);
  });

  // Ending a session HARD-DELETES the job row (JobLifecycleService.delete) while
  // the worktree and its branch stay on disk, so a job-only join loses the task
  // the moment a session ends. The durable link is the task's own execution-state
  // row: `gitBranch` is recorded there at provision time and keyed by canonical
  // task id BECAUSE the branch belongs to the task, not to any one job.
  it('GET worktrees names a worktree whose provisioning job was deleted (ended session)', async () => {
    const app2 = worktreesApp({
      projectService: { get: () => ({ startingFolder: '/proj' }) } as any,
      worktreeManager: {
        list: async () => [{ branch: 'ticket-e0000036', worktreePath: '/wt/ticket-e0000036', headCommit: 'h' }],
        resolveBaseBranch: async () => null,
        resolveCommit: async () => null,
        commitTimesMs: async () => new Map<string, number>(),
        createdAtMs: async () => null,
      } as any,
      worktreeMetricsService: {
        read: () => ({ sizeBytes: null, sizePending: false, aheadOfBase: null, mergedIntoBase: null, divergencePending: false }),
      } as any,
      // The session was ended: the job that provisioned the branch no longer exists.
      jobService: { listByProject: () => [] } as any,
      todoService: {
        listCanonicalTaskExecutionStatesByProject: () => [
          { todoId: 'local-pin', canonicalTaskId: 'canon-pin', gitBranch: 'ticket-e0000036' },
        ],
        listCanonicalTaskExecutionStatesByServer: () => [],
      } as any,
      taskReadService: {
        list: async () => [{ id: 'local-pin', canonicalTaskId: 'canon-pin', title: 'Pin a job so it is never auto-closed', channelId: 'chan-pin' }],
      } as any,
    });
    const res = await app2.request('/projects/p1/repo/worktrees');
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.worktrees[0].task).toEqual({ id: 'local-pin', title: 'Pin a job so it is never auto-closed', channelId: 'chan-pin' });
  });

  // A task records ONE branch. A job that ran the same task on a different branch
  // (the per-job `session/job_*/ticket-*` shape) is still the only thing that can
  // name that second worktree — so the durable lookup ADDS a source, it doesn't
  // replace the job join.
  it('GET worktrees falls back to the provisioning job for a branch no task recorded', async () => {
    const app2 = worktreesApp({
      projectService: { get: () => ({ startingFolder: '/proj' }) } as any,
      worktreeManager: {
        list: async () => [{ branch: 'session/job_abc/ticket-cccc3333', worktreePath: '/wt/session-abc', headCommit: 'h' }],
        resolveBaseBranch: async () => null,
        resolveCommit: async () => null,
        commitTimesMs: async () => new Map<string, number>(),
        createdAtMs: async () => null,
      } as any,
      worktreeMetricsService: {
        read: () => ({ sizeBytes: null, sizePending: false, aheadOfBase: null, mergedIntoBase: null, divergencePending: false }),
      } as any,
      jobService: { listByProject: () => [{ gitBranch: 'session/job_abc/ticket-cccc3333', todoId: 'canon-c' }] } as any,
      todoService: {
        // The task recorded its own `ticket-cccc3333` branch, not the session one.
        listCanonicalTaskExecutionStatesByProject: () => [
          { todoId: 'local-c', canonicalTaskId: 'canon-c', gitBranch: 'ticket-cccc3333' },
        ],
        listCanonicalTaskExecutionStatesByServer: () => [],
      } as any,
      taskReadService: {
        list: async () => [{ id: 'local-c', canonicalTaskId: 'canon-c', title: 'Session-branch task', channelId: 'chan-c' }],
      } as any,
    });
    const res = await app2.request('/projects/p1/repo/worktrees');
    const body = await res.json();
    expect(body.data.worktrees[0].task).toEqual({ id: 'local-c', title: 'Session-branch task', channelId: 'chan-c' });
  });

  // A branch can be claimed by two task rows: task A recorded it, A's worktree was
  // deleted (the durable link is deliberately NOT cleared — the PR path needs it),
  // then task B provisioned the same branch name. Whoever has a LIVE job on the
  // branch is the truth right now; between two dormant claims, the more recently
  // updated row wins rather than whichever the DB happened to return first.
  it('GET worktrees resolves a reused branch to the task currently working on it', async () => {
    const app2 = worktreesApp({
      projectService: { get: () => ({ startingFolder: '/proj' }) } as any,
      worktreeManager: {
        list: async () => [{ branch: 'feature-x', worktreePath: '/wt/feature-x', headCommit: 'h' }],
        resolveBaseBranch: async () => null,
        resolveCommit: async () => null,
        commitTimesMs: async () => new Map<string, number>(),
        createdAtMs: async () => null,
      } as any,
      worktreeMetricsService: {
        read: () => ({ sizeBytes: null, sizePending: false, aheadOfBase: null, mergedIntoBase: null, divergencePending: false }),
      } as any,
      // Task B's job is live on the branch right now.
      jobService: { listByProject: () => [{ gitBranch: 'feature-x', todoId: 'canon-b' }] } as any,
      todoService: {
        // Task A's stale claim sorts FIRST — it must not win.
        listCanonicalTaskExecutionStatesByProject: () => [
          { todoId: 'local-a', canonicalTaskId: 'canon-a', gitBranch: 'feature-x', updatedAt: 100 },
          { todoId: 'local-b', canonicalTaskId: 'canon-b', gitBranch: 'feature-x', updatedAt: 200 },
        ],
        listCanonicalTaskExecutionStatesByServer: () => [],
      } as any,
      taskReadService: {
        list: async () => [
          { id: 'local-a', canonicalTaskId: 'canon-a', title: 'Old task A', channelId: 'chan-a' },
          { id: 'local-b', canonicalTaskId: 'canon-b', title: 'Current task B', channelId: 'chan-b' },
        ],
      } as any,
    });
    const res = await app2.request('/projects/p1/repo/worktrees');
    const body = await res.json();
    expect(body.data.worktrees[0].task).toEqual({ id: 'local-b', title: 'Current task B', channelId: 'chan-b' });
  });

  it('GET worktrees prefers the most recently updated claim when no job is live on the branch', async () => {
    const app2 = worktreesApp({
      projectService: { get: () => ({ startingFolder: '/proj' }) } as any,
      worktreeManager: {
        list: async () => [{ branch: 'feature-x', worktreePath: '/wt/feature-x', headCommit: 'h' }],
        resolveBaseBranch: async () => null,
        resolveCommit: async () => null,
        commitTimesMs: async () => new Map<string, number>(),
        createdAtMs: async () => null,
      } as any,
      worktreeMetricsService: {
        read: () => ({ sizeBytes: null, sizePending: false, aheadOfBase: null, mergedIntoBase: null, divergencePending: false }),
      } as any,
      jobService: { listByProject: () => [] } as any,
      todoService: {
        listCanonicalTaskExecutionStatesByProject: () => [
          { todoId: 'local-a', canonicalTaskId: 'canon-a', gitBranch: 'feature-x', updatedAt: 100 },
          { todoId: 'local-b', canonicalTaskId: 'canon-b', gitBranch: 'feature-x', updatedAt: 200 },
        ],
        listCanonicalTaskExecutionStatesByServer: () => [],
      } as any,
      taskReadService: {
        list: async () => [
          { id: 'local-a', canonicalTaskId: 'canon-a', title: 'Old task A', channelId: 'chan-a' },
          { id: 'local-b', canonicalTaskId: 'canon-b', title: 'Newer task B', channelId: 'chan-b' },
        ],
      } as any,
    });
    const res = await app2.request('/projects/p1/repo/worktrees');
    const body = await res.json();
    expect(body.data.worktrees[0].task).toEqual({ id: 'local-b', title: 'Newer task B', channelId: 'chan-b' });
  });

  // Web-created tasks are born with workspace_project_id NULL, so their
  // execution-state row carries `projectId: ''` — a project-scoped lookup never
  // sees them. They are matched by branch from the server-wide set instead, and
  // only AFTER every project-scoped claim: a projectless row can never outrank
  // a task that actually belongs to this project.
  it('GET worktrees names a worktree whose task row was born without a project', async () => {
    const app2 = worktreesApp({
      projectService: { get: () => ({ startingFolder: '/proj' }) } as any,
      worktreeManager: {
        list: async () => [{ branch: 'ticket-e0000052', worktreePath: '/wt/ticket-e0000052', headCommit: 'h' }],
        resolveBaseBranch: async () => null,
        resolveCommit: async () => null,
        commitTimesMs: async () => new Map<string, number>(),
        createdAtMs: async () => null,
      } as any,
      worktreeMetricsService: {
        read: () => ({ sizeBytes: null, sizePending: false, aheadOfBase: null, mergedIntoBase: null, divergencePending: false }),
      } as any,
      jobService: { listByProject: () => [] } as any,
      todoService: {
        listCanonicalTaskExecutionStatesByProject: () => [],
        listCanonicalTaskExecutionStatesByServer: () => [
          { todoId: 'local-pl', canonicalTaskId: 'canon-pl', gitBranch: 'ticket-e0000052', projectId: '', updatedAt: 5 },
          // A row scoped to ANOTHER project must not be matched by branch.
          { todoId: 'local-other', canonicalTaskId: 'canon-other', gitBranch: 'ticket-e0000052', projectId: 'p2', updatedAt: 9 },
        ],
      } as any,
      taskReadService: {
        list: async () => [
          { id: 'local-pl', canonicalTaskId: 'canon-pl', title: 'Projectless task', channelId: 'chan-pl' },
          { id: 'local-other', canonicalTaskId: 'canon-other', title: 'Other project task', channelId: 'chan-o' },
        ],
      } as any,
    });
    const res = await app2.request('/projects/p1/repo/worktrees');
    const body = await res.json();
    expect(body.data.worktrees[0].task).toEqual({ id: 'local-pl', title: 'Projectless task', channelId: 'chan-pl' });
  });

  it('GET worktrees is 503 when the worktree manager or metrics service is unavailable', async () => {
    const app2 = worktreesApp({ projectService: { get: () => ({ startingFolder: '/proj' }) } as any });
    const res = await app2.request('/projects/p1/repo/worktrees');
    expect(res.status).toBe(503);
  });

  // ── Bulk delete ──────────────────────────────────────────────────────────
  it('DELETE worktrees removes only listed branches, at their real path, and tears down their jobs', async () => {
    const deletedAt: Array<{ worktreePath: string; branch: string; base: string }> = [];
    const stoppedJobs: string[] = [];
    const clearedJobs: string[] = [];
    const emitted: Array<[string, unknown, string]> = [];
    const reclaimed: string[] = [];
    const app2 = worktreesApp({
      projectService: { get: (id: string) => (id === 'p1' ? { startingFolder: '/proj' } : null) } as any,
      worktreeManager: {
        list: async () => [
          // A worktree living OUTSIDE ~/worktrees/ — we must delete it at the
          // path list() reports, not a slug-recomputed one.
          { branch: 'ticket-aaaa1111', worktreePath: '/custom/place/aaaa', headCommit: 'a' },
          { branch: 'ticket-bbbb2222', worktreePath: '/wt/ticket-bbbb2222', headCommit: 'b' },
        ],
        deleteAt: async (worktreePath: string, branch: string, base: string) => {
          deletedAt.push({ worktreePath, branch, base });
        },
        reclaimSpace: async (repo: string) => { reclaimed.push(repo); },
      } as any,
      jobService: {
        listByProject: () => [
          { id: 'job-1', gitBranch: 'ticket-aaaa1111' },
          { id: 'job-2', gitBranch: 'ticket-other' },
        ],
        setGitBranch: (id: string) => { clearedJobs.push(id); return { id }; },
        get: (id: string) => ({ id }),
      } as any,
      prPreviewService: { stopForJob: (id: string) => { stoppedJobs.push(id); } } as any,
      eventBus: { emit: (...args: unknown[]) => { emitted.push(args as [string, unknown, string]); } } as any,
    });
    const res = await app2.request('/projects/p1/repo/worktrees', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ branches: ['ticket-aaaa1111', 'not-a-worktree'] }),
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.deleted).toEqual(['ticket-aaaa1111']);
    // A branch that isn't a currently-listed worktree is refused, never acted on.
    expect(body.data.failed).toEqual([{ branch: 'not-a-worktree', error: 'Not a managed worktree' }]);
    expect(deletedAt).toEqual([{ worktreePath: '/custom/place/aaaa', branch: 'ticket-aaaa1111', base: '/proj' }]);
    // Only the job on the deleted branch is torn down.
    expect(stoppedJobs).toEqual(['job-1']);
    expect(clearedJobs).toEqual(['job-1']);
    // Only the job on the deleted branch produces a job:change.
    expect(emitted.filter(([event]) => event === 'job:change')).toHaveLength(1);
    // …and the deleted branch's cached merge status is invalidated, so clients
    // stop trusting what they hold for a branch that no longer exists.
    expect(emitted).toContainEqual(['branch-status:invalidated', { projectId: 'p1', branches: ['ticket-aaaa1111'] }]);
    // Space is reclaimed once (git gc) since at least one worktree was removed.
    expect(reclaimed).toEqual(['/proj']);
  });

  it('DELETE worktrees continues past a per-branch failure and reports it', async () => {
    const app2 = worktreesApp({
      projectService: { get: () => ({ startingFolder: '/proj' }) } as any,
      worktreeManager: {
        list: async () => [
          { branch: 'wt-a', worktreePath: '/wt/a', headCommit: 'a' },
          { branch: 'wt-b', worktreePath: '/wt/b', headCommit: 'b' },
        ],
        deleteAt: async (_p: string, branch: string) => {
          if (branch === 'wt-a') throw new Error('locked');
        },
        reclaimSpace: async () => {},
      } as any,
      jobService: { listByProject: () => [] } as any,
    });
    const res = await app2.request('/projects/p1/repo/worktrees', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ branches: ['wt-a', 'wt-b'] }),
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.deleted).toEqual(['wt-b']);
    expect(body.data.failed).toEqual([{ branch: 'wt-a', error: 'locked' }]);
  });

  it('DELETE worktrees does not gc when nothing was deleted', async () => {
    let reclaimCalls = 0;
    const app2 = worktreesApp({
      projectService: { get: () => ({ startingFolder: '/proj' }) } as any,
      worktreeManager: {
        list: async () => [{ branch: 'wt-a', worktreePath: '/wt/a', headCommit: 'a' }],
        deleteAt: async () => {},
        reclaimSpace: async () => { reclaimCalls += 1; },
      } as any,
      jobService: { listByProject: () => [] } as any,
    });
    // Only an unknown branch → nothing removed → no gc.
    const res = await app2.request('/projects/p1/repo/worktrees', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ branches: ['ghost'] }),
    });
    const body = await res.json();
    expect(body.data.deleted).toEqual([]);
    expect(body.data.failed).toEqual([{ branch: 'ghost', error: 'Not a managed worktree' }]);
    expect(reclaimCalls).toBe(0);
  });

  it('DELETE worktrees rejects an empty branch list with 400', async () => {
    const app2 = worktreesApp({
      projectService: { get: () => ({ startingFolder: '/proj' }) } as any,
      worktreeManager: { list: async () => [] } as any,
    });
    const res = await app2.request('/projects/p1/repo/worktrees', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ branches: [] }),
    });
    expect(res.status).toBe(400);
  });
});
