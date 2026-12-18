import { describe, it, expect, vi } from 'vitest';
import type { AutoMergeStatus, Job, PrAudit, Project, RepoPullRequest, Todo } from '@runhq/server-protocol';
import { AutoMergeService, AUTO_MERGE_RETRY_DELAYS_MS, AUTO_MERGE_SETTLE_RECHECK_MS } from './AutoMergeService.js';
import Database from 'better-sqlite3';
import { JobPrivacy, NOTHING_PRIVATE, type JobActGuard } from '../privacy/JobPrivacy.js';
import { PrMergeRegistry } from './PrMergeRegistry.js';
import { ServerEventBus } from '../../events/ServerEventBus.js';
import type { FollowupActivityRecorder } from './githubJobFollowup.js';

// The merge runs through the REAL executor (executeMergePullRequest) and the REAL
// in-flight registry — only GitHub, git and the task read are faked — so what is
// asserted is what the Merge button would have done.
function makeDeps(opts: {
  privacy?: JobActGuard;
  midTurn?: string | null;
  project?: Partial<Project>;
  /** Wire the draft promoter (markPullRequestReady). Off by default: most tests are about other gates. */
  markReady?: boolean;
  github?: Partial<NonNullable<Project['github']>>;
  jobStatus?: Job['status'];
  taskStatus?: Todo['status'];
  task?: Partial<Todo>;
  job?: Partial<Job>;
  pr?: Partial<RepoPullRequest> | null;
  conflicts?: boolean | null;
  audit?: Partial<PrAudit> | null;
} = {}) {
  const state = {
    jobStatus: opts.jobStatus ?? 'completed',
    readyHeadSha: (opts.job?.readyHeadSha ?? null) as string | null,
    taskStatus: opts.taskStatus ?? 'done',
    pr: opts.pr === null ? null : ({
      number: 7, state: 'open', isDraft: false, headRef: 'ticket-x', baseRef: 'main',
      headSha: 'sha1', headRepo: 'o/r', title: 't', author: 'a', url: 'u', ...opts.pr,
    } as RepoPullRequest),
    conflicts: opts.conflicts ?? false,
    audit: opts.audit === null || opts.audit === undefined ? null : ({
      id: 'a1', projectId: 'p1', prNumber: 7, status: 'completed', verdict: 'pass', headSha: 'sha1', headRef: 'ticket-x', issues: [], ...opts.audit,
    } as unknown as PrAudit),
    mergeError: null as Error | null,
    midTurn: opts.midTurn ?? null as string | null,
  };
  const resolveConflicts = vi.fn(async () => {});
  const markReady = { fail: null as Error | null };
  const markPullRequestReady = vi.fn(async () => {
    if (markReady.fail) throw markReady.fail;
    state.pr = state.pr ? { ...state.pr, isDraft: false } : null;
  });
  const project = {
    id: 'p1', baseBranch: 'main',
    github: {
      installationId: 5, repoOwner: 'o', repoName: 'r', defaultBranch: 'main', linkedAt: 0, linkedByUserId: null,
      autoMergeEnabled: true, autoMergeUserIds: ['lead'], ...opts.github,
    },
    ...opts.project,
  } as unknown as Project;
  const job = () => ({
    id: 'j1', projectId: 'p1', gitBranch: 'ticket-x', todoId: 'todo1', status: state.jobStatus,
    untrusted: false, startedByUserId: 'lead', ownerUserId: 'lead', ...opts.job, readyHeadSha: state.readyHeadSha,
  } as unknown as Job);
  const githubClient = {
    listPullRequests: vi.fn(async () => (state.pr ? [state.pr] : [])),
    getPullRequest: vi.fn(async () => state.pr!),
    mergePullRequest: vi.fn(async () => {
      if (state.mergeError) throw state.mergeError;
      return { merged: true, message: 'Pull Request successfully merged' };
    }),
  };
  const projectRepoService = {
    getBranchSummary: vi.fn(async () => ({ conflictsWithBase: state.conflicts })),
    syncBaseAfterMerge: vi.fn(async () => ({ baseBranch: 'main', outcome: 'fast_forwarded' } as never)),
  };
  const activityRecorder: FollowupActivityRecorder = { record: vi.fn(async () => {}) };
  const announceReadyForReview = vi.fn(async (_job: Job) => {});
  const eventBus = new ServerEventBus();
  const published: AutoMergeStatus[] = [];
  eventBus.on('auto-merge:status', (status) => published.push(status));
  const clock = { t: 1_000_000 };
  const scheduled: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  const svc = new AutoMergeService({
    serverId: 'ws',
    coderMidTurn: () => state.midTurn,
    resolveConflicts,
    markPullRequestReady: opts.markReady ? markPullRequestReady : null,
    announceReadyForReview,
    privacy: opts.privacy ?? NOTHING_PRIVATE,
    projectService: { get: () => project, list: () => [project] },
    jobService: { getByGitBranch: (_s, b) => (b === 'ticket-x' ? job() : null) },
    taskReadService: {
      get: async () => ({ id: 'todo1', status: state.taskStatus, sourceType: 'native', createdBy: 'lead', createdByType: 'member', ...opts.task } as unknown as Todo),
    },
    prAuditService: { get: () => state.audit },
    projectRepoService,
    github: githubClient,
    prMergeRegistry: new PrMergeRegistry({ emit: () => {} }),
    eventBus,
    todoService: { getTodoIdByBranch: () => null },
    activityRecorder,
    schedule: (fn, ms) => {
      const entry = { fn, ms, cancelled: false };
      scheduled.push(entry);
      return () => { entry.cancelled = true; };
    },
    now: () => clock.t,
  });
  return { svc, state, project, job, githubClient, projectRepoService, activityRecorder, eventBus, scheduled, published, clock, resolveConflicts, markPullRequestReady, markReady, announceReadyForReview };
}

