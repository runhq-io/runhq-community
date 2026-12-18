import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useJobStore } from './jobStore';

/**
 * `ensureJob` backfills ONE job the list hydration never held — an archived
 * job, a deep link, or the coder a 'fixing' PR audit names. It remembers a miss
 * so a job that genuinely doesn't exist can't hammer the API on every render.
 *
 * That memory is permanent for the life of the store, which makes what counts
 * as a "miss" load-bearing: a transient 503 recorded as one leaves the job
 * unfetchable for the whole session. The store already says as much in its
 * catch ("do NOT record a miss"), but `serverApi.jobs.get` used to fold every
 * non-2xx into `null` and the catch never ran.
 */
function installJobsApi(get: (jobId: string) => Promise<unknown>) {
  (globalThis as any).window = (globalThis as any).window ?? {};
  (globalThis as any).window.server = { jobs: { get } };
}

describe('jobStore.ensureJob', () => {
  beforeEach(() => {
    useJobStore.setState({ jobs: new Map() });
  });

  it('backfills a job the list never held', async () => {
    installJobsApi(async () => ({ id: 'job_archived', status: 'idle', updatedAt: 5 }));
    await useJobStore.getState().ensureJob('job_archived');
    expect(useJobStore.getState().jobs.get('job_archived')?.status).toBe('idle');
  });

  it('remembers a genuine absence and does not ask twice', async () => {
    const get = vi.fn().mockResolvedValue(null);
    installJobsApi(get);
    await useJobStore.getState().ensureJob('job_gone');
    await useJobStore.getState().ensureJob('job_gone');
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('does NOT remember a not-yet-connected lookup as an absence', async () => {
    // The narrower half of the same trap: `jobs.get` used to answer null when
    // there was no server URL yet, so a lookup racing the initial connection
    // was indistinguishable from a 404 and the job could never be fetched again
    // for the rest of the session.
    const get = vi.fn()
      .mockRejectedValueOnce(new Error('Not connected'))
      .mockResolvedValueOnce({ id: 'job_early', status: 'idle', updatedAt: 3 });
    installJobsApi(get);

    await useJobStore.getState().ensureJob('job_early');
    expect(useJobStore.getState().jobs.has('job_early')).toBe(false);

    await useJobStore.getState().ensureJob('job_early');
    expect(useJobStore.getState().jobs.get('job_early')?.status).toBe('idle');
  });

  it('does NOT remember a transient failure as an absence', async () => {
    // The regression this guards: one 503 while the workspace is restarting
    // would otherwise make this job permanently unfetchable, so a 'fixing'
    // audit could never learn its coder had stopped.
    const get = vi.fn()
      .mockRejectedValueOnce(new Error('Failed to fetch job job_flaky: 503 Service Unavailable'))
      .mockResolvedValueOnce({ id: 'job_flaky', status: 'needs_help', updatedAt: 9 });
    installJobsApi(get);

    await useJobStore.getState().ensureJob('job_flaky');
    expect(useJobStore.getState().jobs.has('job_flaky')).toBe(false);

    await useJobStore.getState().ensureJob('job_flaky');
    expect(get).toHaveBeenCalledTimes(2);
    expect(useJobStore.getState().jobs.get('job_flaky')?.status).toBe('needs_help');
  });
});
