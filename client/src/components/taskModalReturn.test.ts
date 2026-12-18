import { describe, it, expect } from 'vitest';
import { taskModalCloseTarget } from './taskModalReturn';

const jobs: Record<string, string> = { job_a: 'p_a', job_b: 'p_b' };
const lookup = (id: string) => jobs[id] ?? null;

describe('taskModalCloseTarget', () => {
  it('returns the originating job-tab path when fromJob is present', () => {
    expect(taskModalCloseTarget('?todo=task_1&fromJob=job_a', 'ws_a', lookup)).toEqual({
      jobId: 'job_a',
      projectId: 'p_a',
      path: '/server/ws_a/project/p_a/jobs/job_a',
    });
  });

  it('returns null for a normal close with no fromJob (stay on the Todo tab)', () => {
    expect(taskModalCloseTarget('?todo=task_1', 'ws_a', lookup)).toBeNull();
    expect(taskModalCloseTarget('', 'ws_a', lookup)).toBeNull();
  });

  it('returns null when the originating job no longer exists', () => {
    expect(taskModalCloseTarget('?fromJob=ghost', 'ws_a', lookup)).toBeNull();
  });

  it('returns null without a server id', () => {
    expect(taskModalCloseTarget('?fromJob=job_a', null, lookup)).toBeNull();
    expect(taskModalCloseTarget('?fromJob=job_a', undefined, lookup)).toBeNull();
  });

  it('handles the param surviving alongside others (order-independent)', () => {
    expect(taskModalCloseTarget('?fromJob=job_b&channel=c1&todo=t2', 'ws_z', lookup)?.path).toBe(
      '/server/ws_z/project/p_b/jobs/job_b',
    );
  });
});