describe('AutoMergeService — readiness', () => {
  it('merges a finished job’s ready PR through the Merge button’s executor, and logs it', async () => {
    const { svc, githubClient, projectRepoService, activityRecorder } = makeDeps();
    expect(await svc.evaluate('p1', 'ticket-x')).toBe('merged');
    expect(githubClient.mergePullRequest).toHaveBeenCalledWith({ installationId: 5, owner: 'o', repo: 'r' }, 7, 'merge');
    // Same post-merge work as the button: the local base is fast-forwarded.
    expect(projectRepoService.syncBaseAfterMerge).toHaveBeenCalledWith('p1', 'main');
    expect(activityRecorder.record).toHaveBeenCalledWith(expect.objectContaining({
      todoId: 'todo1', kind: 'merge', trigger: 'auto', prNumber: 7, baseBranch: 'main',
    }));
  });

  it.each([
    ['the project has not opted in', { github: { autoMergeEnabled: false } }, 'off'],
    ['the job is still working', { jobStatus: 'working' as const }, 'job_busy'],
    ['the job is queued to start', { jobStatus: 'queued' as const }, 'job_busy'],
    ['the coder is asking for help', { jobStatus: 'needs_help' as const }, 'job_busy'],
    ['the task is not done', { taskStatus: 'in_progress' as const }, 'task_not_done'],
    ['there is no open PR', { pr: null }, 'no_pr'],
    ['the PR is a draft', { pr: { isDraft: true } }, 'draft'],
    ['the PR comes from a fork', { pr: { headRepo: 'someone/r' } }, 'foreign_head'],
    ['the branch conflicts with base', { conflicts: true }, 'conflicts'],
  ])('does not merge when %s', async (_label, opts, decision) => {
    const { svc, githubClient } = makeDeps(opts as never);
    expect(await svc.evaluate('p1', 'ticket-x')).toBe(decision);
    expect(githubClient.mergePullRequest).not.toHaveBeenCalled();
  });

  it('never merges a private (browser) job’s pull request: that is its member’s alone', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec('CREATE TABLE job_privacy (job_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL, team_visible_at INTEGER, channel_id TEXT, launch_json TEXT); CREATE TABLE private_job_branches (branch TEXT NOT NULL, job_id TEXT NOT NULL, recorded_at INTEGER NOT NULL, PRIMARY KEY (branch, job_id))');
    const privacy = new JobPrivacy(sqlite);
    const { svc, githubClient } = makeDeps({ privacy });
    // Even its own member's job, even when they are on the auto-merge list: only they merge it, by hand.
    privacy.makePrivate('j1', 'lead', 'browser');
    expect(await svc.evaluate('p1', 'ticket-x')).toBe('private_job');
    expect(githubClient.mergePullRequest).not.toHaveBeenCalled();
  });

  // A finished job does not stay `completed`: opening it, the 24h sweep and a
  // restart all settle it to `idle`. Its round is just as over — the task's
  // done is what says so — and holding it as "busy" stranded a production PR
  // (task done, audit passed at head) for days.
  it('merges a finished job that has since settled to idle', async () => {
    const { svc, githubClient } = makeDeps({ jobStatus: 'idle' });
    expect(await svc.evaluate('p1', 'ticket-x')).toBe('merged');
    expect(githubClient.mergePullRequest).toHaveBeenCalledTimes(1);
  });

  it('merges a reviewed task too — it is still awaiting the merge', async () => {
    const { svc } = makeDeps({ taskStatus: 'reviewed' });
    expect(await svc.evaluate('p1', 'ticket-x')).toBe('merged');
  });

  it('probes conflicts against the base the PR targets, not the project default', async () => {
    const { svc, projectRepoService } = makeDeps({ pr: { baseRef: 'release/1.0' } });
    await svc.evaluate('p1', 'ticket-x');
    expect(projectRepoService.getBranchSummary).toHaveBeenCalledWith('p1', 'ticket-x', { baseBranch: 'release/1.0' });
  });

  describe('with audits on', () => {
    const github = { autoMergeEnabled: true, autoAuditEnabled: true };

    it('waits for an audit', async () => {
      const { svc, githubClient } = makeDeps({ github, audit: null });
      expect(await svc.evaluate('p1', 'ticket-x')).toBe('audit_pending');
      expect(githubClient.mergePullRequest).not.toHaveBeenCalled();
    });

    it('does not merge past a failing audit — that is auto-fix’s to act on', async () => {
      const { svc } = makeDeps({ github, audit: { verdict: 'fail' } });
      expect(await svc.evaluate('p1', 'ticket-x')).toBe('audit_pending');
    });

    it('does not trust a pass from an older head', async () => {
      const { svc } = makeDeps({ github, audit: { headSha: 'old' } });
      expect(await svc.evaluate('p1', 'ticket-x')).toBe('audit_pending');
    });

    it('merges once the audit passed at the PR’s current head', async () => {
      const { svc } = makeDeps({ github, audit: {} });
      expect(await svc.evaluate('p1', 'ticket-x')).toBe('merged');
    });
  });

  it('says once per head that conflicts hold the merge when nothing will resolve them', async () => {
    const { svc, activityRecorder, state } = makeDeps({ conflicts: true });
    await svc.evaluate('p1', 'ticket-x');
    await svc.evaluate('p1', 'ticket-x');
    expect(activityRecorder.record).toHaveBeenCalledTimes(1);
    expect(activityRecorder.record).toHaveBeenCalledWith(expect.objectContaining({ kind: 'merge', phase: 'stopped', reason: 'conflicts' }));
    state.pr = { ...state.pr!, headSha: 'sha2' };
    await svc.evaluate('p1', 'ticket-x');
    expect(activityRecorder.record).toHaveBeenCalledTimes(2);
  });

  it('stays quiet about conflicts when auto-resolve will take them', async () => {
    const { svc, activityRecorder } = makeDeps({ conflicts: true, github: { autoMergeEnabled: true, autoResolveConflictsEnabled: true } });
    expect(await svc.evaluate('p1', 'ticket-x')).toBe('conflicts');
    expect(activityRecorder.record).not.toHaveBeenCalled();
  });
});

