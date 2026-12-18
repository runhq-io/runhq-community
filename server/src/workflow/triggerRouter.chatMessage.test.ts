import { describe, it, expect, vi } from 'vitest';
import { TriggerRouter } from './triggerRouter.js';

function makeRouter(nodes: Array<{ id: string; type: string; data: any }>) {
  const enqueue = vi.fn(() => 'run_1');
  const engine = { enqueue } as any;
  const workflowSvc = { forkForJob: () => ({ definition: { nodes } }) } as any;
  return { router: new TriggerRouter(engine, workflowSvc), enqueue };
}

describe('fireChatMessage', () => {
  it('enqueues the chat-message trigger with the message in triggerInput', async () => {
    const { router, enqueue } = makeRouter([
      { id: 'cm', type: 'trigger', data: { kind: 'chat-message' } },
      { id: 'term', type: 'terminal', data: {} },
    ]);
    const runId = await router.fireChatMessage({ actingUserId: null, jobId: 'job1', agentId: 'ae1', message: 'add a dark mode', origin: 'member', actor: { externalUserId: 'member:1', name: 'Dev' }, conversationId: 'conv1' });
    expect(runId).toBe('run_1');
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
      jobId: 'job1', agentId: 'ae1', triggerNodeId: 'cm',
      triggerInput: { message: 'add a dark mode', origin: 'member', actor: { externalUserId: 'member:1', name: 'Dev' }, conversationId: 'conv1', kind: 'chat-message' },
    }));
  });

  it('works without a conversationId (workspace-member origin)', async () => {
    const { router, enqueue } = makeRouter([
      { id: 'cm', type: 'trigger', data: { kind: 'chat-message' } },
    ]);
    const runId = await router.fireChatMessage({ actingUserId: null, jobId: 'j', agentId: null, message: 'hi', origin: 'member', actor: { externalUserId: 'member:2' } });
    expect(runId).toBe('run_1');
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
      triggerInput: { message: 'hi', origin: 'member', actor: { externalUserId: 'member:2' }, conversationId: undefined, kind: 'chat-message' },
    }));
  });

  it('returns null when the graph has no chat-message trigger', async () => {
    const { router, enqueue } = makeRouter([{ id: 'js', type: 'trigger', data: { kind: 'job-started' } }]);
    expect(await router.fireChatMessage({ actingUserId: null, jobId: 'j', agentId: null, message: 'x', origin: 'member', actor: { externalUserId: 'a' } })).toBeNull();
    expect(enqueue).not.toHaveBeenCalled();
  });
});
