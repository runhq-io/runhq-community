import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createJobRoutes } from './jobs.js';
import type { RouteDeps, Variables } from './deps.js';
import { createJobReadyToken } from '../../services/jobReadyToken.js';
import type { BranchWorkState } from '@runhq/server-protocol';

/**
 * Exercises the /open-pr preflight: before asking the BE to open a PR, the route
 * inspects the workspace's own git (via worktreeManager.getBranchWorkState). When
 * the branch has unpushed work it tells the client to open the commit-&-push
 * dialog; when the caller confirms (sends a commitMessage) it commits + pushes
 * before opening the PR. Real git is covered in WorktreeManager.workState.test;
 * here the manager is stubbed so we assert the ROUTE's orchestration + contract.
 */
function makeApp(opts: {
  workState?: BranchWorkState | null;
  gitWorktreePath?: string | null;
  requestPullRequest?: () => Promise<any>;
} = {}) {
  const job = {
    id: 'job_1',
    name: 'Implement export',
    status: 'working',
    projectId: 'project_1',
    todoId: 'todo_1',
    gitWorktreePath: 'gitWorktreePath' in opts ? opts.gitWorktreePath : '/home/worktrees/ticket-abc',
    gitBranch: 'ticket-abc',
  } as any;

  const jobService = { get: vi.fn((id: string) => (id === job.id ? job : null)) };
  const taskReadService = {
    get: vi.fn(async () => ({ id: 'todo_1', canonicalTaskId: 'task_1', status: 'in_progress' })),
  };
  const canonicalTaskApi = {
    requestPullRequest: vi.fn(opts.requestPullRequest ?? (async () => ({ status: 'opened', prNumber: 42, url: 'https://github.com/acme/app/pull/42' }))),
  };
  const projectService = {
    get: vi.fn(() => ({ id: 'project_1', name: 'Web app', github: { defaultBranch: 'master' } })),
  };
  const worktreeManager = {
    getBranchWorkState: vi.fn(async () => ('workState' in opts ? opts.workState : null)),
    commit: vi.fn(async () => 'deadbeef'),
    push: vi.fn(async () => undefined),
    pushJobBranch: vi.fn(async () => 'pushed' as const),
  };
  const roleService = {
    resolveAgentPermissions: vi.fn(() => ({ manage_jobs: true, administrator: false })),
  };
  const deps = {
    config: { authMode: 'token', serverId: 'ws_test', serverToken: null, staticToken: null, dataDir: '/tmp/runhq-test' },
    roleService,
    jobService,
    taskReadService,
    canonicalTaskApi,
    projectService,
    worktreeManager,
    gitCredentialSecret: 'secret',
  } as unknown as RouteDeps;

  const app = new Hono<{ Variables: Variables }>();
  app.route('', createJobRoutes(deps));
  return { app, job, worktreeManager, canonicalTaskApi };
}

const state = (classification: BranchWorkState['classification'], over: Partial<BranchWorkState> = {}): BranchWorkState => ({
  branch: 'ticket-abc', uncommittedFiles: classification === 'uncommitted' ? 3 : 0,
  aheadOfBase: classification === 'empty' ? 0 : 2, pushedUpToDate: classification === 'pushed', classification, ...over,
});

const openPr = (app: Hono<any>, jobId: string, body: Record<string, unknown> = {}) =>
  app.request(`/jobs/${jobId}/open-pr`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-RunHQ-Job-Token': createJobReadyToken(jobId, 'secret') },
    body: JSON.stringify(body),
  });

