import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useJobStore } from './jobStore';

/**
 * `setJobPinned` is the sidebar's Pin / Unpin action. It applies optimistically
 * (the pin glyph must appear the instant the user clicks), then reconciles with
 * whatever the server returns and rolls back when the request fails — the same
 * contract as `setJobOwner`.
 */
function installJobsApi(setPinned: (jobId: string, pinned: boolean) => Promise<unknown>) {
  (globalThis as any).window = (globalThis as any).window ?? {};
  (globalThis as any).window.server = { jobs: { setPinned } };
}

const seed = (pinnedAt: number | null) => {
  useJobStore.setState({
    jobs: new Map([['job_1', { id: 'job_1', status: 'completed', pinnedAt } as any]]),
  });
};

describe('jobStore.setJobPinned', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useJobStore.setState({ jobs: new Map() });
  });

  it('pins optimistically, then adopts the server-stamped pinnedAt', async () => {
    seed(null);
    let resolve!: (job: unknown) => void;
    const setPinned = vi.fn(() => new Promise((r) => { resolve = r; }));
    installJobsApi(setPinned);

    const inFlight = useJobStore.getState().setJobPinned('job_1', true);
    expect(useJobStore.getState().jobs.get('job_1')?.pinnedAt).toEqual(expect.any(Number));

    resolve({ id: 'job_1', status: 'completed', pinnedAt: 4242 });
    expect(await inFlight).toBe(true);

    expect(setPinned).toHaveBeenCalledWith('job_1', true);
    expect(useJobStore.getState().jobs.get('job_1')?.pinnedAt).toBe(4242);
  });

  it('unpins', async () => {
    seed(1000);
    installJobsApi(vi.fn().mockResolvedValue({ id: 'job_1', status: 'completed', pinnedAt: null }));

    await useJobStore.getState().setJobPinned('job_1', false);

    expect(useJobStore.getState().jobs.get('job_1')?.pinnedAt).toBeNull();
  });

  it('rolls back the optimistic pin when the request fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    seed(null);
    installJobsApi(vi.fn().mockRejectedValue(new Error('403')));

    expect(await useJobStore.getState().setJobPinned('job_1', true)).toBe(false);

    expect(useJobStore.getState().jobs.get('job_1')?.pinnedAt).toBeNull();
  });

  it('rolls back an optimistic unpin to the original pinnedAt when the request fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    seed(1000);
    installJobsApi(vi.fn().mockRejectedValue(new Error('403')));

    expect(await useJobStore.getState().setJobPinned('job_1', false)).toBe(false);

    expect(useJobStore.getState().jobs.get('job_1')?.pinnedAt).toBe(1000);
  });

  it('reports failure when the server answers without a job (404 / not connected)', async () => {
    seed(null);
    installJobsApi(vi.fn().mockResolvedValue(null));

    expect(await useJobStore.getState().setJobPinned('job_1', true)).toBe(false);
    expect(useJobStore.getState().jobs.get('job_1')?.pinnedAt).toBeNull();
  });
});
