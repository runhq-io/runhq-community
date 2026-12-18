/**
 * The unattended `create_job` action through `startCoderJob` (ticket
 * d2427944 extracted the job-start sequence into it). Every job is on a
 * task (the executor files a prompt as one first — ticket e0100019); the
 * job's objective is the automation's steer when it passed one, else the
 * task's title, as `POST /api/jobs` records it.
 */
import { describe, it, expect, vi } from 'vitest';
import type { Todo } from '@runhq/server-protocol';

vi.mock('../services/coder/startCoderJob.js', () => ({
  startCoderJob: vi.fn(async () => ({ job: { id: 'job_1', name: 'Hero', untrusted: false }, projectName: 'Shop' })),
}));

import { startCoderJob } from '../services/coder/startCoderJob.js';
import { buildUnattendedActionDeps, type UnattendedWiringDeps } from './wireUnattendedActions.js';

const TASK = { id: 'todo_1', canonicalTaskId: 'c1', projectId: 'proj_1', title: 'Fix the hero', sourceType: 'native', updatedAt: 1 } as Todo;

function createJob() {
  const deps = {
    config: { serverId: 'srv_1' },
    taskReadService: { getFromSnapshotOrRemote: vi.fn(async () => TASK) },
    projectService: { get: vi.fn(() => ({ name: 'Shop' })) },
  } as unknown as UnattendedWiringDeps;
  return buildUnattendedActionDeps(deps).createJob;
}

const actor = { userId: 'u_1', userName: 'Ada' };

describe('unattended create_job', () => {
  it('keeps the automation’s steer as the job’s objective, on the task it names', async () => {
    await createJob()({ actor, projectId: 'proj_1', taskId: 'todo_1', prompt: 'Only touch the hero', coder: 'claude' } as never);
    expect(startCoderJob).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      task: TASK, prompt: 'Only touch the hero', objective: 'Only touch the hero',
    }));
  });

  it('names the task’s title as the objective when the automation gave no steer', async () => {
    await createJob()({ actor, projectId: 'proj_1', taskId: 'todo_1', coder: 'claude' } as never);
    const args = vi.mocked(startCoderJob).mock.calls.at(-1)![1];
    expect(args.objective).toBe('Fix the hero');
    expect(args.task).toBe(TASK);
  });
});
