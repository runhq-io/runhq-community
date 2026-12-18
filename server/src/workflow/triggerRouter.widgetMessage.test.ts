import { describe, it, expect, vi } from 'vitest';
import { TriggerRouter } from './triggerRouter.js';

function makeRouter(nodes: Array<{ id: string; type: string; data: any }>) {
  const enqueue = vi.fn(() => 'run_1');
  const engine = { enqueue } as any;
  const workflowSvc = { forkForJob: () => ({ definition: { nodes } }) } as any;
  return { router: new TriggerRouter(engine, workflowSvc), enqueue };
}

describe('fireWidgetMessage', () => {
  it('enqueues the widget-message trigger with the message in triggerInput', async () => {
    const { router, enqueue } = makeRouter([
      { id: 'wm', type: 'trigger', data: { kind: 'widget-message' } },
      { id: 'term', type: 'terminal', data: {} },
    ]);
    const runId = await router.fireWidgetMessage({ actingUserId: null, jobId: 'job1', agentId: 'ae1', message: 'fix the header', origin: 'widget', actor: { externalUserId: 'app:1', name: 'Sam' }, conversationId: 'conv1' });
    expect(runId).toBe('run_1');
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
      jobId: 'job1', agentId: 'ae1', triggerNodeId: 'wm',
      triggerInput: { message: 'fix the header', origin: 'widget', actor: { externalUserId: 'app:1', name: 'Sam' }, conversationId: 'conv1', kind: 'widget-message' },
    }));
  });

  it('returns null when the graph has no widget-message trigger', async () => {
    const { router, enqueue } = makeRouter([{ id: 'js', type: 'trigger', data: { kind: 'job-started' } }]);
    expect(await router.fireWidgetMessage({ actingUserId: null, jobId: 'j', agentId: null, message: 'x', origin: 'widget', actor: { externalUserId: 'a' }, conversationId: 'c' })).toBeNull();
    expect(enqueue).not.toHaveBeenCalled();
  });
});
