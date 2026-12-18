import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createJobRoutes } from './jobs.js';
import type { RouteDeps, Variables } from './deps.js';
import { createJobReadyToken } from '../../services/jobReadyToken.js';
import { GitError } from '../../services/git/gitExec.js';

function makeApp(options: { authMode?: 'none' | 'token'; withUser?: boolean; worktreeHead?: string | Error; auditAwaitingReport?: boolean } = {}) {
  const job = {
    id: 'job_1',
    name: 'Implement export',
    status: 'working',
    statusSummary: null,
    projectId: 'project_1',
    todoId: 'todo_1',
    gitBranch: 'feat/export',
    gitWorktreePath: options.worktreeHead !== undefined ? '/wt/feat-export' : null,
  } as any;

  const jobService = {
    get: vi.fn((id: string) => (id === job.id ? job : null)),
    updateStatus: vi.fn((id: string, status: string, fields?: Record<string, unknown>) => {
      if (id !== job.id) return null;
      Object.assign(job, { status }, fields ?? {});
      return job;
    }),
    recordReadyHead: vi.fn((id: string, sha: string) => {
      if (id !== job.id) return null;
      job.readyHeadSha = sha;
      return job;
    }),
  };
  const worktreeManager = options.worktreeHead === undefined ? undefined : {
    headSha: vi.fn(async () => {
      if (options.worktreeHead instanceof Error) throw options.worktreeHead;
      return options.worktreeHead as string;
    }),
  };
  const onSetJobStatus = vi.fn((id: string, status: string, summary: string) => {
    if (id === job.id) Object.assign(job, { status, statusSummary: summary, result: summary });
  });
  const taskReadService = {
    get: vi.fn(async (id: string) => (
      id === 'todo_1'
        ? { id: 'todo_1', canonicalTaskId: 'task_1', status: 'in_progress' }
        : null
    )),
  };
  const canonicalTaskApi = {
    // Typed with the real 3-arg signature (taskId, body, opts?) so the tests that
    // override it to drive the `onPrResult` callback type-check cleanly.
    updateTask: vi.fn(
      async (
        _taskId: string,
        _body: Record<string, unknown>,
        _opts?: { onPrResult?: (result: unknown) => void },
      ) => ({ id: 'task_1' }),
    ),
    requestPullRequest: vi.fn(async () => ({ status: 'opened', prNumber: 42, url: 'https://github.com/acme/app/pull/42' })),
  };
  const projectService = {
    get: vi.fn(() => ({ id: 'project_1', name: 'Web app' })),
  };
  const prAuditService = {
    auditForReadyJob: vi.fn(),
    maybeAuditForJob: vi.fn(),
  };
  const roleService = {
    resolveAgentPermissions: vi.fn(() => ({
      manage_jobs: true,
      administrator: false,
    })),
  };
  const deps = {
    config: {
      authMode: options.authMode ?? 'token',
      serverId: 'ws_test',
      serverToken: null,
      staticToken: null,
      dataDir: '/tmp/runhq-test',
    },
    roleService,
    jobService,
    taskReadService,
    canonicalTaskApi,
    projectService,
    prAuditService,
    gitCredentialSecret: 'secret',
    onSetJobStatus,
    worktreeManager,
    ...(options.auditAwaitingReport !== undefined
      ? { deployService: { auditJobAwaitingReport: vi.fn(() => options.auditAwaitingReport), receiveAuditJobReport: vi.fn() } }
      : {}),
  } as unknown as RouteDeps;

  const app = new Hono<{ Variables: Variables }>();
  if (options.withUser) {
    app.use('*', async (c, next) => {
      c.set('userId', 'user_1');
      c.set('userName', 'User');
      c.set('userEmail', 'user@example.com');
      c.set('isOwner', false);
      await next();
    });
  }
  app.route('', createJobRoutes(deps));
  return { app, job, jobService, worktreeManager, onSetJobStatus, roleService, taskReadService, canonicalTaskApi, prAuditService, projectService };
}

