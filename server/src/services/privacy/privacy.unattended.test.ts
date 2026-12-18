/**
 * RunHQ's own automations and other members never act on a private browser job, whatever path they take:
 *  - a job on the task a private job works (startCoderJob, which the assistant's unattended `create_job` calls; the
 *    scheduler's JobCreator; POST /api/jobs) would take that task over: JobService.create refuses it for everyone but
 *    the member, so every caller inherits it;
 *  - the workflow engine's entry points (a message into the job's loop — the activity monitor's [REFLECTION:STALL] —,
 *    starting a run, cancelling one) ask the JobActGuard: RunHQ itself (null) acts on no private job.
 * Over the privacy harness's real stack (its private job created through POST /api/jobs).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { closeDb, getDb } from '../../db/index.js';
import { privacyHarness, h, DAVE, CHARLIE } from './privacyHttpHarness.js';
import { startCoderJob } from '../coder/startCoderJob.js';
import { JobPrivacyError } from './JobPrivacy.js';
import { WorkflowEngine } from '../../workflow/engine.js';
import { WorkflowEventBus } from '../../workflow/eventBus.js';
import { WorkflowService } from '../../workflow/service.js';
import { WorkflowRunService } from '../../workflow/runService.js';
import { NodeExecutorRegistry } from '../../workflow/executors/base.js';
import type { Todo } from '@runhq/server-protocol';

afterEach(() => closeDb());

const TASK = 'todo_private_task';

async function withPrivateTask() {
  const t = await privacyHarness();
  // The private job works the task (its row names it, as POST /jobs with a todoId leaves it).
  (getDb() as unknown as { $client: import('better-sqlite3').Database }).$client.prepare('UPDATE jobs SET todo_id = ? WHERE id = ?').run(TASK, t.job.id);
  expect(t.privacy.privateJobsOfTodo(TASK)).toEqual([t.job.id]);
  return t;
}

describe('a private job’s task', () => {
  it('refuses startCoderJob (the unattended create_job’s path) a new job on it, as RunHQ or as a teammate', async () => {
    const t = await withPrivateTask();
    const deps = {
      config: t.config, db: getDb(), jobService: t.jobService, channelService: t.channelService, projectService: t.projectService,
      agentEntityService: t.agentEntityService, worktreeManager: {} as never, todoService: {} as never, canonicalTaskApi: {} as never, eventBus: t.eventBus, workflowSubsystem: null,
    };
    const task = { id: TASK, title: 'Export the users', description: null, canonicalTaskId: 'ct_1' } as unknown as Todo;
    const before = t.jobService.listByServer(t.config.serverId).length;
    for (const actor of [{ userId: null, userName: 'RunHQ' }, { userId: 'dave', userName: 'dave' }]) {
      await expect(startCoderJob(deps, { actor, projectId: t.job.projectId, task, coder: 'claude' })).rejects.toBeInstanceOf(JobPrivacyError);
    }
    // Nothing was made, and the task still names only the private job.
    expect(t.jobService.listByServer(t.config.serverId).length).toBe(before);
    expect(t.privacy.privateJobsOfTodo(TASK)).toEqual([t.job.id]);
  });

  it('refuses POST /api/jobs on it to a teammate, and opens its member’s job for its member', async () => {
    const t = await withPrivateTask();
    const dave = await t.start(DAVE, { todoId: TASK, command: 'take it over' });
    expect(dave.status).toBe(403);
    expect((await dave.json()).code).toBe('job_private');
    const charlie = await t.start(CHARLIE, { todoId: TASK, command: 'carry on' });
    // The task has an open job (the private one): its member starting it again opens that job, never another.
    expect(charlie.status).toBe(200);
    expect((await charlie.json()).data.id).toBe(t.job.id);
    void h;
  });
});

describe('the workflow engine’s entry points', () => {
  function engineOf(t: Awaited<ReturnType<typeof privacyHarness>>): WorkflowEngine {
    const db = getDb();
    const engine = new WorkflowEngine(new WorkflowService(db), new WorkflowRunService(db), new NodeExecutorRegistry(), new WorkflowEventBus(), vi.fn());
    engine.setActGuard(t.privacy);
    return engine;
  }

  it('refuses RunHQ’s [REFLECTION:STALL] (and any teammate’s message) into a private job’s loop', async () => {
    const t = await privacyHarness();
    const engine = engineOf(t);
    const append = vi.fn();
    engine.registerActiveLoop(t.job.id, { append });
    expect(() => engine.appendToActiveLoop(t.job.id, '[REFLECTION:STALL] re-plan', null)).toThrow(JobPrivacyError);
    expect(() => engine.appendToActiveLoop(t.job.id, 'do this instead', 'dave')).toThrow(JobPrivacyError);
    expect(append).not.toHaveBeenCalled();
    // Its member's own message reaches it; a team job's loop takes RunHQ's.
    expect(engine.appendToActiveLoop(t.job.id, 'continue', 'charlie')).toBe(true);
    engine.registerActiveLoop(t.teamJob.id, { append });
    expect(engine.appendToActiveLoop(t.teamJob.id, '[REFLECTION:STALL] re-plan', null)).toBe(true);
    expect(append.mock.calls.map((c) => c[0])).toEqual(['continue', '[REFLECTION:STALL] re-plan']);
  });

  it('refuses starting a browser job’s run to anyone but its member; any member may cancel it (stopping), RunHQ itself not', async () => {
    const t = await privacyHarness();
    const engine = engineOf(t);
    for (const who of [null, 'dave']) {
      await expect(engine.enqueue({ jobId: t.job.id, agentId: null, triggerNodeId: 'trigger', triggerInput: {}, actingUserId: who })).rejects.toBeInstanceOf(JobPrivacyError);
    }
    expect(() => engine.cancelJob(t.job.id, null)).toThrow(JobPrivacyError);
    expect(engine.cancelJob(t.job.id, 'dave')).toBe(false);
    expect(engine.cancelJob(t.job.id, 'charlie')).toBe(false);
    expect(engine.cancelJob(t.teamJob.id, null)).toBe(false);
  });
});