describe('AutoMergeService — whose work merges itself', () => {
  it.each([
    ['the task was written by someone not on the list', { task: { createdBy: 'newcomer' } }],
    ['someone not on the list started the job', { job: { startedByUserId: 'newcomer' } }],
    ['the job was handed to someone not on the list', { job: { ownerUserId: 'newcomer' } }],
    ['the task came from the public widget', { task: { sourceType: 'widget' as const } }],
    ['the widget ticket’s app user is not on the list', {
      github: { autoMergeEnabled: true, autoMergeUserIds: ['lead'], autoMergeAppUserIds: ['wu-other'] },
      task: { sourceType: 'widget' as const, createdByType: 'external' as const, createdBy: 'wu-reporter' },
      job: { untrusted: true, startedByUserId: null, ownerUserId: null },
    }],
    ['a listed app user’s ticket is run by someone not on the list', {
      github: { autoMergeEnabled: true, autoMergeUserIds: ['lead'], autoMergeAppUserIds: ['wu-reporter'] },
      task: { sourceType: 'widget' as const, createdByType: 'external' as const, createdBy: 'wu-reporter' },
      job: { untrusted: true, startedByUserId: 'newcomer', ownerUserId: null },
    }],
    ['a member’s id is listed as an app user', {
      github: { autoMergeEnabled: true, autoMergeUserIds: [], autoMergeAppUserIds: ['lead'] },
    }],
    ['the task is an error report', { task: { sourceType: 'errors' as const } }],
    ['the job is flagged untrusted', { job: { untrusted: true } }],
    ['the task was created by the system, not a person', { task: { createdByType: 'system' as const, createdBy: null } }],
    ['nobody is on the list yet', { github: { autoMergeEnabled: true, autoMergeUserIds: [] } }],
  ])('leaves it for a manual merge when %s', async (_label, opts) => {
    const { svc, githubClient } = makeDeps(opts as never);
    expect(await svc.evaluate('p1', 'ticket-x')).toBe('not_trusted');
    expect(githubClient.mergePullRequest).not.toHaveBeenCalled();
  });

  it('merges a listed person’s task run by another listed person', async () => {
    const { svc } = makeDeps({ github: { autoMergeEnabled: true, autoMergeUserIds: ['lead', 'cto'] }, job: { startedByUserId: 'cto', ownerUserId: 'cto' } });
    expect(await svc.evaluate('p1', 'ticket-x')).toBe('merged');
  });

  it('merges a listed app user’s widget ticket, though its job is confined', async () => {
    const { svc } = makeDeps({
      github: { autoMergeEnabled: true, autoMergeUserIds: ['lead'], autoMergeAppUserIds: ['wu-reporter'] },
      task: { sourceType: 'widget', createdByType: 'external', createdBy: 'wu-reporter' },
      job: { untrusted: true, startedByUserId: null, ownerUserId: null },
    } as never);
    expect(await svc.evaluate('p1', 'ticket-x')).toBe('merged');
  });

  it('a system-started job is vetted by its task’s author alone', async () => {
    const { svc } = makeDeps({ job: { startedByUserId: null, ownerUserId: null } });
    expect(await svc.evaluate('p1', 'ticket-x')).toBe('merged');
  });
});

describe('AutoMergeService — GitHub refusals', () => {
  it('retries on a backoff at the same head, then hands it back with ONE stopped row', async () => {
    const { svc, state, scheduled, activityRecorder, githubClient } = makeDeps();
    state.mergeError = Object.assign(new Error('Required status check "ci" is expected.'), { status: 405 });

    expect(await svc.evaluate('p1', 'ticket-x')).toBe('refused');
    for (let i = 0; i < AUTO_MERGE_RETRY_DELAYS_MS.length; i++) {
      expect(scheduled[i].ms).toBe(AUTO_MERGE_RETRY_DELAYS_MS[i]);
      expect(await svc.evaluate('p1', 'ticket-x')).toBe('refused');
    }
    expect(scheduled).toHaveLength(AUTO_MERGE_RETRY_DELAYS_MS.length);
    expect(githubClient.mergePullRequest).toHaveBeenCalledTimes(AUTO_MERGE_RETRY_DELAYS_MS.length + 1);
    // A later trigger at the same head is still refused, but logs nothing new.
    await svc.evaluate('p1', 'ticket-x');
    const stopped = vi.mocked(activityRecorder.record).mock.calls.filter(([e]) => e.phase === 'stopped');
    expect(stopped).toHaveLength(1);
    expect(stopped[0][0]).toMatchObject({ kind: 'merge', reason: 'merge_refused', detail: 'Required status check "ci" is expected.' });
  });

  it('a scheduled retry merges once GitHub agrees', async () => {
    const { svc, state, scheduled, githubClient } = makeDeps();
    state.mergeError = Object.assign(new Error('Pull Request is not mergeable'), { status: 405 });
    await svc.evaluate('p1', 'ticket-x');
    state.mergeError = null;
    scheduled[0].fn();
    await vi.waitFor(() => expect(githubClient.mergePullRequest).toHaveBeenCalledTimes(2));
  });

  it('stop() cancels pending retries and settle rechecks (the server is closing)', async () => {
    const { svc, state, scheduled } = makeDeps();
    state.mergeError = Object.assign(new Error('Pull Request is not mergeable'), { status: 405 });
    await svc.evaluate('p1', 'ticket-x');
    const busy = makeDeps({ jobStatus: 'completed', job: { readyHeadSha: 'sha1' }, midTurn: 'mid-turn' });
    expect(await busy.svc.evaluate('p1', 'ticket-x')).toBe('job_busy');

    svc.stop();
    busy.svc.stop();

    expect(scheduled.filter((s) => !s.cancelled)).toEqual([]);
    expect(busy.scheduled.filter((s) => !s.cancelled)).toEqual([]);
  });

  it('a new head starts a fresh budget', async () => {
    const { svc, state, scheduled } = makeDeps();
    state.mergeError = Object.assign(new Error('nope'), { status: 405 });
    for (let i = 0; i <= AUTO_MERGE_RETRY_DELAYS_MS.length; i++) await svc.evaluate('p1', 'ticket-x');
    const before = scheduled.length;
    state.pr = { ...state.pr!, headSha: 'sha2' };
    await svc.evaluate('p1', 'ticket-x');
    expect(scheduled.length).toBe(before + 1);
    expect(scheduled.at(-1)!.ms).toBe(AUTO_MERGE_RETRY_DELAYS_MS[0]);
  });
});

