/**
 * End-to-end integration test for the auto-close-deployed-jobs reaper.
 *
 * Unlike the unit test (which stubs every collaborator), this wires the REAL
 * JobService, JobLifecycleService, ProjectService, and CanonicalTaskExecution-
 * StateService against in-memory SQLite. Only the BE task API and the channel-
 * teardown side effects are stubbed. This exercises the actual SQL candidate
 * query (COALESCE anchor + INNER JOIN), the real reclaim→archive interaction,
 * and the real config parse — the pieces the unit stubs can't cover.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { JobService } from './JobService.js';
import { JobLifecycleService } from './JobLifecycleService.js';
import { ProjectService } from './TankService.js';
import { CanonicalTaskExecutionStateService } from './CanonicalTaskExecutionStateService.js';
import { AutoCloseDeployedJobsService } from './AutoCloseDeployedJobsService.js';
import { makeDeployedStatus } from '@runhq/server-protocol';
import { canonicalTaskExecutionStates } from '../db/schema.js';

const SERVER_ID = 'ws_autoclose_integ';
const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY;

function makeReaper(deps: {
  jobService: JobService;
  jobLifecycleService: JobLifecycleService;
  projectService: ProjectService;
  getTask: ReturnType<typeof vi.fn>;
}) {
  return new AutoCloseDeployedJobsService({
    jobService: deps.jobService,
    jobLifecycleService: deps.jobLifecycleService,
    projectService: deps.projectService,
    canonicalTaskApi: { getTask: deps.getTask } as any,
    eventBus: { emit: () => true },
    serverId: SERVER_ID,
    now: () => NOW,
  });
}

describe('AutoCloseDeployedJobsService (integration, real services)', () => {
  let jobService: JobService;
  let lifecycle: JobLifecycleService;
  let projectService: ProjectService;
  let execStates: CanonicalTaskExecutionStateService;
  let teardownCalls: string[];

  beforeEach(() => {
    initDb({ path: ':memory:' });
    const db = getDb();
    jobService = new JobService(db);
    projectService = new ProjectService(db);
    execStates = new CanonicalTaskExecutionStateService(db);
    teardownCalls = [];
    lifecycle = new JobLifecycleService({
      jobService,
      channelService: { get: () => null, delete: () => true } as any,
      channelTeardown: {
        teardown: async (channelId: string) => {
          teardownCalls.push(channelId);
          return { channelId, steps: [], failures: 0, durationMs: 0 };
        },
      } as any,
      eventBus: { emit: () => {} } as any,
    });
  });

  afterEach(() => {
    closeDb();
  });

  /** Create a project carrying an enabled rule with the given threshold. */
  function makeProject(deployedThresholdMs: number) {
    const project = projectService.create({ serverId: SERVER_ID, name: 'Proj' });
    projectService.update(project.id, {
      autoCloseDeployedJobs: { enabled: true, deployedThresholdMs },
    });
    return projectService.get(project.id)!;
  }

  /** Insert an execution state for a todo, optionally with a deploy anchor. */
  function linkTodo(todoId: string, canonicalTaskId: string, projectId: string, deployedAt: number | null) {
    getDb().insert(canonicalTaskExecutionStates).values({
      todoId, canonicalTaskId, serverId: SERVER_ID, projectId,
      channelId: null, assignedAgentId: null, jobId: null, deployedAt,
      sortOrder: 0, isPinned: 0, createdAt: NOW - 30 * DAY, updatedAt: NOW - 30 * DAY,
    }).run();
  }

  /** Create an idle job with a rest-anchor and a backing channel. */
  function makeIdleJob(projectId: string, todoId: string, closedAt: number) {
    const job = jobService.create({ agentId: 'ae_1', projectId, todoId, name: 'Job' }, SERVER_ID);
    jobService.setChannelId(job.id, `ch_${job.id}`);
    // Job is created idle; force the rest-anchor so it's a candidate.
    getDb().run(`UPDATE jobs SET closed_at = ${closedAt} WHERE id = '${job.id}'`);
    return jobService.get(job.id)!;
  }

  it('closes the session and archives a job whose task has been deployed past the threshold', async () => {
    const project = makeProject(7 * DAY);
    linkTodo('todo_1', 'ct_1', project.id, NOW - 10 * DAY); // deployed 10 days ago
    const job = makeIdleJob(project.id, 'todo_1', NOW - 12 * DAY);
    const getTask = vi.fn().mockResolvedValue({ status: makeDeployedStatus('prod') });

    const result = await makeReaper({ jobService, jobLifecycleService: lifecycle, projectService, getTask }).runOnce();

    expect(result).toEqual({ closed: 1 });
    const after = jobService.get(job.id)!; // soft-archive: get() still returns the row
    // Session torn down (channel teardown ran) …
    expect(teardownCalls).toEqual([`ch_${job.id}`]);
    // … status transitioned idle → completed, and the row is archived.
    expect(after.status).toBe('completed');
    expect(after.archivedAt).not.toBeNull();
  });

  it('tells every open client the job is archived, not just that its session closed', async () => {
    // Clients learn of job changes only through `job:change`. The reaper's
    // session teardown announced the close, then the archive was written with
    // no announcement, so every tab that had the job open kept it unarchived.
    const emitted: Array<{ id: string; archivedAt: number | null | undefined; action: string }> = [];
    const eventBus = { emit: (name: string, job: any, action: string) => { if (name === 'job:change') emitted.push({ id: job.id, archivedAt: job.archivedAt, action }); } } as any;
    lifecycle = new JobLifecycleService({
      jobService,
      channelService: { get: () => null, delete: () => true } as any,
      channelTeardown: { teardown: async (channelId: string) => ({ channelId, steps: [], failures: 0, durationMs: 0 }) } as any,
      eventBus,
    });
    const project = makeProject(7 * DAY);
    linkTodo('todo_1', 'ct_1', project.id, NOW - 10 * DAY);
    const job = makeIdleJob(project.id, 'todo_1', NOW - 12 * DAY);
    const getTask = vi.fn().mockResolvedValue({ status: makeDeployedStatus('prod') });

    await new AutoCloseDeployedJobsService({
      jobService, jobLifecycleService: lifecycle, projectService,
      canonicalTaskApi: { getTask } as any, serverId: SERVER_ID, now: () => NOW, eventBus,
    }).runOnce();

    const last = emitted.filter((e) => e.id === job.id).at(-1);
    expect(last?.archivedAt).toBe(NOW);
  });

  it('leaves a job whose task deployed too recently untouched', async () => {
    const project = makeProject(7 * DAY);
    linkTodo('todo_1', 'ct_1', project.id, NOW - 2 * DAY); // deployed only 2 days ago
    const job = makeIdleJob(project.id, 'todo_1', NOW - 20 * DAY); // rested long ago (must not matter)
    const getTask = vi.fn().mockResolvedValue({ status: makeDeployedStatus('prod') });

    const result = await makeReaper({ jobService, jobLifecycleService: lifecycle, projectService, getTask }).runOnce();

    expect(result).toEqual({ closed: 0 });
    expect(getTask).not.toHaveBeenCalled(); // filtered out by the SQL anchor, no BE call
    expect(teardownCalls).toEqual([]);
    expect(jobService.get(job.id)!.status).toBe('idle');
    expect(jobService.get(job.id)!.archivedAt).toBeNull();
  });

  it('leaves a job whose task is no longer deployed (reopened) untouched despite an old anchor', async () => {
    const project = makeProject(7 * DAY);
    linkTodo('todo_1', 'ct_1', project.id, NOW - 30 * DAY); // stale anchor
    const job = makeIdleJob(project.id, 'todo_1', NOW - 30 * DAY);
    const getTask = vi.fn().mockResolvedValue({ status: 'in_progress' }); // reopened out of deployed

    const result = await makeReaper({ jobService, jobLifecycleService: lifecycle, projectService, getTask }).runOnce();

    expect(result).toEqual({ closed: 0 });
    expect(getTask).toHaveBeenCalledOnce(); // pre-filtered in, but BE gate rejected it
    expect(teardownCalls).toEqual([]);
    expect(jobService.get(job.id)!.archivedAt).toBeNull();
  });

  it('falls back to closed_at for a legacy deployed task with no deploy anchor', async () => {
    const project = makeProject(7 * DAY);
    linkTodo('todo_1', 'ct_1', project.id, null); // no deployed_at (pre-feature)
    const job = makeIdleJob(project.id, 'todo_1', NOW - 10 * DAY); // closed_at is old enough
    const getTask = vi.fn().mockResolvedValue({ status: 'deployed' }); // legacy bare status

    const result = await makeReaper({ jobService, jobLifecycleService: lifecycle, projectService, getTask }).runOnce();

    expect(result).toEqual({ closed: 1 });
    expect(jobService.get(job.id)!.archivedAt).not.toBeNull();
  });
});
