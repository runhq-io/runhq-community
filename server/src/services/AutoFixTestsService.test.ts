import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { AutoFixTestsConfig, DeployEnvironment, DeployRecord, Project } from '@runhq/server-protocol';
import { AutoFixTestsService, type AutoFixTestsDeps } from './AutoFixTestsService.js';

const PROD: DeployEnvironment = { id: 'env-prod', name: 'production', branch: 'master', command: 'pnpm deploy', testCommand: 'pnpm test', onDeploySuccess: 'none' };
const MEMBER = { userId: 'u-jordan', userName: 'Jordan' };

function makeProject(cfg: Partial<AutoFixTestsConfig> = {}): Project {
  return {
    id: 'p1', serverId: 's1', name: 'App', sortOrder: 0, createdAt: 0, updatedAt: 0, baseBranch: 'master',
    github: { installationId: 1, repoOwner: 'o', repoName: 'r', defaultBranch: 'master', linkedAt: 0 } as Project['github'],
    deployConfig: { environments: [PROD] },
    autoFixTests: { enabled: true, environmentId: PROD.id, maxAttempts: 2, armedBy: MEMBER, ...cfg },
    autoFixTestsState: null,
  };
}

function run(id: string, over: Partial<DeployRecord> = {}): DeployRecord {
  return {
    id, projectId: 'p1', environmentId: PROD.id, environmentName: 'production', branch: 'master', command: 'pnpm deploy',
    startedAt: 1, finishedAt: 2, outcome: 'failure', testOutcome: 'failed', testReportPending: false, commitSha: `sha-${id}`,
    testLogTail: 'FAIL auth.test.ts', ...over,
  } as DeployRecord;
}

function harness(cfg: Partial<AutoFixTestsConfig> = {}, opts: { mayAct?: boolean; startFails?: string } = {}) {
  let project = makeProject(cfg);
  const bus = new EventEmitter();
  const started: Array<Parameters<AutoFixTestsDeps['startFix']>[0]> = [];
  const linked: Array<Parameters<AutoFixTestsDeps['linkTicket']>[0]> = [];
  const liveJobs = new Set<string>();
  const changes: Project[] = [];
  bus.on('project:change', (p: Project) => changes.push(p));
  const service = new AutoFixTestsService({
    projectService: {
      get: (id) => (id === project.id ? project : null),
      setAutoFixTestsState: (_id, state) => { project = { ...project, autoFixTestsState: state }; },
    },
    eventBus: bus as unknown as AutoFixTestsDeps['eventBus'],
    mayAct: () => opts.mayAct ?? true,
    isJobInProgress: (jobId) => liveJobs.has(jobId),
    startFix: async (input) => {
      if (opts.startFails) throw new Error(opts.startFails);
      started.push(input);
      const n = started.length;
      liveJobs.add(`job-${n}`);
      return { todoId: `todo-${n}`, jobId: `job-${n}`, branch: `fix-${n}` };
    },
    linkTicket: async (input) => { linked.push(input); },
    todoIdOfBranch: (_p, branch) => (/^fix-\d+$/.test(branch) ? `todo-${branch.slice(4)}` : null),
    now: () => 1000,
  });
  service.start();
  return {
    service, bus, started, linked, liveJobs, changes,
    get state() { return project.autoFixTestsState ?? null; },
    report: (rec: DeployRecord) => service.onDeployUpdate('p1', rec),
    /** A branch's merge reaching the project's checkout. */
    land: (branch: string) => bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'pr_merged', branch, sync: { baseBranch: 'master', outcome: 'fast_forwarded' } }),
  };
}