describe('jobs ready-for-review route', () => {
  it('marks a job completed when called with its scoped token', async () => {
    const { app, job, onSetJobStatus, canonicalTaskApi } = makeApp();
    const token = createJobReadyToken(job.id, 'secret');

    const res = await app.request(`/jobs/${job.id}/ready-for-review`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-RunHQ-Job-Token': token,
      },
      body: JSON.stringify({ summary: 'Implemented CSV export' }),
    });

    expect(res.status).toBe(200);
    expect(canonicalTaskApi.updateTask).toHaveBeenCalledWith('task_1', {
      status: 'done',
      readyForReview: true,
      // The branch being declared ready travels with the signal, so the BE can
      // scope its `ready_for_review_at` stamp to it — that stamp is what lets
      // GitHub's push webhook open the PR ready rather than as a locked draft
      // when the signal wins the race with the webhook.
      readyForReviewBranch: job.gitBranch ?? null,
      workspaceProjectId: 'project_1',
      workspaceProjectName: 'Web app',
    }, expect.objectContaining({ onPrResult: expect.any(Function) }));
    expect(onSetJobStatus).toHaveBeenCalledWith(job.id, 'completed', 'Implemented CSV export');
    expect((await res.json()).data.status).toBe('completed');
  });

  it('refuses a deploy audit job whose report is not in, telling its coder how to send it', async () => {
    const { app, job, onSetJobStatus, canonicalTaskApi } = makeApp({ auditAwaitingReport: true });
    const res = await app.request(`/jobs/${job.id}/ready-for-review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-RunHQ-Job-Token': createJobReadyToken(job.id, 'secret') },
      body: JSON.stringify({ summary: 'Audit done' }),
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ success: false, code: 'audit_report_missing' });
    expect(body.error).toContain('runhq audit report');
    expect(onSetJobStatus).not.toHaveBeenCalled();
    expect(canonicalTaskApi.updateTask).not.toHaveBeenCalled();
  });

  it('lets a deploy audit job whose report is in call itself ready', async () => {
    const { app, job } = makeApp({ auditAwaitingReport: false });
    const res = await app.request(`/jobs/${job.id}/ready-for-review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-RunHQ-Job-Token': createJobReadyToken(job.id, 'secret') },
      body: JSON.stringify({ summary: 'Audit done' }),
    });
    expect(res.status).toBe(200);
  });

  it('fires the explicit PR audit trigger as a direct consequence of the ready signal', async () => {
    const { app, job, prAuditService } = makeApp();
    const token = createJobReadyToken(job.id, 'secret');

    const res = await app.request(`/jobs/${job.id}/ready-for-review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-RunHQ-Job-Token': token },
      body: JSON.stringify({ summary: 'Implemented CSV export' }),
    });

    expect(res.status).toBe(200);
    // The audit is kicked off by the ready-for-review CALL, not left to depend on
    // the deferred job:change re-reading a mutable status.
    expect(prAuditService.auditForReadyJob).toHaveBeenCalledTimes(1);
    expect(prAuditService.auditForReadyJob.mock.calls[0][0]).toMatchObject({ id: job.id, status: 'completed' });
  });

  it('does NOT fire the audit trigger when the ready sync fails (nothing was declared ready)', async () => {
    const { app, job, prAuditService, canonicalTaskApi } = makeApp();
    canonicalTaskApi.updateTask.mockRejectedValueOnce(new Error('BE unavailable'));
    const token = createJobReadyToken(job.id, 'secret');

    const res = await app.request(`/jobs/${job.id}/ready-for-review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-RunHQ-Job-Token': token },
      body: JSON.stringify({ summary: 'Implemented CSV export' }),
    });

    expect(res.status).toBe(502);
    expect(prAuditService.auditForReadyJob).not.toHaveBeenCalled();
  });

  it('rejects an invalid scoped token when the caller has no user permission', async () => {
    const { app, job, onSetJobStatus } = makeApp({ authMode: 'token' });

    const res = await app.request(`/jobs/${job.id}/ready-for-review`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-RunHQ-Job-Token': 'bad-token',
      },
      body: JSON.stringify({ summary: 'Done' }),
    });

    expect(res.status).toBe(403);
    expect(onSetJobStatus).not.toHaveBeenCalled();
  });

  it('allows a manage_jobs caller without a scoped token', async () => {
    const { app, job, onSetJobStatus, roleService } = makeApp({ authMode: 'token', withUser: true });

    const res = await app.request(`/jobs/${job.id}/ready-for-review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ summary: 'Reviewed and ready' }),
    });

    expect(res.status).toBe(200);
    expect(roleService.resolveAgentPermissions).toHaveBeenCalled();
    expect(onSetJobStatus).toHaveBeenCalledWith(job.id, 'completed', 'Reviewed and ready');
  });

  it('does not mark the job completed when the explicit ready sync fails', async () => {
    const { app, job, onSetJobStatus, canonicalTaskApi } = makeApp();
    canonicalTaskApi.updateTask.mockRejectedValueOnce(new Error('BE unavailable'));
    const token = createJobReadyToken(job.id, 'secret');

    const res = await app.request(`/jobs/${job.id}/ready-for-review`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-RunHQ-Job-Token': token,
      },
      body: JSON.stringify({ summary: 'Implemented CSV export' }),
    });

    expect(res.status).toBe(502);
    expect(onSetJobStatus).not.toHaveBeenCalled();
    expect(job.status).toBe('working');
  });
});

describe('jobs open-pr route', () => {
  it('returns success with the PR number when a PR is opened', async () => {
    const { app, job, canonicalTaskApi } = makeApp();
    const token = createJobReadyToken(job.id, 'secret');

    const res = await app.request(`/jobs/${job.id}/open-pr`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-RunHQ-Job-Token': token },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(200);
    expect(canonicalTaskApi.requestPullRequest).toHaveBeenCalledWith('task_1');
    const json = await res.json();
    expect(json).toMatchObject({ success: true, prNumber: 42 });
  });

  it('surfaces the real reason (no silent failure) when the BE skips opening a PR', async () => {
    const { app, job, canonicalTaskApi } = makeApp();
    canonicalTaskApi.requestPullRequest.mockResolvedValueOnce({
      status: 'skipped',
      reason: 'No pushed commits found for this branch yet — commit and push your changes, then try again.',
    } as any);
    const token = createJobReadyToken(job.id, 'secret');

    const res = await app.request(`/jobs/${job.id}/open-pr`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-RunHQ-Job-Token': token },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(false);
    expect(json.error).toContain('No pushed commits');
  });

  it('persists the PR-open failure onto the job when a linked branch job is marked ready but no PR opens', async () => {
    const { app, job, jobService, canonicalTaskApi, projectService } = makeApp();
    // Linked project + the ready path returns a skip (the reported bug: link
    // broke, push silently failed, so no PR).
    projectService.get.mockReturnValue({ id: 'project_1', name: 'Web app', github: { installationId: 1, repoOwner: 'acme', repoName: 'app' } } as any);
    canonicalTaskApi.updateTask.mockImplementationOnce(async (_id: string, _body: unknown, opts?: { onPrResult?: (r: unknown) => void }) => {
      opts?.onPrResult?.({ status: 'skipped', reason: 'This project is no longer connected to a GitHub repository, so a pull request can’t be opened. Reconnect GitHub for the project and try again.' });
      return { id: 'task_1' } as any;
    });
    const token = createJobReadyToken(job.id, 'secret');

    const res = await app.request(`/jobs/${job.id}/ready-for-review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-RunHQ-Job-Token': token },
      body: JSON.stringify({ summary: 'Implemented export' }),
    });

    expect(res.status).toBe(200);
    expect(job.error).toMatch(/reconnect github/i);
    // The warning is written via updateStatus with the { error } field.
    expect(jobService.updateStatus).toHaveBeenCalledWith(job.id, 'completed', { error: expect.stringMatching(/reconnect github/i) });
  });

  it('clears a stale job.error when the PR opens successfully on ready', async () => {
    const { app, job, canonicalTaskApi, projectService } = makeApp();
    job.error = 'RunHQ is no longer authorized to push to this repository. Reconnect GitHub.';
    projectService.get.mockReturnValue({ id: 'project_1', name: 'Web app', github: { installationId: 1, repoOwner: 'acme', repoName: 'app' } } as any);
    canonicalTaskApi.updateTask.mockImplementationOnce(async (_id: string, _body: unknown, opts?: { onPrResult?: (r: unknown) => void }) => {
      opts?.onPrResult?.({ status: 'opened', prNumber: 9, url: 'https://github.com/acme/app/pull/9' });
      return { id: 'task_1' } as any;
    });
    const token = createJobReadyToken(job.id, 'secret');

    const res = await app.request(`/jobs/${job.id}/ready-for-review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-RunHQ-Job-Token': token },
      body: JSON.stringify({ summary: 'Implemented export' }),
    });

    expect(res.status).toBe(200);
    expect(job.error).toBeNull();
  });
  it('does not un-deploy a shipped task when the coder signals ready again', async () => {
    // `runhq ready-for-review` runs at the end of every ticket, including one
    // resumed on already-shipped work. Hard-writing `done` there would discard
    // the deploy pipeline's `deployed:<env>` promotion for good.
    const { app, job, canonicalTaskApi, taskReadService, projectService } = makeApp();
    taskReadService.get.mockResolvedValue({ id: 'todo_1', canonicalTaskId: 'task_1', status: 'deployed:denv_prod' } as any);
    projectService.get.mockReturnValue({
      id: 'project_1',
      name: 'Web app',
      deployConfig: { environments: [{ id: 'denv_stg', name: 'staging' }, { id: 'denv_prod', name: 'production' }] },
    } as any);
    const token = createJobReadyToken(job.id, 'secret');

    const res = await app.request(`/jobs/${job.id}/ready-for-review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-RunHQ-Job-Token': token },
      body: JSON.stringify({ summary: 'Follow-up tweak' }),
    });

    expect(res.status).toBe(200);
    expect(canonicalTaskApi.updateTask).toHaveBeenCalledWith(
      'task_1',
      expect.objectContaining({ status: 'deployed:denv_prod' }),
      expect.anything(),
    );
    // The job itself still completes — only the task status is left alone.
    expect((await res.json()).data.status).toBe('completed');
  });
});

