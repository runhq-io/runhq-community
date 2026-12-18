import { describe, it, expect, vi } from 'vitest';
import { makeWorkflowChatNotifier } from './workflowChatNotifier.js';

describe('WorkflowChatNotifier', () => {
  it('posts to the channel that owns the job', async () => {
    const postSystemMessage = vi.fn().mockResolvedValue(undefined);
    const notifier = makeWorkflowChatNotifier({
      jobService: { get: () => ({ id: 'job-1', channelId: 'channel-A' }) } as any,
      postSystemMessage,
    });
    await notifier.systemMessage('job-1', 'hello');
    expect(postSystemMessage).toHaveBeenCalledWith('channel-A', 'hello');
  });

  it('drops silently when the job does not exist', async () => {
    const postSystemMessage = vi.fn();
    const notifier = makeWorkflowChatNotifier({
      jobService: { get: () => undefined } as any,
      postSystemMessage,
    });
    await notifier.systemMessage('ghost', 'x');
    expect(postSystemMessage).not.toHaveBeenCalled();
  });

  it('drops silently when the job has no channel', async () => {
    const postSystemMessage = vi.fn();
    const notifier = makeWorkflowChatNotifier({
      jobService: { get: () => ({ id: 'job-1', channelId: null }) } as any,
      postSystemMessage,
    });
    await notifier.systemMessage('job-1', 'x');
    expect(postSystemMessage).not.toHaveBeenCalled();
  });

  it('logs but does not rethrow when postSystemMessage rejects', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const postSystemMessage = vi.fn().mockRejectedValue(new Error('boom'));
    const notifier = makeWorkflowChatNotifier({
      jobService: { get: () => ({ id: 'job-1', channelId: 'channel-A' }) } as any,
      postSystemMessage,
    });
    await expect(notifier.systemMessage('job-1', 'x')).resolves.toBeUndefined();
    expect(consoleSpy).toHaveBeenCalled();
    consoleSpy.mockRestore();
  });
});