describe('AutoFixTestsService', () => {
  it('starts a fix job as the member who armed it, once the failure analysis is in, and links it to the run', async () => {
    const h = harness();
    await h.report(run('r1', { testReportPending: true }));
    expect(h.started).toHaveLength(0);

    await h.report(run('r1'));
    expect(h.started).toHaveLength(1);
    expect(h.started[0]).toMatchObject({ actor: MEMBER, projectId: 'p1', title: 'Fix failing tests blocking deploy to production' });
    expect(h.started[0]!.description).toContain('attempt 1 of 2');
    expect(h.linked).toEqual([{ projectId: 'p1', recordId: 'r1', kind: 'fix', todoId: 'todo-1' }]);
    expect(h.state).toMatchObject({ attempts: 1, lastRecordId: 'r1', lastCommitSha: 'sha-r1', lastTodoId: 'todo-1', lastJobId: 'job-1' });
    expect(h.changes.length).toBeGreaterThan(0);

    // The link echoes the same run back (with its ticket): no second job.
    await h.report(run('r1', { filedTickets: { fix: 'todo-1' } }));
    await h.report(run('r1'));
    expect(h.started).toHaveLength(1);
  });

  it('runs the loop: each new failing commit is the next attempt, past the cap it gives up, a successful deploy resets it', async () => {
    const h = harness();
    await h.report(run('r1'));
    // Someone re-deploys the same commit before the fix lands: same failure.
    await h.report(run('r1b', { commitSha: 'sha-r1' }));
    expect(h.started).toHaveLength(1);

    // The fix merged and deployed; tests still fail on the new commit.
    h.land('fix-1');
    await h.report(run('r2', { startedAt: 2000 }));
    expect(h.started).toHaveLength(2);
    expect(h.started[1]!.description).toContain('attempt 2 of 2');

    h.land('fix-2');
    await h.report(run('r3', { startedAt: 3000 }));
    expect(h.started).toHaveLength(2);
    expect(h.state).toMatchObject({ attempts: 2, stoppedAt: 1000, lastRecordId: 'r3' });
    await h.report(run('r4'));
    expect(h.started).toHaveLength(2);

    // Someone fixed it by hand: the deploy works and the count starts over.
    await h.report(run('r5', { outcome: 'success', testOutcome: 'passed' }));
    expect(h.state).toBeNull();
    await h.report(run('r6'));
    expect(h.started).toHaveLength(3);
    expect(h.started[2]!.description).toContain('attempt 1 of 2');
  });

  // Regression: Deploy pressed with the
  // tests skipped, the deploy command failed with exit 1, and no job started.
  it('a failed deploy command starts a fix job with the deploy log, filed in the run\'s deploy slot', async () => {
    const h = harness();
    await h.report(run('r1', {
      phase: 'deploying', testOutcome: 'skipped', testCommand: null, testLogTail: null, exitCode: 1,
      logTail: '#27 17.68 Preparing to unpack .../37-libpango.deb', testReportPending: undefined,
    }));
    expect(h.started).toHaveLength(1);
    expect(h.started[0]).toMatchObject({ actor: MEMBER, projectId: 'p1', title: 'Fix failed deploy to production' });
    expect(h.started[0]!.description).toContain('the deploy command failed on a deploy to production');
    expect(h.started[0]!.description).toContain('37-libpango.deb');
    expect(h.linked).toEqual([{ projectId: 'p1', recordId: 'r1', kind: 'deploy', todoId: 'todo-1' }]);
    expect(h.state).toMatchObject({ attempts: 1, lastRecordId: 'r1', lastTodoId: 'todo-1' });
  });

  it('handles the reports of one project in order, so two at once start one job', async () => {
    const h = harness();
    await Promise.all([h.report(run('r1')), h.report(run('r1'))]);
    expect(h.started).toHaveLength(1);
  });

  it('starts nothing when the member who armed it can no longer manage deploys, and says why', async () => {
    const h = harness({}, { mayAct: false });
    await h.report(run('r1'));
    expect(h.started).toHaveLength(0);
    expect(h.state).toMatchObject({ attempts: 0, lastRecordId: 'r1' });
    expect(h.state?.lastError).toMatch(/Jordan can no longer manage/);
  });

  it('a start that fails is not an attempt, and is not retried for the same run', async () => {
    const h = harness({}, { startFails: 'cloud unreachable' });
    await h.report(run('r1'));
    expect(h.state).toMatchObject({ attempts: 0, lastRecordId: 'r1', lastError: 'Could not start a fix job: cloud unreachable' });
    await h.report(run('r1'));
    expect(h.state?.attempts).toBe(0);
  });

  it('reset clears a loop that gave up', async () => {
    const h = harness({ maxAttempts: 1 });
    await h.report(run('r1'));
    h.land('fix-1');
    await h.report(run('r2', { startedAt: 2000 }));
    expect(h.state?.stoppedAt).toBe(1000);
    expect(h.service.reset('p1')).toBe(true);
    expect(h.state).toBeNull();
    expect(h.service.reset('p1')).toBe(false);
  });

  // Regression: a deploy of other merges failed while fix 3's PR was
  // still waiting; it was counted against the fix and the loop gave up.
  it('spends no attempt on a failing run that does not carry the fix yet', async () => {
    const h = harness();
    await h.report(run('r1'));
    // Someone else's merge deploys first and still fails: the fix is not in it.
    await h.report(run('r2', { startedAt: 500 }));
    expect(h.started).toHaveLength(1);
    expect(h.state).toMatchObject({ attempts: 1, lastFixBranch: 'fix-1' });
    expect(h.state?.stoppedAt).toBeUndefined();
    // The fix lands; a deploy carrying it fails: that is the next attempt.
    h.land('fix-1');
    expect(h.state?.lastFixLandedAt).toBe(1000);
    await h.report(run('r3', { startedAt: 2000 }));
    expect(h.started).toHaveLength(2);
  });

  it('records only the latest fix’s landing', () => {
    const h = harness();
    h.land('fix-9');
    expect(h.state).toBeNull();
  });

  it('listens on deploy:update', async () => {
    const h = harness();
    h.bus.emit('deploy:update', { projectId: 'p1', record: run('r1') });
    await new Promise((r) => setTimeout(r, 0));
    expect(h.started).toHaveLength(1);
  });
});
