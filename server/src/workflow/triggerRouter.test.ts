import { describe, it, expect, vi } from 'vitest';
import { TriggerRouter } from './triggerRouter.js';
import type { WorkflowDefinition } from '@runhq/server-protocol';

describe('TriggerRouter', () => {
  function setup(def: WorkflowDefinition, jwId: string = 'jwf_1') {
    const enqueue = vi.fn(async () => 'wrun_1');
    const engine = { enqueue } as any;
    const forkForJob = vi.fn(() => ({
      id: jwId, jobId: 'j_1', agentId: 'ag_1',
      definition: def, forkedFromVersion: 1,
      forkedAt: 1, updatedAt: 1,
    }));
    const workflowSvc = { forkForJob } as any;
    const router = new TriggerRouter(engine, workflowSvc);
    return { router, enqueue, forkForJob };
  }

  const defWithJobStarted: WorkflowDefinition = {
    nodes: [
      { id: 'tjs', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
      { id: 'a', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo ok' } },
    ],
    edges: [{ id: 'e', source: 'tjs', target: 'a' }],
  };

  const defOnlyCron: WorkflowDefinition = {
    nodes: [
      { id: 'tc', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'cron', schedule: '0 9 * * *' } },
      { id: 'a', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo ok' } },
    ],
    edges: [{ id: 'e', source: 'tc', target: 'a' }],
  };

  it('fireJobStarted: enqueues run with job-started trigger node id when present', async () => {
    const { router, enqueue, forkForJob } = setup(defWithJobStarted);
    const runId = await router.fireJobStarted({ actingUserId: null, jobId: 'j_1', agentId: 'ag_1' });
    expect(runId).toBe('wrun_1');
    expect(forkForJob).toHaveBeenCalledWith('j_1', 'ag_1');
    expect(enqueue).toHaveBeenCalledWith({
      jobId: 'j_1', agentId: 'ag_1',
      triggerNodeId: 'tjs',
      triggerInput: expect.objectContaining({ startedAt: expect.any(Number) }),
      actingUserId: null,
    });
  });

  it('fireJobStarted: returns null when no job-started trigger configured', async () => {
    const { router, enqueue } = setup(defOnlyCron);
    const runId = await router.fireJobStarted({ actingUserId: null, jobId: 'j_1', agentId: 'ag_1' });
    expect(runId).toBeNull();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('fireCron: enqueues with provided triggerNodeId and fireTime', async () => {
    const { router, enqueue } = setup(defOnlyCron);
    await router.fireCron({
      jobId: 'j_1', agentId: 'ag_1', triggerNodeId: 'tc', fireTime: '2026-05-04T09:00:00Z',
    });
    expect(enqueue).toHaveBeenCalledWith({
      jobId: 'j_1', agentId: 'ag_1',
      triggerNodeId: 'tc',
      triggerInput: { fireTime: '2026-05-04T09:00:00Z' },
      actingUserId: null,
    });
  });

  it('fireWebhook: enqueues with body+headers as triggerInput', async () => {
    const { router, enqueue } = setup({
      nodes: [
        { id: 'tw', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'webhook', secretToken: 'a'.repeat(32) } },
      ],
      edges: [],
    });
    await router.fireWebhook({
      jobId: 'j_1', agentId: 'ag_1', triggerNodeId: 'tw',
      body: { event: 'pinged' }, headers: { 'x-source': 'github' },
    });
    expect(enqueue).toHaveBeenCalledWith({
      jobId: 'j_1', agentId: 'ag_1',
      triggerNodeId: 'tw',
      triggerInput: { body: { event: 'pinged' }, headers: { 'x-source': 'github' } },
      actingUserId: null,
    });
  });
});
