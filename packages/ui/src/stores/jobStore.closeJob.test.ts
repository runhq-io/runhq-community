import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useJobStore } from './jobStore';

/**
 * `closeJob` is what End Session calls. Its result must let a caller tell
 * THREE things apart: the request failed (nothing happened), the session ended
 * with no cleanup asked for, and the session ended with a cleanup outcome.
 * Collapsing the first two into `null` once made every ordinary End Session
 * report "the session couldn't be ended" — after it had ended.
 */
function installJobsApi(close: (...args: unknown[]) => Promise<unknown>) {
  (globalThis as any).window = (globalThis as any).window ?? {};
  (globalThis as any).window.server = { jobs: { close } };
}

describe('jobStore.closeJob', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useJobStore.setState({ jobs: new Map([['job_1', { id: 'job_1', status: 'working' } as any]]) });
  });

  it('resolves a success result — not null — when the session ended and no cleanup was requested', async () => {
    installJobsApi(vi.fn().mockResolvedValue({ job: { id: 'job_1', status: 'completed' }, worktree: null }));

    const result = await useJobStore.getState().closeJob('job_1');

    expect(result).toEqual({ worktree: null });
    expect(useJobStore.getState().jobs.get('job_1')?.status).toBe('completed');
  });

  it('carries the cleanup outcome when one was requested', async () => {
    const close = vi.fn().mockResolvedValue({
      job: { id: 'job_1', status: 'completed' },
      worktree: { deleted: false, reason: 'uncommitted', branch: 'ticket-abc' },
    });
    installJobsApi(close);

    const result = await useJobStore.getState().closeJob('job_1', { cleanupWorktree: true });

    expect(close).toHaveBeenCalledWith('job_1', { cleanupWorktree: true });
    expect(result).toEqual({ worktree: { deleted: false, reason: 'uncommitted', branch: 'ticket-abc' } });
  });

  it('resolves null only when the request itself failed', async () => {
    installJobsApi(vi.fn().mockResolvedValue(null));

    expect(await useJobStore.getState().closeJob('job_1')).toBeNull();
    // Nothing happened, so the local job is untouched.
    expect(useJobStore.getState().jobs.get('job_1')?.status).toBe('working');
  });

  it('resolves null when the request throws', async () => {
    installJobsApi(vi.fn().mockRejectedValue(new Error('offline')));

    expect(await useJobStore.getState().closeJob('job_1')).toBeNull();
  });
});