describe('AutoMergeService — triggers', () => {
  it('merges when the last piece lands: the PR leaving draft', async () => {
    const { svc, eventBus, state, githubClient } = makeDeps({ pr: { isDraft: true } });
    svc.start();
    eventBus.emit('job:change', { id: 'j1', projectId: 'p1', gitBranch: 'ticket-x', status: 'completed' } as unknown as Job, 'updated');
    await vi.waitFor(() => expect(githubClient.getPullRequest).toHaveBeenCalled());
    expect(githubClient.mergePullRequest).not.toHaveBeenCalled();

    state.pr = { ...state.pr!, isDraft: false };
    eventBus.emit('pr:linked', { projectId: 'p1', branch: 'ticket-x', number: 7, url: 'u', state: 'open', isDraft: false });
    await vi.waitFor(() => expect(githubClient.mergePullRequest).toHaveBeenCalledTimes(1));
  });

  it('merges when a passing audit lands', async () => {
    const { svc, eventBus, githubClient } = makeDeps({ github: { autoMergeEnabled: true, autoAuditEnabled: true }, audit: {} });
    svc.start();
    eventBus.emit('pr-audit:change', { projectId: 'p1', prNumber: 7, status: 'completed', verdict: 'pass', headRef: 'ticket-x' } as unknown as PrAudit);
    await vi.waitFor(() => expect(githubClient.mergePullRequest).toHaveBeenCalledTimes(1));
  });

  it('merges when the audit passes after the finished job was opened (completed → idle)', async () => {
    const { svc, eventBus, state, githubClient, published } = makeDeps({
      github: { autoMergeEnabled: true, autoAuditEnabled: true }, audit: { status: 'running', verdict: null },
    });
    svc.start();
    eventBus.emit('job:change', { id: 'j1', projectId: 'p1', gitBranch: 'ticket-x', status: 'completed' } as unknown as Job, 'updated');
    await vi.waitFor(() => expect(published.at(-1)?.decision).toBe('audit_pending'));
    // Someone looks at the finished job while its audit runs.
    state.jobStatus = 'idle';
    eventBus.emit('job:change', { id: 'j1', projectId: 'p1', gitBranch: 'ticket-x', status: 'idle' } as unknown as Job, 'updated');
    await vi.waitFor(() => expect(githubClient.getPullRequest).toHaveBeenCalledTimes(2));
    expect(published.map((s) => s.decision)).not.toContain('job_busy');

    state.audit = { ...state.audit!, status: 'completed', verdict: 'pass' } as PrAudit;
    eventBus.emit('pr-audit:change', state.audit);
    await vi.waitFor(() => expect(githubClient.mergePullRequest).toHaveBeenCalledTimes(1));
  });

  it('a coder reopened mid-backoff cancels the pending retry', async () => {
    const { svc, eventBus, state, scheduled } = makeDeps();
    svc.start();
    state.mergeError = Object.assign(new Error('nope'), { status: 405 });
    await svc.evaluate('p1', 'ticket-x');
    eventBus.emit('job:change', { id: 'j1', projectId: 'p1', gitBranch: 'ticket-x', status: 'working' } as unknown as Job, 'updated');
    expect(scheduled[0].cancelled).toBe(true);
  });

  it('folds a trigger that arrives mid-evaluation into one more pass instead of dropping it', async () => {
    const { svc, state, githubClient } = makeDeps({ taskStatus: 'in_progress' });
    const first = svc.evaluate('p1', 'ticket-x');
    // The task reaches done while the first pass is still reading it.
    state.taskStatus = 'done';
    expect(await svc.evaluate('p1', 'ticket-x')).toBe('in_flight');
    expect(await first).toBe('merged');
    expect(githubClient.mergePullRequest).toHaveBeenCalledTimes(1);
  });
});

