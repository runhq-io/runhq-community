import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useJobStore } from './jobStore';

/**
 * `endJob` is what every "end session" / "close job" surface does: end the
 * session and archive the job. It used to be close-then-DELETE, which threw
 * away the conversation a task needs to be continued from.
 */
function installJobsApi(api: { close: (...a: unknown[]) => Promise<unknown>; setArchived?: (...a: unknown[]) => Promise<unknown>; delete?: (...a: unknown[]) => Promise<unknown> }) {
  (globalThis as any).window = (globalThis as any).window ?? {};
  (globalThis as any).window.server = { jobs: { delete: vi.fn(), setArchived: vi.fn(), ...api } };
}

describe('jobStore.endJob', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useJobStore.setState({ jobs: new Map([['job_1', { id: 'job_1', status: 'working', archivedAt: null } as any]]) });
  });

  it('ends the session, archives the job and keeps it', async () => {
    const setArchived = vi.fn().mockResolvedValue({ id: 'job_1', status: 'completed', archivedAt: 123, archiveReason: { kind: 'manual', userId: 'u1' } });
    const del = vi.fn();
    installJobsApi({
      close: vi.fn().mockResolvedValue({ job: { id: 'job_1', status: 'completed', archivedAt: null }, worktree: null }),
      setArchived,
      delete: del,
    });

    const result = await useJobStore.getState().endJob('job_1', { cleanupWorktree: true });

    expect(result).toEqual({ worktree: null });
    expect(setArchived).toHaveBeenCalledWith('job_1', true);
    expect(del).not.toHaveBeenCalled();
    expect(useJobStore.getState().jobs.get('job_1')).toMatchObject({ status: 'completed', archivedAt: 123 });
  });

  it('leaves the job alone when the close request failed', async () => {
    const setArchived = vi.fn();
    installJobsApi({ close: vi.fn().mockResolvedValue(null), setArchived });

    expect(await useJobStore.getState().endJob('job_1')).toBeNull();
    expect(setArchived).not.toHaveBeenCalled();
  });
});

describe('jobStore.deleteJob', () => {
  beforeEach(() => {
    useJobStore.setState({ jobs: new Map([['job_1', { id: 'job_1', status: 'completed', archivedAt: null } as any]]), selectedJobId: 'job_1' });
  });

  it('removes the job and hands back the worktree outcome', async () => {
    const del = vi.fn().mockResolvedValue({ worktree: { deleted: true, reason: 'merged', branch: 'b' } });
    installJobsApi({ close: vi.fn(), delete: del });

    const result = await useJobStore.getState().deleteJob('job_1', { cleanupWorktree: true });

    expect(del).toHaveBeenCalledWith('job_1', { cleanupWorktree: true });
    expect(result).toEqual({ worktree: { deleted: true, reason: 'merged', branch: 'b' } });
    expect(useJobStore.getState().jobs.has('job_1')).toBe(false);
    expect(useJobStore.getState().selectedJobId).toBeNull();
  });

  it('leaves the row to the other delete\'s broadcast when one is already running', async () => {
    installJobsApi({ close: vi.fn(), delete: vi.fn().mockResolvedValue('busy') });

    expect(await useJobStore.getState().deleteJob('job_1')).toBe('busy');
    expect(useJobStore.getState().jobs.has('job_1')).toBe(true);
  });

  it('keeps the job when the delete failed', async () => {
    installJobsApi({ close: vi.fn(), delete: vi.fn().mockResolvedValue(null) });

    expect(await useJobStore.getState().deleteJob('job_1')).toBeNull();
    expect(useJobStore.getState().jobs.has('job_1')).toBe(true);
  });
});
