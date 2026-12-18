import { describe, it, expect, vi } from 'vitest';
import type { Job } from '@runhq/server-protocol';
import { recordFollowupStopped, type FollowupStoppedPayload } from './githubJobFollowup.js';

const job = { id: 'j1', projectId: 'p1', gitBranch: 'ticket-x', todoId: 'todo1' } as unknown as Job;
const sender = { senderId: 'system', senderName: 'RunHQ' };

describe('recordFollowupStopped — says the hand-back on the bus', () => {
  it('emits followup:stopped for the job’s branch, even with no ticket log to write', async () => {
    const emitted: FollowupStoppedPayload[] = [];
    const eventBus = { emit: vi.fn((_e: string, p: unknown) => { emitted.push(p as FollowupStoppedPayload); }) };
    await recordFollowupStopped({ serverId: 'ws', activityRecorder: null, eventBus }, {
      branch: 'ticket-x', job, kind: 'audit_fix', reason: 'round_cap', sender,
    });
    expect(eventBus.emit).toHaveBeenCalledWith('followup:stopped', expect.anything());
    expect(emitted).toEqual([{ projectId: 'p1', branch: 'ticket-x', kind: 'audit_fix', reason: 'round_cap' }]);
  });

  it('emits nothing without a job or branch to name', async () => {
    const eventBus = { emit: vi.fn() };
    await recordFollowupStopped({ serverId: 'ws', activityRecorder: null, eventBus }, {
      branch: null, todoId: 'todo1', kind: 'audit_fix', reason: 'round_cap', sender,
    });
    expect(eventBus.emit).not.toHaveBeenCalled();
  });
});
