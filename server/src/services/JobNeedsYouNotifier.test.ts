import { describe, expect, it, vi } from 'vitest';
import type { Job } from '@runhq/server-protocol';
import { JobNeedsYouNotifier } from './JobNeedsYouNotifier.js';

function setup(isPrivate = false) {
  const send = vi.fn().mockResolvedValue(undefined);
  const notifier = new JobNeedsYouNotifier({ projectName: () => 'App', isPrivate: () => isPrivate, send });
  return { send, notifier };
}
const job = (over: Partial<Job>) =>
  ({ id: 'j1', status: 'needs_help', name: 'Fix login', projectId: 'p1', ownerUserId: 'alice', startedByUserId: 'bob', ...over }) as Job;

describe('JobNeedsYouNotifier', () => {
  it('tells the owner once per wait, and again on the next wait', () => {
    const { send, notifier } = setup();
    notifier.onJobChange(job({}));
    notifier.onJobChange(job({ statusSummary: 'still waiting' }));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({ userId: 'alice', title: 'Fix login', projectId: 'p1', projectName: 'App', jobId: 'j1' });
    notifier.onJobChange(job({ status: 'working' }));
    notifier.onJobChange(job({}));
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('falls back to who started it; a job with neither tells nobody', () => {
    const { send, notifier } = setup();
    notifier.onJobChange(job({ ownerUserId: null }));
    expect(send.mock.calls[0][0].userId).toBe('bob');
    notifier.onJobChange(job({ id: 'j2', ownerUserId: null, startedByUserId: null }));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('never sends a private job\'s name', () => {
    const { send, notifier } = setup(true);
    notifier.onJobChange(job({}));
    expect(send.mock.calls[0][0].title).toBe('A job');
  });

  it('stays quiet about a wait its caller already announced', () => {
    const { send, notifier } = setup();
    notifier.alreadyTold('j1');
    notifier.onJobChange(job({}));
    expect(send).not.toHaveBeenCalled();
  });

  it('survives a failed send', async () => {
    const send = vi.fn().mockRejectedValue(new Error('down'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    new JobNeedsYouNotifier({ projectName: () => '', isPrivate: () => false, send }).onJobChange(job({}));
    await new Promise((r) => setTimeout(r));
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
