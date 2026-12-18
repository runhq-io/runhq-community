/**
 * A task keeps its job when the job's SESSION ends.
 *
 * Closing a job (the deployed-jobs reaper's reclaim, a manual close, crash
 * recovery) stops its live coder; the row, transcript, worktree and branch all
 * stay. It used to also erase the task → job link, which left a shipped task
 * pointing at nothing: the task offered "Assign Agent" (disabled — it is
 * deployed) and no way back to the conversation that did the work. Only
 * deleting the job removes what the link points at, so only delete clears it.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { CanonicalTask } from '@runhq/server-protocol';
import { initDb, closeDb, getDb } from '../db/index.js';
import { JobService } from './JobService.js';
import { CanonicalTaskExecutionStateService } from './CanonicalTaskExecutionStateService.js';

const SERVER_ID = 'ws_test_task_link';
const TASK_ID = '0e000028-0000-4000-8000-000000000000';

describe('JobService — the task → job link', () => {
  let jobs: JobService;
  let states: CanonicalTaskExecutionStateService;
  let jobId: string;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    jobs = new JobService(getDb());
    states = new CanonicalTaskExecutionStateService(getDb());
    states.ensureCanonicalTaskExecutionState({
      id: TASK_ID,
      serverId: SERVER_ID,
      workspaceProjectId: 'proj_1',
      workspaceChannelId: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as unknown as CanonicalTask);
    jobId = jobs.create({ agentId: 'ae_coder', projectId: 'proj_1', todoId: TASK_ID, name: 'fix it' }, SERVER_ID).id;
    states.assignCanonicalTask(TASK_ID, 'ae_coder', jobId);
  });

  afterEach(() => closeDb());

  const link = () => {
    const state = states.getCanonicalTaskExecutionState(TASK_ID)!;
    return { agentId: state.assignedAgentId, jobId: state.jobId };
  };

  it('survives close()', () => {
    jobs.close(jobId);
    expect(link()).toEqual({ agentId: 'ae_coder', jobId });
  });

  it('survives the startClose → finishClose teardown the reaper runs', () => {
    jobs.startClose(jobId);
    jobs.finishClose(jobId);
    expect(jobs.get(jobId)!.status).toBe('completed');
    expect(link()).toEqual({ agentId: 'ae_coder', jobId });
  });

  it('survives an archive', () => {
    jobs.close(jobId);
    jobs.archiveByUser(jobId, 'u1');
    expect(link()).toEqual({ agentId: 'ae_coder', jobId });
  });

  it('is cleared when the job itself is deleted', () => {
    jobs.delete(jobId);
    expect(link()).toEqual({ agentId: null, jobId: null });
  });
});
