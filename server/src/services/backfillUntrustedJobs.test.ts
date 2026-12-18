import { describe, it, expect, vi } from 'vitest';
import { backfillUntrustedJobs, type BackfillDeps } from './backfillUntrustedJobs.js';

interface FakeJob {
  id: string;
  todoId?: string | null;
  untrusted: boolean;
  status?: string;
}

function makeDeps(jobs: FakeJob[], sourceTypes: Record<string, 'native' | 'widget' | 'evolve' | null | Error>) {
  const setUntrustedCalls: Array<{ id: string; untrusted: boolean }> = [];
  const jobService: BackfillDeps['jobService'] = {
    listBackfillCandidatesWithTodo: () => jobs,
    setUntrusted: (id: string, untrusted: boolean) => {
      setUntrustedCalls.push({ id, untrusted });
      const job = jobs.find((j) => j.id === id);
      if (job) job.untrusted = untrusted;
      return null;
    },
  };
  const resolveSourceType: BackfillDeps['resolveSourceType'] = vi.fn(async (todoId: string) => {
    const result = sourceTypes[todoId];
    if (result instanceof Error) throw result;
    return result ?? null;
  });
  return { jobService, resolveSourceType, setUntrustedCalls };
}

describe('backfillUntrustedJobs', () => {
  it('flips a widget-origin active job with untrusted:false and counts it', async () => {
    const jobs: FakeJob[] = [{ id: 'job_widget', todoId: 'todo_widget', untrusted: false }];
    const { jobService, resolveSourceType, setUntrustedCalls } = makeDeps(jobs, {
      todo_widget: 'widget',
    });

    const count = await backfillUntrustedJobs({ jobService, resolveSourceType });

    expect(count).toBe(1);
    expect(setUntrustedCalls).toEqual([{ id: 'job_widget', untrusted: true }]);
    expect(jobs[0].untrusted).toBe(true);
  });

  it('flags a job whose canonical task is an Evolve task', async () => {
    const jobs: FakeJob[] = [{ id: 'job_evolve', todoId: 'todo_evolve', untrusted: false }];
    const { jobService, resolveSourceType, setUntrustedCalls } = makeDeps(jobs, {
      todo_evolve: 'evolve',
    });

    const count = await backfillUntrustedJobs({ jobService, resolveSourceType });

    expect(count).toBe(1);
    expect(setUntrustedCalls).toEqual([{ id: 'job_evolve', untrusted: true }]);
    expect(jobs[0].untrusted).toBe(true);
  });

  it('does not touch a native-origin job', async () => {
    const jobs: FakeJob[] = [{ id: 'job_native', todoId: 'todo_native', untrusted: false }];
    const { jobService, resolveSourceType, setUntrustedCalls } = makeDeps(jobs, {
      todo_native: 'native',
    });

    const count = await backfillUntrustedJobs({ jobService, resolveSourceType });

    expect(count).toBe(0);
    expect(setUntrustedCalls).toEqual([]);
    expect(jobs[0].untrusted).toBe(false);
  });

  it('skips a job that is already untrusted without a redundant setUntrusted call', async () => {
    const jobs: FakeJob[] = [{ id: 'job_already', todoId: 'todo_widget', untrusted: true }];
    const { jobService, resolveSourceType, setUntrustedCalls } = makeDeps(jobs, {
      todo_widget: 'widget',
    });

    const count = await backfillUntrustedJobs({ jobService, resolveSourceType });

    expect(count).toBe(0);
    expect(setUntrustedCalls).toEqual([]);
    // resolveSourceType shouldn't even be consulted for an already-untrusted job.
    expect(resolveSourceType).not.toHaveBeenCalled();
  });

  it('skips a job with no todoId', async () => {
    const jobs: FakeJob[] = [{ id: 'job_no_todo', todoId: null, untrusted: false }];
    const { jobService, resolveSourceType, setUntrustedCalls } = makeDeps(jobs, {});

    const count = await backfillUntrustedJobs({ jobService, resolveSourceType });

    expect(count).toBe(0);
    expect(setUntrustedCalls).toEqual([]);
    expect(resolveSourceType).not.toHaveBeenCalled();
  });

  it('flips a COMPLETED widget-origin job (candidates now include terminal statuses, since a completed job can still be resumed)', async () => {
    const jobs: FakeJob[] = [
      { id: 'job_completed_widget', todoId: 'todo_widget', untrusted: false, status: 'completed' },
    ];
    const { jobService, resolveSourceType, setUntrustedCalls } = makeDeps(jobs, {
      todo_widget: 'widget',
    });

    const count = await backfillUntrustedJobs({ jobService, resolveSourceType });

    expect(count).toBe(1);
    expect(setUntrustedCalls).toEqual([{ id: 'job_completed_widget', untrusted: true }]);
    expect(jobs[0].untrusted).toBe(true);
  });

  it('is best-effort: a resolveSourceType failure for one job does not abort the sweep and does not throw', async () => {
    const jobs: FakeJob[] = [
      { id: 'job_fails', todoId: 'todo_fails', untrusted: false },
      { id: 'job_widget', todoId: 'todo_widget', untrusted: false },
      { id: 'job_native', todoId: 'todo_native', untrusted: false },
    ];
    const { jobService, resolveSourceType, setUntrustedCalls } = makeDeps(jobs, {
      todo_fails: new Error('BE unreachable'),
      todo_widget: 'widget',
      todo_native: 'native',
    });

    const count = await backfillUntrustedJobs({ jobService, resolveSourceType });

    expect(count).toBe(1);
    expect(setUntrustedCalls).toEqual([{ id: 'job_widget', untrusted: true }]);
    expect(jobs.find((j) => j.id === 'job_fails')!.untrusted).toBe(false);
  });
});