describe('AutoMergeService — says what it is doing', () => {
  // Reported: a finished job read "Done" beside a Merge button for 13 minutes
  // while its audit failed, a fix round ran and a re-audit ran. Nothing on screen
  // said so. Every conclusion is now published, with what explains it.

  it('publishes each new conclusion once, keeping when it was first reached', async () => {
    const { svc, published, clock } = makeDeps({ github: { autoMergeEnabled: true, autoAuditEnabled: true }, audit: { status: 'running', verdict: null } });
    await svc.evaluate('p1', 'ticket-x');
    clock.t += 60_000;
    await svc.evaluate('p1', 'ticket-x');
    expect(published).toHaveLength(1);
    expect(published[0]).toEqual({
      projectId: 'p1', branch: 'ticket-x', jobId: 'j1', decision: 'audit_pending', prNumber: 7, headSha: 'sha1',
      since: 1_000_000, trustGap: null, refusal: null,
    });
    expect(await svc.statusOf('p1', 'ticket-x')).toBe(published[0]);
  });

  it('says it is merging while GitHub is asked, then that it merged', async () => {
    const { svc, published } = makeDeps();
    await svc.evaluate('p1', 'ticket-x');
    expect(published.map((s) => s.decision)).toEqual(['in_flight', 'merged']);
  });

  it('names who keeps the work off the list', async () => {
    const { svc, published } = makeDeps({ job: { startedByUserId: 'newcomer', ownerUserId: 'other' } });
    await svc.evaluate('p1', 'ticket-x');
    expect(published.at(-1)).toMatchObject({ decision: 'not_trusted', trustGap: { kind: 'people', userIds: ['newcomer', 'other'] } });
  });

  it.each([
    ['a widget task no app user filed', { task: { sourceType: 'widget' as const } }, { kind: 'source', source: 'widget' }],
    ['a widget ticket from an app user not on the list', {
      task: { sourceType: 'widget' as const, createdBy: 'wu-reporter', createdByType: 'external' as const },
      github: { autoMergeEnabled: true, autoMergeUserIds: ['lead'], autoMergeAppUserIds: ['wu-other'] },
    }, { kind: 'app_user', userId: 'wu-reporter' }],
    ['an untrusted job', { job: { untrusted: true } }, { kind: 'job_untrusted' }],
    ['a task no member wrote', { task: { createdByType: 'agent' as const } }, { kind: 'author_not_member' }],
  ])('says why %s does not merge itself', async (_label, opts, trustGap) => {
    const { svc, published } = makeDeps(opts as never);
    await svc.evaluate('p1', 'ticket-x');
    expect(published.at(-1)).toMatchObject({ decision: 'not_trusted', trustGap });
  });

  it('says what GitHub refused, which attempt it was, and when it tries again', async () => {
    const { svc, state, published } = makeDeps();
    state.mergeError = Object.assign(new Error('Required status check "ci" is expected.'), { status: 405 });
    await svc.evaluate('p1', 'ticket-x');
    expect(published.at(-1)).toMatchObject({
      decision: 'refused',
      refusal: { reason: 'Required status check "ci" is expected.', attempt: 1, maxAttempts: AUTO_MERGE_RETRY_DELAYS_MS.length + 1, retryAt: 1_000_000 + AUTO_MERGE_RETRY_DELAYS_MS[0] },
    });
    for (let i = 0; i < AUTO_MERGE_RETRY_DELAYS_MS.length; i++) await svc.evaluate('p1', 'ticket-x');
    expect(published.at(-1)!.refusal).toMatchObject({ attempt: AUTO_MERGE_RETRY_DELAYS_MS.length + 1, retryAt: null });
  });

  it('Try again starts a fresh budget once GitHub’s refusals ran out', async () => {
    const { svc, state, githubClient } = makeDeps();
    state.mergeError = Object.assign(new Error('nope'), { status: 405 });
    for (let i = 0; i <= AUTO_MERGE_RETRY_DELAYS_MS.length; i++) await svc.evaluate('p1', 'ticket-x');
    state.mergeError = null;
    expect(await svc.retry('p1', 'ticket-x')).toMatchObject({ decision: 'merged' });
    expect(githubClient.mergePullRequest).toHaveBeenCalledTimes(AUTO_MERGE_RETRY_DELAYS_MS.length + 2);
  });

  it('says the job is working again when a fix round reopens it after a failed audit', async () => {
    const { svc, eventBus, published } = makeDeps({ github: { autoMergeEnabled: true, autoAuditEnabled: true }, audit: { verdict: 'fail' } });
    svc.start();
    await svc.evaluate('p1', 'ticket-x');
    eventBus.emit('job:change', { id: 'j1', projectId: 'p1', gitBranch: 'ticket-x', status: 'working' } as unknown as Job, 'updated');
    eventBus.emit('job:change', { id: 'j1', projectId: 'p1', gitBranch: 'ticket-x', status: 'working' } as unknown as Job, 'updated');
    expect(published.map((s) => s.decision)).toEqual(['audit_pending', 'job_busy']);
  });

  it('stays quiet about a job’s first round: nothing was judged yet', async () => {
    const { svc, eventBus, published } = makeDeps();
    svc.start();
    eventBus.emit('job:change', { id: 'j1', projectId: 'p1', gitBranch: 'ticket-x', status: 'working' } as unknown as Job, 'updated');
    expect(published).toEqual([]);
  });

  it('re-checks its branches when the list changes, so "not on the list" does not outlive the fix', async () => {
    const { svc, eventBus, project, githubClient } = makeDeps({ task: { createdBy: 'newcomer' } });
    svc.start();
    expect(await svc.evaluate('p1', 'ticket-x')).toBe('not_trusted');
    // An unrelated project change re-checks nothing.
    eventBus.emit('project:change', project, 'updated');
    project.github!.autoMergeUserIds = ['lead', 'newcomer'];
    eventBus.emit('project:change', project, 'updated');
    await vi.waitFor(() => expect(githubClient.mergePullRequest).toHaveBeenCalledTimes(1));
    expect(githubClient.listPullRequests).toHaveBeenCalledTimes(1);
  });

  it('answers for a branch it has not judged since starting by judging it — merging it if ready', async () => {
    const { svc, githubClient } = makeDeps();
    expect(await svc.statusOf('p1', 'ticket-x')).toMatchObject({ decision: 'merged', prNumber: 7 });
    expect(githubClient.mergePullRequest).toHaveBeenCalledTimes(1);
  });

  // A restart drops every trigger that fired while the process was down, and
  // nothing else would come back for a PR that was already ready.
  it('catches up after a restart: every open PR of an opted-in project is judged once', async () => {
    const { svc, githubClient } = makeDeps({ jobStatus: 'idle' });
    await svc.sweep();
    expect(githubClient.mergePullRequest).toHaveBeenCalledTimes(1);
  });

  it('the catch-up leaves projects that never opted in alone, without asking GitHub', async () => {
    const { svc, githubClient } = makeDeps({ github: { autoMergeEnabled: false } });
    await svc.sweep();
    expect(githubClient.listPullRequests).not.toHaveBeenCalled();
  });

  it('forgets a branch whose PR closed', async () => {
    const { svc, eventBus, project } = makeDeps({ pr: { isDraft: true } });
    svc.start();
    await svc.evaluate('p1', 'ticket-x');
    eventBus.emit('pr:linked', { projectId: 'p1', branch: 'ticket-x', number: 7, url: 'u', state: 'closed', isDraft: false });
    project.github!.autoMergeEnabled = false;
    expect(await svc.statusOf('p1', 'ticket-x')).toMatchObject({ decision: 'off' });
  });
});

