import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useJobStore } from './jobStore';

/**
 * `reorderJobs` is the drop at the end of a drag in the Jobs list. It applies
 * the new order optimistically and persists it. The cost it is allowed to
 * have is part of the contract: a drop replaces the objects of the jobs that
 * MOVED and nothing else, because every row, the open job's pane and every
 * `useJob` re-render for a job whose identity changed — a drop that moves one
 * row must not read as "every job changed".
 */
function installJobsApi(reorder: (jobIds: string[]) => Promise<void>) {
  (globalThis as any).window = (globalThis as any).window ?? {};
  (globalThis as any).window.server = { jobs: { reorder } };
}

const seed = (n: number) => {
  const jobs = new Map(Array.from({ length: n }, (_, i) => [`job_${i}`, { id: `job_${i}`, status: 'idle', sortOrder: i } as any]));
  useJobStore.setState({ jobs });
  return jobs;
};

describe('jobStore.reorderJobs', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useJobStore.setState({ jobs: new Map() });
  });

  it('renumbers sortOrder by position and persists the full order', async () => {
    seed(4);
    const reorder = vi.fn().mockResolvedValue(undefined);
    installJobsApi(reorder);

    await useJobStore.getState().reorderJobs(['job_2', 'job_0', 'job_1', 'job_3']);

    const jobs = useJobStore.getState().jobs;
    expect(['job_0', 'job_1', 'job_2', 'job_3'].map((id) => jobs.get(id)!.sortOrder)).toEqual([1, 2, 0, 3]);
    expect(reorder).toHaveBeenCalledWith(['job_2', 'job_0', 'job_1', 'job_3']);
  });

  it('keeps the identity of every job whose position did not move', async () => {
    const before = seed(6);
    installJobsApi(vi.fn().mockResolvedValue(undefined));

    // job_4 moves up to slot 1; job_1..job_3 shift down; job_0 and job_5 stay.
    await useJobStore.getState().reorderJobs(['job_0', 'job_4', 'job_1', 'job_2', 'job_3', 'job_5']);

    const after = useJobStore.getState().jobs;
    expect(after).not.toBe(before);
    expect(after.get('job_0')).toBe(before.get('job_0'));
    expect(after.get('job_5')).toBe(before.get('job_5'));
    for (const moved of ['job_1', 'job_2', 'job_3', 'job_4']) {
      expect(after.get(moved)).not.toBe(before.get(moved));
    }
    expect(after.get('job_4')!.sortOrder).toBe(1);
    expect(after.get('job_3')!.sortOrder).toBe(4);
  });

  it('is a no-op on the store when the order already holds — no subscriber wakes', async () => {
    const before = seed(3);
    installJobsApi(vi.fn().mockResolvedValue(undefined));
    const listener = vi.fn();
    const unsubscribe = useJobStore.subscribe(listener);

    await useJobStore.getState().reorderJobs(['job_0', 'job_1', 'job_2']);

    expect(useJobStore.getState().jobs).toBe(before);
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('ignores ids it does not hold and still persists the order it was given', async () => {
    seed(2);
    const reorder = vi.fn().mockResolvedValue(undefined);
    installJobsApi(reorder);

    await useJobStore.getState().reorderJobs(['job_1', 'job_ghost', 'job_0']);

    const jobs = useJobStore.getState().jobs;
    expect(jobs.size).toBe(2);
    expect(jobs.get('job_1')!.sortOrder).toBe(0);
    expect(jobs.get('job_0')!.sortOrder).toBe(2);
    expect(reorder).toHaveBeenCalledWith(['job_1', 'job_ghost', 'job_0']);
  });

  it('puts the order back when the server refuses it, as a reload would show it', async () => {
    // The list showed a drop the server never saved, until a reload undid it
    // (a 403 the call swallowed). A refused order is undone on the spot, as
    // the owner, pin and archive changes beside it are.
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = seed(3);
    installJobsApi(vi.fn().mockRejectedValue(new Error('403')));

    await useJobStore.getState().reorderJobs(['job_2', 'job_0', 'job_1']);

    const jobs = useJobStore.getState().jobs;
    expect(['job_0', 'job_1', 'job_2'].map((id) => jobs.get(id)!.sortOrder)).toEqual([0, 1, 2]);
    expect(error).toHaveBeenCalled();
    // Undone to the very objects it had, so nothing re-renders for it.
    for (const id of ['job_0', 'job_1', 'job_2']) expect(jobs.get(id)).toBe(before.get(id));
  });

  it('leaves a job the server moved meanwhile where the server put it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    seed(3);
    let refuse!: (e: Error) => void;
    installJobsApi(() => new Promise<void>((_, reject) => { refuse = reject; }));

    const pending = useJobStore.getState().reorderJobs(['job_2', 'job_0', 'job_1']);
    // A teammate's reorder lands (job:change) before ours is refused.
    useJobStore.setState((s) => {
      const jobs = new Map(s.jobs);
      jobs.set('job_2', { ...jobs.get('job_2')!, sortOrder: 7 });
      return { jobs };
    });
    refuse(new Error('403'));
    await pending;

    const jobs = useJobStore.getState().jobs;
    expect(jobs.get('job_2')!.sortOrder).toBe(7);
    expect(jobs.get('job_0')!.sortOrder).toBe(0);
    expect(jobs.get('job_1')!.sortOrder).toBe(1);
  });
});