// The declaration names a commit: auto-merge holds it against the PR's head,
// which is what lets a finished round merge after the activity monitor
// re-guesses the coder at its prompt as `working` / `needs_help`.
describe('jobs ready-for-review route — the declared commit', () => {
  const post = (app: Hono<{ Variables: Variables }>, jobId: string) => app.request(`/jobs/${jobId}/ready-for-review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-RunHQ-Job-Token': createJobReadyToken(jobId, 'secret') },
    body: JSON.stringify({ summary: 'Done' }),
  });

  it('records the worktree’s HEAD as the commit declared ready, before the completed broadcast', async () => {
    const { app, job, jobService, onSetJobStatus } = makeApp({ worktreeHead: 'abc123' });
    const res = await post(app, job.id);
    expect(res.status).toBe(200);
    expect(jobService.recordReadyHead).toHaveBeenCalledWith(job.id, 'abc123');
    expect(jobService.recordReadyHead.mock.invocationCallOrder[0]).toBeLessThan(onSetJobStatus.mock.invocationCallOrder[0]);
  });

  it('still completes when the head cannot be read', async () => {
    const { app, job, jobService, onSetJobStatus } = makeApp({ worktreeHead: new Error('not a git repository') });
    const res = await post(app, job.id);
    expect(res.status).toBe(200);
    expect(jobService.recordReadyHead).not.toHaveBeenCalled();
    expect(onSetJobStatus).toHaveBeenCalledWith(job.id, 'completed', 'Done');
  });
});

/**
 * A customer ticket's job holds no git credential (gitCredential.ts), so its own `git push` is refused and, before
 * this, its branch never reached GitHub: no pull request, no Merge button (the
 * job's credential request got 403 → "could not read Username", ready-for-review still "succeeded"). The server pushes it.
 */
describe('jobs ready-for-review — a job that cannot push its own branch', () => {
  function untrustedApp(push: () => Promise<'pushed' | 'empty'>) {
    const made = makeApp({ worktreeHead: 'abc123' });
    made.job.untrusted = true;
    made.projectService.get.mockReturnValue({ id: 'project_1', name: 'Web app', baseBranch: 'main', github: { defaultBranch: 'main' } } as any);
    const pushJobBranch = vi.fn(push);
    (made.worktreeManager as any).pushJobBranch = pushJobBranch;
    return { ...made, pushJobBranch };
  }
  const ready = (app: Hono<{ Variables: Variables }>, jobId: string) => app.request(`/jobs/${jobId}/ready-for-review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-RunHQ-Job-Token': createJobReadyToken(jobId, 'secret') },
    body: JSON.stringify({ summary: 'Implemented it' }),
  });

  it('pushes the job’s branch before the BE is told it is ready', async () => {
    const { app, job, pushJobBranch, canonicalTaskApi } = untrustedApp(async () => 'pushed');
    const res = await ready(app, job.id);
    expect(res.status).toBe(200);
    expect(pushJobBranch).toHaveBeenCalledWith('/wt/feat-export', 'feat/export', 'main');
    expect(pushJobBranch.mock.invocationCallOrder[0]).toBeLessThan(canonicalTaskApi.updateTask.mock.invocationCallOrder[0]);
    expect(await res.json()).toMatchObject({ success: true, pushed: { branch: 'feat/export' } });
  });

  it('a failed push is the warning the job shows, and the job is still ready', async () => {
    const { app, job, onSetJobStatus } = untrustedApp(async () => { throw new GitError('git push failed', '! [rejected] feat/export -> feat/export (fetch first)'); });
    const res = await ready(app, job.id);
    expect(res.status).toBe(200);
    expect(onSetJobStatus).toHaveBeenCalledWith(job.id, 'completed', 'Implemented it');
    expect(job.error).toBe('RunHQ couldn’t push feat/export to GitHub: ! [rejected] feat/export -> feat/export (fetch first)');
    expect((await res.json()).pushError).toBe(job.error);
  });

  it('a trusted job pushes for itself: the server does not', async () => {
    const { app, job, pushJobBranch } = untrustedApp(async () => 'pushed');
    job.untrusted = false;
    await ready(app, job.id);
    expect(pushJobBranch).not.toHaveBeenCalled();
  });

  it('nothing is pushed for a project with no GitHub link', async () => {
    const { app, job, pushJobBranch, projectService } = untrustedApp(async () => 'pushed');
    projectService.get.mockReturnValue({ id: 'project_1', name: 'Web app' } as any);
    await ready(app, job.id);
    expect(pushJobBranch).not.toHaveBeenCalled();
  });
});