describe('AutoMergeService — what it says stays as private as the job', () => {
  it('names the job, so a private browser job’s status never reaches a teammate', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec('CREATE TABLE job_privacy (job_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL, team_visible_at INTEGER, channel_id TEXT, launch_json TEXT); CREATE TABLE private_job_branches (branch TEXT NOT NULL, job_id TEXT NOT NULL, recorded_at INTEGER NOT NULL, PRIMARY KEY (branch, job_id))');
    // A browser job not yet the team's to read (team_visible_at NULL): its member's alone.
    sqlite.prepare('INSERT INTO job_privacy (job_id, user_id, reason, created_at, team_visible_at) VALUES (?, ?, ?, ?, NULL)').run('j1', 'lead', 'browser', 0);
    const privacy = new JobPrivacy(sqlite);
    const { svc, published } = makeDeps({ privacy });
    await svc.evaluate('p1', 'ticket-x');
    const message = { type: 'auto-merge:status', status: published.at(-1)! };
    expect(message.status).toMatchObject({ decision: 'private_job', jobId: 'j1' });
    // The very filter every WebSocket send goes through.
    expect(privacy.filterMessage(message, 'teammate')).toBeNull();
    expect(privacy.filterMessage(message, 'lead')).toBe(message);
  });

  it('pushes nothing for a project that never opted in', async () => {
    const { svc, published } = makeDeps({ github: { autoMergeEnabled: false } });
    expect(await svc.statusOf('p1', 'ticket-x')).toMatchObject({ decision: 'off', jobId: 'j1' });
    expect(published).toEqual([]);
  });
});

// `status` is the activity monitor's guess, re-made from the screen. After
// `runhq ready-for-review` the coder's closing summary reads as `working`, and
// the coder then sitting at its prompt is classified `needs_help` ("awaiting
// user command"). Regression: a PR declared ready sat unmerged for over half an hour, until a
// restart reset the guess. The coder's declaration of the PR's head decides.
describe('AutoMergeService — the coder’s declaration, not the screen’s guess', () => {
  it('merges a declared head while the monitor reads the coder as needing help', async () => {
    const { svc, githubClient } = makeDeps({ jobStatus: 'needs_help', job: { readyHeadSha: 'sha1' } });
    expect(await svc.evaluate('p1', 'ticket-x')).toBe('merged');
    expect(githubClient.mergePullRequest).toHaveBeenCalledTimes(1);
  });

  it('merges a declared head the monitor still reads as working once the coder’s turn is over', async () => {
    const { svc } = makeDeps({ jobStatus: 'working', job: { readyHeadSha: 'sha1' } });
    expect(await svc.evaluate('p1', 'ticket-x')).toBe('merged');
  });

  it('waits while the coder is mid-turn by its own account, and looks again by itself', async () => {
    const { svc, state, scheduled, githubClient } = makeDeps({ jobStatus: 'completed', job: { readyHeadSha: 'sha1' }, midTurn: 'the Claude Code in its terminal is mid-turn' });
    expect(await svc.evaluate('p1', 'ticket-x')).toBe('job_busy');
    // No event says the turn ended — the service rechecks.
    const recheck = scheduled.find((s) => s.ms === AUTO_MERGE_SETTLE_RECHECK_MS && !s.cancelled)!;
    expect(recheck).toBeTruthy();
    state.midTurn = null;
    recheck.fn();
    await vi.waitFor(() => expect(githubClient.mergePullRequest).toHaveBeenCalledTimes(1));
  });

  it('holds commits pushed after the declaration until the coder declares or comes to rest', async () => {
    const { svc, githubClient } = makeDeps({ jobStatus: 'needs_help', job: { readyHeadSha: 'older' } });
    expect(await svc.evaluate('p1', 'ticket-x')).toBe('job_busy');
    expect(githubClient.mergePullRequest).not.toHaveBeenCalled();
  });

  it('never merges a job being queued or torn down, declared or not', async () => {
    for (const jobStatus of ['queued', 'closing'] as const) {
      const { svc } = makeDeps({ jobStatus, job: { readyHeadSha: 'sha1' } });
      expect(await svc.evaluate('p1', 'ticket-x')).toBe('job_busy');
    }
  });

  it('a working job with no declaration is still busy', async () => {
    const { svc } = makeDeps({ jobStatus: 'working' });
    expect(await svc.evaluate('p1', 'ticket-x')).toBe('job_busy');
  });

  it('judges a declared job when the monitor re-classifies it — and only when something changed', async () => {
    const { svc, eventBus, githubClient } = makeDeps({ jobStatus: 'needs_help', job: { readyHeadSha: 'sha1' } });
    svc.start();
    const ev = { id: 'j1', projectId: 'p1', gitBranch: 'ticket-x', status: 'needs_help', readyHeadSha: 'sha1' } as unknown as Job;
    eventBus.emit('job:change', ev, 'updated');
    eventBus.emit('job:change', ev, 'updated');
    await vi.waitFor(() => expect(githubClient.mergePullRequest).toHaveBeenCalledTimes(1));
    expect(githubClient.listPullRequests).toHaveBeenCalledTimes(1);
  });
});