describe('open-pr preflight', () => {
  it('uncommitted work → needs_push, does NOT open a PR yet', async () => {
    const { app, canonicalTaskApi } = makeApp({ workState: state('uncommitted') });
    const res = await openPr(app, 'job_1');
    const json = await res.json();
    expect(json).toMatchObject({ success: false, code: 'needs_push' });
    expect(json.workState.classification).toBe('uncommitted');
    expect(canonicalTaskApi.requestPullRequest).not.toHaveBeenCalled();
  });

  it('unpushed commits → needs_push', async () => {
    const { app, canonicalTaskApi } = makeApp({ workState: state('unpushed') });
    const json = await (await openPr(app, 'job_1')).json();
    expect(json).toMatchObject({ success: false, code: 'needs_push' });
    expect(canonicalTaskApi.requestPullRequest).not.toHaveBeenCalled();
  });

  it('empty branch → empty code, never opens a PR', async () => {
    const { app, canonicalTaskApi } = makeApp({ workState: state('empty') });
    const json = await (await openPr(app, 'job_1')).json();
    expect(json).toMatchObject({ success: false, code: 'empty' });
    expect(canonicalTaskApi.requestPullRequest).not.toHaveBeenCalled();
  });

  it('confirm on uncommitted → commit + push + open PR', async () => {
    const { app, worktreeManager, canonicalTaskApi } = makeApp({ workState: state('uncommitted') });
    const json = await (await openPr(app, 'job_1', { commitMessage: 'WIP: export' })).json();
    expect(worktreeManager.commit).toHaveBeenCalledWith('/home/worktrees/ticket-abc', 'WIP: export');
    expect(worktreeManager.pushJobBranch).toHaveBeenCalledWith('/home/worktrees/ticket-abc', 'ticket-abc', null);
    expect(canonicalTaskApi.requestPullRequest).toHaveBeenCalledWith('task_1');
    expect(json).toMatchObject({ success: true, prNumber: 42 });
  });

  it('confirm on unpushed → push only (no new commit) + open PR', async () => {
    const { app, worktreeManager, canonicalTaskApi } = makeApp({ workState: state('unpushed') });
    await openPr(app, 'job_1', { commitMessage: 'WIP: export' });
    expect(worktreeManager.commit).not.toHaveBeenCalled();
    expect(worktreeManager.pushJobBranch).toHaveBeenCalledOnce();
    expect(canonicalTaskApi.requestPullRequest).toHaveBeenCalledWith('task_1');
  });

  it('confirm on empty → refuses, still never commits/pushes', async () => {
    const { app, worktreeManager } = makeApp({ workState: state('empty') });
    const json = await (await openPr(app, 'job_1', { commitMessage: 'WIP' })).json();
    expect(json).toMatchObject({ success: false, code: 'empty' });
    expect(worktreeManager.commit).not.toHaveBeenCalled();
    expect(worktreeManager.pushJobBranch).not.toHaveBeenCalled();
  });

  it('a push failure surfaces the git error, no PR opened', async () => {
    const { app, worktreeManager, canonicalTaskApi } = makeApp({ workState: state('uncommitted') });
    worktreeManager.pushJobBranch.mockRejectedValueOnce(new Error('Permission denied (publickey)'));
    const json = await (await openPr(app, 'job_1', { commitMessage: 'WIP' })).json();
    expect(json.success).toBe(false);
    expect(json.error).toContain('Permission denied');
    expect(canonicalTaskApi.requestPullRequest).not.toHaveBeenCalled();
  });

  it('already pushed → skips the dialog and opens the PR directly', async () => {
    const { app, worktreeManager, canonicalTaskApi } = makeApp({ workState: state('pushed') });
    const json = await (await openPr(app, 'job_1')).json();
    expect(worktreeManager.pushJobBranch).not.toHaveBeenCalled();
    expect(canonicalTaskApi.requestPullRequest).toHaveBeenCalledWith('task_1');
    expect(json).toMatchObject({ success: true, prNumber: 42 });
  });

  it('pushed branch with a dirty worktree → still opens the PR directly', async () => {
    // The agent committed + pushed everything, but the worktree still holds an
    // incidental dirty file. The route keys off `classification`, not raw
    // dirtiness, so this must NOT be turned into a "commit, push & open PR"
    // dialog — the commits are already on the remote.
    const { app, worktreeManager, canonicalTaskApi } = makeApp({
      workState: state('pushed', { uncommittedFiles: 1 }),
    });
    const json = await (await openPr(app, 'job_1')).json();
    expect(worktreeManager.commit).not.toHaveBeenCalled();
    expect(worktreeManager.pushJobBranch).not.toHaveBeenCalled();
    expect(canonicalTaskApi.requestPullRequest).toHaveBeenCalledWith('task_1');
    expect(json).toMatchObject({ success: true, prNumber: 42 });
  });

  it('confirm still commits the tree when the branch turned pushed between clicks', async () => {
    // Race: the preflight said 'uncommitted' so the user confirmed "Commit, push
    // & open PR", but by the time they clicked, the agent had pushed and the tree
    // held NEW edits — recomputing gives 'pushed'. A commitMessage only ever comes
    // from that confirmed dialog, so it is explicit "commit my working tree"
    // intent: it must be honoured against the tree's real state, not silently
    // dropped because the advisory label moved on.
    const { app, worktreeManager, canonicalTaskApi } = makeApp({
      workState: state('pushed', { uncommittedFiles: 2 }),
    });
    const json = await (await openPr(app, 'job_1', { commitMessage: 'WIP: export' })).json();
    expect(worktreeManager.commit).toHaveBeenCalledWith('/home/worktrees/ticket-abc', 'WIP: export');
    expect(worktreeManager.pushJobBranch).toHaveBeenCalledWith('/home/worktrees/ticket-abc', 'ticket-abc', null);
    expect(canonicalTaskApi.requestPullRequest).toHaveBeenCalledWith('task_1');
    expect(json).toMatchObject({ success: true, prNumber: 42 });
  });

  it('confirm on a clean already-pushed branch commits nothing', async () => {
    // Counterpart: same race, but the tree went CLEAN. There is nothing to commit,
    // so the message is a no-op and an empty commit is never created.
    const { app, worktreeManager, canonicalTaskApi } = makeApp({ workState: state('pushed') });
    await openPr(app, 'job_1', { commitMessage: 'WIP: export' });
    expect(worktreeManager.commit).not.toHaveBeenCalled();
    expect(canonicalTaskApi.requestPullRequest).toHaveBeenCalledWith('task_1');
  });

  it('a confirmed push-only never commits, even if the tree went dirty meanwhile', async () => {
    // The user confirmed "Push & open PR" on a clean 'unpushed' branch, so they
    // authorized a push and nothing else. If the agent dirties the tree before
    // the server reads it, those files must NOT be swept into a commit the user
    // never agreed to — confirmation and commit-authorization are separate.
    const { app, worktreeManager, canonicalTaskApi } = makeApp({
      workState: state('pushed', { uncommittedFiles: 2 }),
    });
    const json = await (await openPr(app, 'job_1', { confirmed: true })).json();
    expect(worktreeManager.commit).not.toHaveBeenCalled();
    expect(worktreeManager.pushJobBranch).toHaveBeenCalledWith('/home/worktrees/ticket-abc', 'ticket-abc', null);
    expect(canonicalTaskApi.requestPullRequest).toHaveBeenCalledWith('task_1');
    expect(json).toMatchObject({ success: true, prNumber: 42 });
  });

  it('a confirmed push-only on a still-unpushed dirty branch pushes without committing', async () => {
    // Same consent rule when the race lands on 'uncommitted' instead of 'pushed'
    // — the old classification-keyed code committed here too.
    const { app, worktreeManager } = makeApp({ workState: state('uncommitted') });
    await openPr(app, 'job_1', { confirmed: true });
    expect(worktreeManager.commit).not.toHaveBeenCalled();
    expect(worktreeManager.pushJobBranch).toHaveBeenCalledOnce();
  });

  it('no worktree on disk → falls back to BE, tags no_pushed_commits', async () => {
    const { app } = makeApp({
      gitWorktreePath: null,
      requestPullRequest: async () => ({ status: 'skipped', reason: 'No pushed commits found for this branch yet — commit and push your changes, then try again.' }),
    });
    const json = await (await openPr(app, 'job_1')).json();
    expect(json).toMatchObject({ success: false, code: 'no_pushed_commits' });
  });
});
