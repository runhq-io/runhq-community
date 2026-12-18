/**
 * The whole automation loop, end to end, through the real services:
 *
 *   deploy's tests fail → Fix failed tests starts a job (AutoFixTestsService)
 *   → the coder declares its commit ready → the audit passes → Merge when ready
 *   merges it (AutoMergeService, through the Merge button's own executor)
 *   → the merge lands on the base (base-branch:synced) → the environment whose
 *   tests failed deploys again AT ONCE (AutoDeployService).
 *
 * Over the real project and job stores (SQLite) and the real event bus. Only
 * GitHub, git and the deploy command itself are stand-ins.
 *
 * It replays a night where the loop stalled twice:
 * the fix job's PR (#88) was ready at 04:34 — audit passed at its head — but
 * the activity monitor had re-classified the coder sitting at its prompt as
 * `needs_help`, which auto-merge read as busy; it merged only when a restart at
 * 05:10 reset the status. Then the redeploy waited out Deploy after merging's
 * 30 minutes like any other merge.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeployRecord, PrAudit, RepoPullRequest, Todo } from '@runhq/server-protocol';
import { activeDeployFixLoopOfTask, testFixEnvironmentOf } from '@runhq/server-protocol';
import { initDb, closeDb, getDb } from '../db/index.js';
import { ProjectService } from './TankService.js';
import { JobService } from './JobService.js';
import { ServerEventBus } from '../events/ServerEventBus.js';
import { AutoFixTestsService } from './AutoFixTestsService.js';
import { AutoDeployService } from './AutoDeployService.js';
import { DeployFixLoopService } from './DeployFixLoopService.js';
import { AutoMergeService } from './github/AutoMergeService.js';
import { NOTHING_PRIVATE } from './privacy/JobPrivacy.js';

const SERVER = 'ws_loop';
const MEMBER = { userId: 'u-jordan', userName: 'Jordan' };
const STAGING = { id: 'env-stg', name: 'staging', branch: 'master', command: 'bin/deploy staging', testCommand: 'composer test', onDeploySuccess: 'promote' as const };
const MIN = 60_000;

describe('the automation loop, end to end', () => {
  beforeEach(() => { initDb({ path: ':memory:' }); });
  afterEach(() => { closeDb(); });

  function world() {
    const projects = new ProjectService(getDb());
    const jobs = new JobService(getDb());
    const bus = new ServerEventBus();

    const project = projects.create({ name: 'acme-web', serverId: SERVER });
    projects.update(project.id, { deployConfig: { environments: [STAGING] } });
    projects.setGithubLink(project.id, { installationId: 1, repoOwner: 'acme', repoName: 'acme-web', defaultBranch: 'master', linkedAt: 1, linkedByUserId: MEMBER.userId });
    // As on that project on 11-03: the member who armed Fix failed tests is NOT on the
    // "whose work merges itself" list. The armed loop's own fix merges anyway.
    projects.setGithubAutoMerge(project.id, { enabled: true, userIds: ['someone-else'] });
    projects.setGithubAutoAudit(project.id, true);
    projects.setAutoDeploy(project.id, { enabled: true, environmentId: STAGING.id, delayMs: 30 * MIN });
    projects.setAutoFixTests(project.id, { enabled: true, environmentId: STAGING.id, maxAttempts: 3, armedBy: MEMBER });

    // The task store (the BE owns it) and GitHub.
    const tasks = new Map<string, Todo>();
    let pr: RepoPullRequest | null = null;
    let audit: PrAudit | null = null;
    const github = {
      listPullRequests: vi.fn(async () => (pr && pr.state === 'open' ? [pr] : [])),
      getPullRequest: vi.fn(async () => pr!),
      mergePullRequest: vi.fn(async () => {
        pr = { ...pr!, state: 'merged' } as RepoPullRequest;
        return { merged: true, message: 'merged' };
      }),
    };
    // The deploy command.
    const deploys: Array<{ environmentId: string; automatic?: unknown; at: number }> = [];
    const running = new Set<string>();
    const deployService = {
      isRunning: (_p: string, envId: string) => running.has(envId),
      trigger: vi.fn(async (opts: { projectId: string; environmentId: string; automatic?: unknown }) => {
        deploys.push({ environmentId: opts.environmentId, automatic: opts.automatic, at: Date.now() });
        return { id: `run-${deploys.length}`, projectId: opts.projectId, environmentId: opts.environmentId, startedAt: Date.now(), outcome: 'running', automatic: opts.automatic } as unknown as DeployRecord;
      }),
    };

    const fixTests = new AutoFixTestsService({
      projectService: projects,
      eventBus: bus as never,
      mayAct: () => true,
      isJobInProgress: (id) => !!jobs.get(id),
      // What the real starter does: file the task as the armer, start a job on its own branch.
      startFix: async ({ actor, projectId, title }) => {
        const todoId = 'fix-task-1';
        tasks.set(todoId, { id: todoId, title, status: 'in_progress', createdBy: actor.userId, createdByType: 'member', sourceType: 'native', projectId, gitBranch: 'ticket-fix1' } as unknown as Todo);
        // A system job, as server.ts starts it: no person behind it, the Deploy tool's.
        const job = jobs.create({ agentId: 'ae_coder', projectId, todoId, name: title, origin: 'deploy' } as never, SERVER, null);
        jobs.setGitBranch(job.id, 'ticket-fix1', '/wt/ticket-fix1');
        jobs.updateStatus(job.id, 'working');
        return { todoId, jobId: job.id, branch: 'ticket-fix1' };
      },
      linkTicket: async () => undefined,
      todoIdOfBranch: (projectId, branch) => {
        const job = jobs.getByGitBranch(SERVER, branch);
        return job?.projectId === projectId ? job.todoId ?? null : null;
      },
    });
    const autoDeploy = new AutoDeployService({
      serverId: SERVER,
      projectService: projects,
      deployService,
      eventBus: bus as never,
      // Wired exactly as server.ts wires it.
      testFixEnvironmentFor: (projectId, branch) => {
        const p = projects.get(projectId);
        const job = jobs.getByGitBranch(SERVER, branch);
        if (!p || job?.projectId !== projectId) return null;
        return testFixEnvironmentOf(p, job.todoId) ?? activeDeployFixLoopOfTask(p, job.todoId)?.environmentId ?? null;
      },
    });
    const sentToJob: string[] = [];
    const notedToJob: string[] = [];
    const untilItWorks = new DeployFixLoopService({
      projectService: projects,
      eventBus: bus as never,
      mayAct: () => true,
      todoIdOfBranch: (projectId, branch) => {
        const job = jobs.getByGitBranch(SERVER, branch);
        return job?.projectId === projectId ? job.todoId ?? null : null;
      },
      sendToJob: async ({ instruction }) => { sentToJob.push(instruction); return null; },
      noteToJob: ({ note }) => { notedToJob.push(note); },
      linkTicket: async () => undefined,
      jobOfTask: (projectId, todoId) => jobs.listByTodoId(todoId).find((j) => j.projectId === projectId) ?? null,
      nothingToLand: async () => false,
      isRunning: (_p, envId) => running.has(envId),
      redeploy: async () => undefined,
      listProjects: () => projects.list(SERVER),
      latestRun: () => null,
    });
    // Taking a PR out of draft — the BE asks GitHub, which may fail.
    const promote = { failures: 0, calls: 0 };
    const markPullRequestReady = async () => {
      promote.calls += 1;
      if (promote.failures > 0) { promote.failures -= 1; throw new Error('Something went wrong while executing your query'); }
      pr = { ...pr!, isDraft: false } as RepoPullRequest;
    };
    const retries: Array<() => void> = [];
    const autoMerge = new AutoMergeService({
      markPullRequestReady,
      serverId: SERVER,
      coderMidTurn: () => null,
      privacy: NOTHING_PRIVATE,
      projectService: projects,
      jobService: jobs,
      taskReadService: { get: async (id) => tasks.get(id) ?? null },
      prAuditService: { get: () => audit },
      projectRepoService: {
        getBranchSummary: async () => ({ conflictsWithBase: false }),
        // The local checkout of master takes the merge.
        syncBaseAfterMerge: async () => ({ baseBranch: 'master', outcome: 'fast_forwarded' } as never),
      },
      github: github,
      eventBus: bus,
      // Retries are run by the test (they wait minutes for real).
      schedule: (fn, ms) => {
        if (ms >= MIN) { retries.push(fn); return () => {}; }
        const t = setTimeout(fn, ms); return () => clearTimeout(t);
      },
    });
    fixTests.start();
    autoDeploy.start();
    autoMerge.start();
    untilItWorks.start();
    const decisions: string[] = [];
    bus.on('auto-merge:status', (st) => decisions.push(st.decision));

    return {
      projects, jobs, bus, project, tasks, github, deploys, running, decisions, promote, retries, untilItWorks, sentToJob, notedToJob,
      fixTests_onDeploy: (record: DeployRecord) => fixTests.onDeployUpdate(record.projectId, record),
      openPr(headSha: string, isDraft = false) { pr = { number: 88, state: 'open', isDraft, headRef: 'ticket-fix1', baseRef: 'master', headSha, headRepo: 'acme/acme-web', title: 'Fix failing tests', author: 'bot', url: 'u' } as RepoPullRequest; },
      passAudit(headSha: string) {
        audit = { id: 'pra1', projectId: project.id, prNumber: 88, status: 'completed', verdict: 'pass', headSha, headRef: 'ticket-fix1', issues: [] } as unknown as PrAudit;
        bus.emit('pr-audit:change', audit);
      },
      /** A job row write, announced the way the server announces every one. */
      setJobStatus(jobId: string, status: Parameters<JobService['updateStatus']>[1], summary?: string) {
        const updated = jobs.updateStatus(jobId, status, summary ? { statusSummary: summary } : undefined)!;
        bus.emit('job:change', updated, 'updated');
      },
    };
  }

  it('tests fail → fix job → declared ready, then misread as needs_help → audit passes → merged → staging redeploys at once', async () => {
    const w = world();

    // 04:28 — staging's tests fail on an automatic deploy.
    const failed = {
      id: 'drun_failed', projectId: w.project.id, environmentId: STAGING.id, environmentName: 'staging', branch: 'master',
      command: STAGING.command, startedAt: Date.now() - 15 * MIN, outcome: 'failure', testOutcome: 'failed', testReportPending: false, commitSha: '25bd72c90',
    } as DeployRecord;
    await w.fixTests_onDeploy(failed);
    const job = w.jobs.getByGitBranch(SERVER, 'ticket-fix1')!;
    expect(job).toBeTruthy();
    expect(w.projects.get(w.project.id)!.autoFixTestsState).toMatchObject({ environmentId: STAGING.id, attempts: 1, lastJobId: job.id });

    // 04:34 — the coder pushes 3c1453ae7 and runs `runhq ready-for-review`:
    // the route records the declared commit, then marks the job completed and
    // the task done.
    w.openPr('3c1453ae7');
    w.jobs.recordReadyHead(job.id, '3c1453ae7');
    w.tasks.set('fix-task-1', { ...w.tasks.get('fix-task-1')!, status: 'done' });
    w.setJobStatus(job.id, 'completed', 'Ready for review');
    // Judged at once: the audit has not run yet.
    await vi.waitFor(() => expect(w.decisions.at(-1)).toBe('audit_pending'));
    // Seconds later its closing summary streams → the monitor reads
    // `working`; then the coder at its prompt is classified `needs_help`.
    w.setJobStatus(job.id, 'working');
    w.setJobStatus(job.id, 'needs_help', 'Agent completed task, now awaiting user command at prompt');
    await new Promise((r) => setTimeout(r, 50));
    expect(w.github.mergePullRequest).not.toHaveBeenCalled();

    // 04:34:24 — the audit passes at the PR's head. With the job reading
    // `needs_help`, this is where the loop used to stop until a restart.
    w.passAudit('3c1453ae7');
    await vi.waitFor(() => expect(w.github.mergePullRequest).toHaveBeenCalledTimes(1));

    // The merge lands on master → staging deploys again NOW, as the test fix,
    // not 30 minutes later.
    await vi.waitFor(() => expect(w.deploys).toHaveLength(1));
    expect(w.deploys[0]).toMatchObject({ environmentId: STAGING.id, automatic: { testFix: true, branches: ['ticket-fix1'] } });
    expect(w.projects.get(w.project.id)!.scheduledDeploy).toBeNull();
  });

  it('Deploy until it works: merges with the switch off, redeploys, sends the next error back to the same job, ends on success', async () => {
    const w = world();
    w.projects.setGithubAutoMerge(w.project.id, { enabled: false, userIds: [] });
    const projectId = w.project.id;

    // Someone starts a job from the failed deploy with the box ticked.
    w.tasks.set('t-deploy', { id: 't-deploy', title: 'Fix failed deploy', status: 'in_progress', createdBy: MEMBER.userId, createdByType: 'member', sourceType: 'native', projectId, gitBranch: 'ticket-fix1' } as unknown as Todo);
    w.untilItWorks.arm({ projectId, environmentId: STAGING.id, todoId: 't-deploy', actor: MEMBER });
    const job = w.jobs.create({ agentId: 'ae_coder', projectId, todoId: 't-deploy', name: 'Fix' } as never, SERVER, MEMBER.userId);
    w.jobs.setGitBranch(job.id, 'ticket-fix1', '/wt/ticket-fix1');

    // Round 1: declared ready, audited, merged, redeployed at once.
    const finishRound = async (head: string, merges: number) => {
      w.openPr(head);
      w.jobs.recordReadyHead(job.id, head);
      w.tasks.set('t-deploy', { ...w.tasks.get('t-deploy')!, status: 'done' });
      w.setJobStatus(job.id, 'completed', 'Ready for review');
      w.passAudit(head);
      await vi.waitFor(() => expect(w.github.mergePullRequest).toHaveBeenCalledTimes(merges));
      await vi.waitFor(() => expect(w.deploys).toHaveLength(merges));
    };
    await finishRound('head-1', 1);
    expect(w.deploys[0]).toMatchObject({ environmentId: STAGING.id, automatic: { testFix: true, branches: ['ticket-fix1'] } });

    // That deploy fails further on: a different error, back to the same job.
    const run = (id: string, over: Partial<DeployRecord>) => ({
      id, projectId, environmentId: STAGING.id, environmentName: 'staging', branch: 'master', command: STAGING.command,
      startedAt: Date.now(), finishedAt: Date.now(), phase: 'deploying', testOutcome: 'passed', automatic: { landings: 1, branches: ['ticket-fix1'], firstLandedAt: Date.now(), testFix: true }, ...over,
    }) as DeployRecord;
    await w.untilItWorks.onDeployUpdate(projectId, run('drun-2', { outcome: 'failure', exitCode: 1, logTail: 'server image build failed' }));
    expect(w.sentToJob).toHaveLength(1);
    expect(w.sentToJob[0]).toContain('server image build failed');
    expect(w.projects.get(projectId)!.deployFixLoops![0]).toMatchObject({ failures: 1, landedAt: null });

    // Fix failed tests does not start a second job meanwhile.
    await w.fixTests_onDeploy(run('drun-2b', { outcome: 'failure', testOutcome: 'failed', phase: 'testing', testReportPending: false, commitSha: 'c2' }));
    expect(w.projects.get(projectId)!.autoFixTestsState).toBeNull();

    // Round 2: merged, redeployed, and this one works.
    await new Promise((r) => setTimeout(r, 5));
    await finishRound('head-2', 2);
    await w.untilItWorks.onDeployUpdate(projectId, run('drun-3', { outcome: 'success', exitCode: 0 }));
    expect(w.projects.get(projectId)!.deployFixLoops).toEqual([]);
    expect(w.notedToJob[0]).toContain('succeeded');
    expect(w.sentToJob).toHaveLength(1);
  });

  it('Deploy until it works, paused: a round finished meanwhile neither merges nor deploys; Resume merges and deploys it', async () => {
    const w = world();
    w.projects.setGithubAutoMerge(w.project.id, { enabled: false, userIds: [] });
    const projectId = w.project.id;
    w.tasks.set('t-deploy', { id: 't-deploy', title: 'Fix failed deploy', status: 'in_progress', createdBy: MEMBER.userId, createdByType: 'member', sourceType: 'native', projectId, gitBranch: 'ticket-fix1' } as unknown as Todo);
    w.untilItWorks.arm({ projectId, environmentId: STAGING.id, todoId: 't-deploy', actor: MEMBER });
    const job = w.jobs.create({ agentId: 'ae_coder', projectId, todoId: 't-deploy', name: 'Fix' } as never, SERVER, MEMBER.userId);
    w.jobs.setGitBranch(job.id, 'ticket-fix1', '/wt/ticket-fix1');

    w.untilItWorks.pause({ projectId, environmentId: STAGING.id, by: 'Jordan' });
    w.openPr('head-1');
    w.jobs.recordReadyHead(job.id, 'head-1');
    w.tasks.set('t-deploy', { ...w.tasks.get('t-deploy')!, status: 'done' });
    w.setJobStatus(job.id, 'completed', 'Ready for review');
    w.passAudit('head-1');
    await new Promise((r) => setTimeout(r, 100));
    expect(w.github.mergePullRequest).not.toHaveBeenCalled();
    expect(w.deploys).toHaveLength(0);

    w.untilItWorks.resume({ projectId, environmentId: STAGING.id, by: 'Jordan' });
    await vi.waitFor(() => expect(w.github.mergePullRequest).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(w.deploys).toHaveLength(1));
    expect(w.deploys[0]).toMatchObject({ environmentId: STAGING.id, automatic: { testFix: true, branches: ['ticket-fix1'] } });
  });

  it('a fix that lands while staging is mid-deploy redeploys when that run ends — even across a restart', async () => {
    const w = world();
    const failed = {
      id: 'drun_failed', projectId: w.project.id, environmentId: STAGING.id, environmentName: 'staging', branch: 'master',
      command: STAGING.command, startedAt: Date.now() - 15 * MIN, outcome: 'failure', testOutcome: 'failed', testReportPending: false, commitSha: 'c1',
    } as DeployRecord;
    await w.fixTests_onDeploy(failed);
    const job = w.jobs.getByGitBranch(SERVER, 'ticket-fix1')!;

    w.running.add(STAGING.id);
    w.openPr('fixsha');
    w.jobs.recordReadyHead(job.id, 'fixsha');
    w.tasks.set('fix-task-1', { ...w.tasks.get('fix-task-1')!, status: 'done' });
    w.setJobStatus(job.id, 'completed');
    await vi.waitFor(() => expect(w.decisions.at(-1)).toBe('audit_pending'));
    w.passAudit('fixsha');
    await vi.waitFor(() => expect(w.github.mergePullRequest).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(w.projects.get(w.project.id)!.scheduledDeploy).toMatchObject({ waitingForRun: true, testFix: true }));
    expect(w.deploys).toHaveLength(0);

    // A restart: a new service reads the stored scheduled deploy; the run it
    // waited for was reaped, so it deploys now.
    w.running.delete(STAGING.id);
    const restarted = new AutoDeployService({
      serverId: SERVER,
      projectService: w.projects,
      deployService: { isRunning: () => false, trigger: async (opts) => { w.deploys.push({ environmentId: opts.environmentId, automatic: opts.automatic, at: Date.now() }); return { id: 'r', startedAt: Date.now(), outcome: 'running' } as DeployRecord; } },
      eventBus: new ServerEventBus() as never,
    });
    restarted.start();
    await vi.waitFor(() => expect(w.deploys).toHaveLength(1));
    expect(w.deploys[0]).toMatchObject({ environmentId: STAGING.id, automatic: { testFix: true } });
  });

  // Regression: the fix's PR was still a draft when its coder declared
  // it ready, and GitHub failed the one promotion request. Asked again on a
  // backoff, it leaves draft, merges, and staging redeploys at once.
  it('a fix PR left in draft by a failed promotion is promoted on retry, merged, and redeployed', async () => {
    const w = world();
    const failed = {
      id: 'drun_failed', projectId: w.project.id, environmentId: STAGING.id, environmentName: 'staging', branch: 'master',
      command: STAGING.command, startedAt: Date.now() - 15 * MIN, outcome: 'failure', testOutcome: 'failed', testReportPending: false, commitSha: 'c2',
    } as DeployRecord;
    await w.fixTests_onDeploy(failed);
    const job = w.jobs.getByGitBranch(SERVER, 'ticket-fix1')!;
    w.openPr('79edf4960', true);
    w.promote.failures = 1;
    w.jobs.recordReadyHead(job.id, '79edf4960');
    w.tasks.set('fix-task-1', { ...w.tasks.get('fix-task-1')!, status: 'done' });
    w.passAudit('79edf4960');
    w.setJobStatus(job.id, 'completed');
    w.setJobStatus(job.id, 'needs_help', 'Agent awaiting decision');
    await vi.waitFor(() => expect(w.promote.calls).toBe(1));
    await vi.waitFor(() => expect(w.retries.length).toBeGreaterThan(0));
    expect(w.github.mergePullRequest).not.toHaveBeenCalled();

    // The backoff comes due.
    w.retries.shift()!();
    await vi.waitFor(() => expect(w.github.mergePullRequest).toHaveBeenCalledTimes(1));
    expect(w.promote.calls).toBe(2);
    await vi.waitFor(() => expect(w.deploys).toHaveLength(1));
    expect(w.deploys[0]).toMatchObject({ environmentId: STAGING.id, automatic: { testFix: true } });
  });

  // Regression: a deploy of other merges failed while fix 3's
  // PR was still waiting; it was counted against the fix and the loop gave up.
  it('a failing deploy that does not carry the fix spends no attempt; the fix then lands and redeploys', async () => {
    const w = world();
    const failure = (id: string, commitSha: string, startedAt: number) => ({
      id, projectId: w.project.id, environmentId: STAGING.id, environmentName: 'staging', branch: 'master',
      command: STAGING.command, startedAt, outcome: 'failure', testOutcome: 'failed', testReportPending: false, commitSha,
    } as DeployRecord);
    await w.fixTests_onDeploy(failure('drun_1', 'c1', Date.now() - 20 * MIN));
    const job = w.jobs.getByGitBranch(SERVER, 'ticket-fix1')!;
    expect(job.startedByUserId).toBeNull();

    // Someone else's merge deploys before the fix lands, and fails.
    await w.fixTests_onDeploy(failure('drun_2', 'c2', Date.now()));
    expect(w.projects.get(w.project.id)!.autoFixTestsState).toMatchObject({ attempts: 1, lastJobId: job.id });
    expect(w.projects.get(w.project.id)!.autoFixTestsState?.stoppedAt).toBeUndefined();

    // The fix finishes, passes its audit, and merges — though its armer is not on the list.
    w.openPr('fixsha');
    w.jobs.recordReadyHead(job.id, 'fixsha');
    w.tasks.set('fix-task-1', { ...w.tasks.get('fix-task-1')!, status: 'done' });
    w.setJobStatus(job.id, 'completed');
    await vi.waitFor(() => expect(w.decisions.at(-1)).toBe('audit_pending'));
    w.passAudit('fixsha');
    await vi.waitFor(() => expect(w.github.mergePullRequest).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(w.deploys).toHaveLength(1));
    expect(w.deploys[0]).toMatchObject({ environmentId: STAGING.id, automatic: { testFix: true } });
    expect(w.projects.get(w.project.id)!.autoFixTestsState?.lastFixLandedAt).toBeTruthy();
  });
});