describe('AutoMergeService — follow-up PRs and conflicts', () => {
  // Regression: the task shipped with the PR before it, so it read
  // "task not done" for good.
  it.each(['merged', 'deployed:env-1'] as const)('merges a finished follow-up PR on a task already %s', async (taskStatus) => {
    const { svc } = makeDeps({ taskStatus });
    expect(await svc.evaluate('p1', 'ticket-x')).toBe('merged');
  });

  it('hands conflicts to auto-resolve when it is on — a settled job reaches it through no event of its own', async () => {
    const { svc, resolveConflicts } = makeDeps({ jobStatus: 'idle', conflicts: true, github: { autoMergeEnabled: true, autoResolveConflictsEnabled: true }, pr: { baseRef: 'release/1.0' } });
    expect(await svc.evaluate('p1', 'ticket-x')).toBe('conflicts');
    expect(resolveConflicts).toHaveBeenCalledWith(expect.objectContaining({ id: 'j1' }), 'release/1.0');
  });

  it('does not hand conflicts over when auto-resolve is off', async () => {
    const { svc, resolveConflicts } = makeDeps({ conflicts: true });
    await svc.evaluate('p1', 'ticket-x');
    expect(resolveConflicts).not.toHaveBeenCalled();
  });
});

// Regression: the fix job declared its head ready; GitHub
// failed the one request that takes the PR out of draft ("Something went wrong
// while executing your query"), and nothing asked again — a draft for hours.
describe('AutoMergeService — a finished round’s PR left in draft', () => {
  it('asks for it to be marked ready, then merges it', async () => {
    const { svc, markPullRequestReady, githubClient } = makeDeps({ jobStatus: 'needs_help', job: { readyHeadSha: 'sha1' }, pr: { isDraft: true }, markReady: true });
    // Judged a draft, promoted, and judged again in the same pass.
    await svc.evaluate('p1', 'ticket-x');
    expect(markPullRequestReady).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(githubClient.mergePullRequest).toHaveBeenCalledTimes(1));
  });

  it('asks again on a backoff when GitHub fails it, then stops', async () => {
    const { svc, markPullRequestReady, markReady, scheduled } = makeDeps({ pr: { isDraft: true }, markReady: true });
    markReady.fail = new Error('Something went wrong while executing your query');
    await svc.evaluate('p1', 'ticket-x');
    // Other events re-judging the branch meanwhile do not jump the backoff.
    await vi.waitFor(() => expect(scheduled.some((s) => s.ms === AUTO_MERGE_RETRY_DELAYS_MS[0] && !s.cancelled)).toBe(true));
    await svc.evaluate('p1', 'ticket-x');
    expect(markPullRequestReady).toHaveBeenCalledTimes(1);
    // Each backoff coming due asks once more, until the budget is spent.
    for (const [i, ms] of AUTO_MERGE_RETRY_DELAYS_MS.entries()) {
      const due = scheduled.find((s) => s.ms === ms && !s.cancelled)!;
      due.cancelled = true;
      due.fn();
      await vi.waitFor(() => expect(markPullRequestReady).toHaveBeenCalledTimes(i + 2));
    }
    await svc.evaluate('p1', 'ticket-x');
    await new Promise((r) => setTimeout(r, 0));
    expect(markPullRequestReady).toHaveBeenCalledTimes(AUTO_MERGE_RETRY_DELAYS_MS.length + 1);
  });

  it('leaves a draft alone while the round is not finished or the task not done', async () => {
    for (const opts of [{ jobStatus: 'working' as const }, { taskStatus: 'in_progress' as const }, { jobStatus: 'needs_help' as const, job: { readyHeadSha: 'older' } }]) {
      const { svc, markPullRequestReady } = makeDeps({ ...opts, pr: { isDraft: true }, markReady: true });
      await svc.evaluate('p1', 'ticket-x');
      expect(markPullRequestReady).not.toHaveBeenCalled();
    }
  });
});

// Regression: Fix failed tests' fix job, filed as the member who armed it
// (Admin) — who was not on the "whose work merges itself" list. Audit passed,
// not a draft, task done; held as not_trusted, so the fix never deployed.
describe('AutoMergeService — Fix failed tests’ own fix', () => {
  const armed = {
    autoFixTests: { enabled: true, environmentId: 'env-stg', maxAttempts: 3, armedBy: { userId: 'admin', userName: 'Admin' } },
    autoFixTestsState: { environmentId: 'env-stg', attempts: 1, lastRecordId: 'r1', lastCommitSha: 'c', lastTodoId: 'todo1', lastJobId: 'j1', lastStartedAt: 1 },
  } as Partial<Project>;
  const systemJob = { origin: 'deploy', startedByUserId: null, ownerUserId: null } as Partial<Job>;

  it('merges as the armed loop’s fix, though its author is not on the list', async () => {
    const { svc } = makeDeps({ project: armed, job: systemJob, task: { createdBy: 'admin' } });
    expect(await svc.evaluate('p1', 'ticket-x')).toBe('merged');
  });

  it('still waits for the audit', async () => {
    const { svc } = makeDeps({ project: armed, job: systemJob, task: { createdBy: 'admin' }, github: { autoMergeEnabled: true, autoMergeUserIds: [], autoAuditEnabled: true }, audit: { verdict: 'fail' } });
    expect(await svc.evaluate('p1', 'ticket-x')).toBe('audit_pending');
  });

  it('is not trusted once the loop is off, or for any other task', async () => {
    const off = { ...armed, autoFixTests: { ...armed.autoFixTests!, enabled: false } } as Partial<Project>;
    expect(await makeDeps({ project: off, job: systemJob, task: { createdBy: 'admin' } }).svc.evaluate('p1', 'ticket-x')).toBe('not_trusted');
    const other = { ...armed, autoFixTestsState: { ...armed.autoFixTestsState!, lastTodoId: 'another' } } as Partial<Project>;
    expect(await makeDeps({ project: other, job: systemJob, task: { createdBy: 'admin' } }).svc.evaluate('p1', 'ticket-x')).toBe('not_trusted');
    // A person's job on a deploy-origin task is judged by who they are.
    expect(await makeDeps({ project: armed, job: { origin: null, startedByUserId: 'admin', ownerUserId: 'admin' }, task: { createdBy: 'admin' } }).svc.evaluate('p1', 'ticket-x')).toBe('not_trusted');
  });
});

