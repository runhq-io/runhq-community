import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useJobStore } from './jobStore';

/**
 * The archived half of the job store.
 *
 * `setJobArchived` is the sidebar's Archive / Unarchive action — optimistic,
 * with rollback, like `setJobPinned`. `loadArchivedJobs` is what fills the
 * sidebar's Archived section: archived rows are excluded from every ordinary
 * list, so they have to be asked for, and asking for them must MERGE into the
 * map rather than replace it (`fetchJobs` replaces, and would drop every live
 * job the moment someone expanded the section).
 */
function installJobsApi(api: Record<string, unknown>) {
  (globalThis as any).window = (globalThis as any).window ?? {};
  (globalThis as any).window.server = { jobs: api };
}

const job = (id: string, over: Record<string, unknown> = {}) =>
  ({ id, projectId: 'p1', status: 'completed', archivedAt: null, updatedAt: 1, ...over }) as any;

describe('jobStore.setJobArchived', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useJobStore.setState({ jobs: new Map() });
  });

  it('un-archives optimistically, then adopts the server row', async () => {
    useJobStore.setState({ jobs: new Map([['job_1', job('job_1', { archivedAt: 900, archiveReason: { kind: 'manual', userId: 'u1' } })]]) });
    let resolve!: (j: unknown) => void;
    const setArchived = vi.fn(() => new Promise((r) => { resolve = r; }));
    installJobsApi({ setArchived });

    const inFlight = useJobStore.getState().setJobArchived('job_1', false);
    expect(useJobStore.getState().jobs.get('job_1')?.archivedAt).toBeNull();

    resolve(job('job_1', { archivedAt: null, updatedAt: 2 }));
    expect(await inFlight).toBe(true);
    expect(setArchived).toHaveBeenCalledWith('job_1', false);
    expect(useJobStore.getState().jobs.get('job_1')?.archiveReason ?? null).toBeNull();
  });

  it('archives optimistically', async () => {
    useJobStore.setState({ jobs: new Map([['job_1', job('job_1')]]) });
    installJobsApi({ setArchived: vi.fn().mockResolvedValue(job('job_1', { archivedAt: 4242 })) });

    expect(await useJobStore.getState().setJobArchived('job_1', true)).toBe(true);
    expect(useJobStore.getState().jobs.get('job_1')?.archivedAt).toBe(4242);
  });

  it('rolls the optimistic change back when the request fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    useJobStore.setState({ jobs: new Map([['job_1', job('job_1', { archivedAt: 900 })]]) });
    installJobsApi({ setArchived: vi.fn().mockRejectedValue(new Error('403')) });

    expect(await useJobStore.getState().setJobArchived('job_1', false)).toBe(false);
    expect(useJobStore.getState().jobs.get('job_1')?.archivedAt).toBe(900);
  });

  it('reports failure when the server answers without a job', async () => {
    useJobStore.setState({ jobs: new Map([['job_1', job('job_1', { archivedAt: 900 })]]) });
    installJobsApi({ setArchived: vi.fn().mockResolvedValue(null) });

    expect(await useJobStore.getState().setJobArchived('job_1', false)).toBe(false);
    expect(useJobStore.getState().jobs.get('job_1')?.archivedAt).toBe(900);
  });
});

describe('jobStore.loadArchivedJobs', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useJobStore.setState({ jobs: new Map() });
  });

  it('asks the server for archived rows and merges them in, keeping live jobs', async () => {
    useJobStore.setState({ jobs: new Map([['live', job('live')]]) });
    const list = vi.fn().mockResolvedValue([job('live'), job('old', { archivedAt: 900 })]);
    installJobsApi({ list });

    await useJobStore.getState().loadArchivedJobs('p1');

    expect(list).toHaveBeenCalledWith({ projectId: 'p1', includeArchived: true });
    expect(useJobStore.getState().jobs.get('live')).toBeTruthy();
    expect(useJobStore.getState().jobs.get('old')?.archivedAt).toBe(900);
  });

  it('never overwrites a live job with a staler copy from the archived fetch', async () => {
    useJobStore.setState({ jobs: new Map([['live', job('live', { status: 'working', updatedAt: 50 })]]) });
    installJobsApi({ list: vi.fn().mockResolvedValue([job('live', { status: 'completed', updatedAt: 10 })]) });

    await useJobStore.getState().loadArchivedJobs('p1');

    expect(useJobStore.getState().jobs.get('live')?.status).toBe('working');
  });

  it('drops rows the server no longer reports as archived', async () => {
    useJobStore.setState({ jobs: new Map([['gone', job('gone', { archivedAt: 900 })]]) });
    installJobsApi({ list: vi.fn().mockResolvedValue([job('gone', { archivedAt: null, updatedAt: 5 })]) });

    await useJobStore.getState().loadArchivedJobs('p1');

    expect(useJobStore.getState().jobs.get('gone')?.archivedAt).toBeNull();
  });

  it('leaves the store alone when the fetch fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    useJobStore.setState({ jobs: new Map([['live', job('live')]]) });
    installJobsApi({ list: vi.fn().mockRejectedValue(new Error('offline')) });

    await useJobStore.getState().loadArchivedJobs('p1');

    expect(useJobStore.getState().jobs.size).toBe(1);
  });
});
