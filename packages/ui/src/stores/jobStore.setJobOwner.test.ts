import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useJobStore } from './jobStore';

/**
 * `setJobOwner` is the drop of a job onto another member's group. The server
 * refuses it (403) unless the member may manage that job; the optimistic
 * regroup must then be undone, not left on screen until a reload.
 */
describe('jobStore.setJobOwner', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useJobStore.setState({ jobs: new Map([['job_1', { id: 'job_1', status: 'idle', ownerUserId: 'alice' } as any]]) });
  });

  it('undoes the regroup when the server refuses the reassignment', async () => {
    (globalThis as any).window = (globalThis as any).window ?? {};
    (globalThis as any).window.server = {
      jobs: { setOwner: vi.fn().mockRejectedValue(new Error('Failed to set job owner: 403')) },
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await useJobStore.getState().setJobOwner('job_1', 'mallory');

    expect(useJobStore.getState().jobs.get('job_1')!.ownerUserId).toBe('alice');
  });
});