// With "Merge when ready" on, a finished job's "Ready for review" is held back
// (the merge's "Completed" is the one word) — so every way auto-merge can leave
// the round to a person must tell them, once.
describe('AutoMergeService — takes over the ready notice, and hands it back', () => {
  it('takes over a job of a project that merges when ready', () => {
    const { svc, job } = makeDeps();
    expect(svc.takesOver(job())).toBe(true);
  });

  it('does not take over when the project does not merge when ready, or the job is private', () => {
    expect(makeDeps({ github: { autoMergeEnabled: false } }).svc.takesOver(makeDeps().job())).toBe(false);
    const privacy: JobActGuard = { canAct: () => false } as unknown as JobActGuard;
    const p = makeDeps({ privacy });
    expect(p.svc.takesOver(p.job())).toBe(false);
  });

  it('a merge it made announces nothing — Completed is the BE’s, from the merge', async () => {
    const { svc, announceReadyForReview } = makeDeps();
    expect(await svc.evaluate('p1', 'ticket-x')).toBe('merged');
    expect(announceReadyForReview).not.toHaveBeenCalled();
  });

  it('nothing is announced while it is only waiting (the audit running, the coder busy)', async () => {
    const audit = makeDeps({ github: { autoMergeEnabled: true, autoMergeUserIds: ['lead'], autoAuditEnabled: true }, audit: { status: 'running', verdict: null } as never });
    expect(await audit.svc.evaluate('p1', 'ticket-x')).toBe('audit_pending');
    const busy = makeDeps({ jobStatus: 'working' });
    expect(await busy.svc.evaluate('p1', 'ticket-x')).toBe('job_busy');
    expect(audit.announceReadyForReview).not.toHaveBeenCalled();
    expect(busy.announceReadyForReview).not.toHaveBeenCalled();
  });

  it('hands back work it may not merge, once', async () => {
    const { svc, announceReadyForReview } = makeDeps({ task: { createdBy: 'newcomer' } });
    expect(await svc.evaluate('p1', 'ticket-x')).toBe('not_trusted');
    await svc.evaluate('p1', 'ticket-x');
    expect(announceReadyForReview).toHaveBeenCalledTimes(1);
  });

  it('hands back conflicts nothing will resolve — not ones auto-resolve takes', async () => {
    const off = makeDeps({ conflicts: true });
    await off.svc.evaluate('p1', 'ticket-x');
    expect(off.announceReadyForReview).toHaveBeenCalledTimes(1);
    const on = makeDeps({ conflicts: true, github: { autoMergeEnabled: true, autoMergeUserIds: ['lead'], autoResolveConflictsEnabled: true } });
    await on.svc.evaluate('p1', 'ticket-x');
    expect(on.announceReadyForReview).not.toHaveBeenCalled();
  });

  it('hands back a failed audit nothing will fix — not one auto-fix takes', async () => {
    const github = { autoMergeEnabled: true, autoMergeUserIds: ['lead'], autoAuditEnabled: true };
    const off = makeDeps({ github, audit: { verdict: 'fail' } });
    await off.svc.evaluate('p1', 'ticket-x');
    expect(off.announceReadyForReview).toHaveBeenCalledTimes(1);
    const on = makeDeps({ github: { ...github, autoFixEnabled: true }, audit: { verdict: 'fail' } });
    await on.svc.evaluate('p1', 'ticket-x');
    expect(on.announceReadyForReview).not.toHaveBeenCalled();
  });

  it('hands back once GitHub’s refusals ran out, not on each retry', async () => {
    const { svc, state, announceReadyForReview } = makeDeps();
    state.mergeError = Object.assign(new Error('Required status check "ci" is expected.'), { status: 405 });
    for (let i = 0; i < AUTO_MERGE_RETRY_DELAYS_MS.length; i++) {
      await svc.evaluate('p1', 'ticket-x');
      expect(announceReadyForReview).not.toHaveBeenCalled();
    }
    await svc.evaluate('p1', 'ticket-x');
    await svc.evaluate('p1', 'ticket-x');
    expect(announceReadyForReview).toHaveBeenCalledTimes(1);
  });

  it('hands back when auto-fix gives up on a branch it was going to merge', async () => {
    const { svc, eventBus, announceReadyForReview } = makeDeps();
    svc.start();
    eventBus.emit('followup:stopped', { projectId: 'p1', branch: 'ticket-x', kind: 'audit_fix', reason: 'round_cap' });
    expect(announceReadyForReview).toHaveBeenCalledTimes(1);
    // Its own stops it announces where they happen; another project's branch is not its.
    eventBus.emit('followup:stopped', { projectId: 'p1', branch: 'ticket-x', kind: 'merge', reason: 'merge_refused' });
    eventBus.emit('followup:stopped', { projectId: 'p2', branch: 'ticket-x', kind: 'resolve_conflicts', reason: 'round_cap' });
    expect(announceReadyForReview).toHaveBeenCalledTimes(1);
  });
});
