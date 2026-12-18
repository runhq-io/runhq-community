import { describe, it, expect, beforeEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { ids } from '@runhq/server-shared';
import { WorkflowRunService } from './runService.js';
import { agentEntities, jobs } from '../db/schema.js';
import type { WorkflowDefinition } from '@runhq/server-protocol';

const def: WorkflowDefinition = { nodes: [], edges: [] };
let svc: WorkflowRunService;

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
  svc = new WorkflowRunService(getDb());
});

/** Insert a job row so listForChannel JOINs find it. */
function seedJob(jobId: string, channelId: string | null): void {
  const db = getDb();
  const now = Date.now();
  const agentId = ids.agentEntity();
  db.insert(agentEntities).values({
    id: agentId, serverId: 'srv_t', name: 'A', createdAt: now, updatedAt: now,
  }).run();
  db.insert(jobs).values({
    id: jobId, serverId: 'srv_t', projectId: 'p', agentId,
    channelId, createdAt: now, updatedAt: now,
  }).run();
}

describe('WorkflowRunService', () => {
  it('creates a queued run, transitions to running on markRunning', () => {
    const run = svc.createRun({
      jobId: 'j_1', agentId: 'ag_1',
      definitionSnapshot: def,
      triggerNodeId: 'trig', triggerInput: { msg: 'hi' },
    });
    expect(run.status).toBe('queued');
    svc.markRunning(run.id);
    expect(svc.get(run.id)!.status).toBe('running');
  });

  it('finishRun records status, endedAt, error', () => {
    const run = svc.createRun({
      jobId: 'j', agentId: 'a',
      definitionSnapshot: def, triggerNodeId: 't', triggerInput: null,
    });
    svc.finishRun(run.id, 'failed', { nodeId: 'n', message: 'boom' });
    const fetched = svc.get(run.id)!;
    expect(fetched.status).toBe('failed');
    expect(fetched.endedAt).toBeGreaterThan(0);
    expect(fetched.error).toEqual({ nodeId: 'n', message: 'boom' });
  });

  it('records step lifecycle with durationMs', async () => {
    const run = svc.createRun({
      jobId: 'j', agentId: 'a',
      definitionSnapshot: def, triggerNodeId: 't', triggerInput: null,
    });
    const step = svc.startStep(run.id, { nodeId: 'n', nodeType: 'terminal', input: { x: 1 } });
    await new Promise(r => setTimeout(r, 5));
    svc.finishStep(step.id, { output: { ok: true } });
    const persisted = svc.getStep(step.id)!;
    expect(persisted.status).toBe('completed');
    expect(persisted.durationMs).toBeGreaterThanOrEqual(5);
    expect(persisted.output).toEqual({ ok: true });
  });

  it('truncates persisted output to ~64KB', () => {
    const run = svc.createRun({
      jobId: 'j', agentId: 'a',
      definitionSnapshot: def, triggerNodeId: 't', triggerInput: null,
    });
    const step = svc.startStep(run.id, { nodeId: 'n', nodeType: 'terminal' });
    const big = 'x'.repeat(70_000);
    svc.finishStep(step.id, { output: big });
    const persisted = svc.getStep(step.id)!;
    expect(typeof persisted.output).toBe('string');
    expect((persisted.output as string).length).toBeLessThanOrEqual(64 * 1024 + 50);
  });

  it('finishStep with error sets failed status', () => {
    const run = svc.createRun({
      jobId: 'j', agentId: 'a', definitionSnapshot: def, triggerNodeId: 't', triggerInput: null,
    });
    const step = svc.startStep(run.id, { nodeId: 'n', nodeType: 'terminal' });
    svc.finishStep(step.id, { error: 'oops' });
    expect(svc.getStep(step.id)!.status).toBe('failed');
    expect(svc.getStep(step.id)!.error).toBe('oops');
  });

  it('countActive includes queued + running', () => {
    expect(svc.countActive()).toBe(0);
    const r1 = svc.createRun({ jobId: 'j', agentId: 'a', definitionSnapshot: def, triggerNodeId: 't', triggerInput: null });
    expect(svc.countActive()).toBe(1);
    svc.markRunning(r1.id);
    expect(svc.countActive()).toBe(1);
    svc.finishRun(r1.id, 'completed');
    expect(svc.countActive()).toBe(0);
  });

  it('listForJob orders by startedAt DESC', async () => {
    const r1 = svc.createRun({ jobId: 'j', agentId: 'a', definitionSnapshot: def, triggerNodeId: 't', triggerInput: null });
    await new Promise(r => setTimeout(r, 5));
    const r2 = svc.createRun({ jobId: 'j', agentId: 'a', definitionSnapshot: def, triggerNodeId: 't', triggerInput: null });
    const list = svc.listForJob('j', { limit: 10 });
    expect(list.map(r => r.id)).toEqual([r2.id, r1.id]);
  });

  it('listSteps orders by startedAt ASC', async () => {
    const run = svc.createRun({ jobId: 'j', agentId: 'a', definitionSnapshot: def, triggerNodeId: 't', triggerInput: null });
    const s1 = svc.startStep(run.id, { nodeId: 'n1', nodeType: 'terminal' });
    await new Promise(r => setTimeout(r, 5));
    const s2 = svc.startStep(run.id, { nodeId: 'n2', nodeType: 'terminal' });
    const list = svc.listSteps(run.id);
    expect(list.map(s => s.id)).toEqual([s1.id, s2.id]);
  });

  it('listForChannel returns runs across all jobs in a channel, DESC by startedAt', async () => {
    seedJob('j_a', 'ch_x');
    seedJob('j_b', 'ch_x');
    seedJob('j_other', 'ch_y');
    const r1 = svc.createRun({ jobId: 'j_a', agentId: 'a', definitionSnapshot: def, triggerNodeId: 't', triggerInput: null });
    await new Promise(r => setTimeout(r, 5));
    const r2 = svc.createRun({ jobId: 'j_b', agentId: 'a', definitionSnapshot: def, triggerNodeId: 't', triggerInput: null });
    await new Promise(r => setTimeout(r, 5));
    svc.createRun({ jobId: 'j_other', agentId: 'a', definitionSnapshot: def, triggerNodeId: 't', triggerInput: null });
    const list = svc.listForChannel('ch_x', { limit: 10, offset: 0 });
    expect(list.map(r => r.id)).toEqual([r2.id, r1.id]);
  });

  it('listForChannel respects limit and offset', async () => {
    seedJob('j_p', 'ch_z');
    const created: string[] = [];
    for (let i = 0; i < 4; i++) {
      created.push(svc.createRun({ jobId: 'j_p', agentId: 'a', definitionSnapshot: def, triggerNodeId: 't', triggerInput: null }).id);
      await new Promise(r => setTimeout(r, 2));
    }
    const expected = [...created].reverse(); // DESC
    const page1 = svc.listForChannel('ch_z', { limit: 2, offset: 0 });
    const page2 = svc.listForChannel('ch_z', { limit: 2, offset: 2 });
    expect(page1.map(r => r.id)).toEqual(expected.slice(0, 2));
    expect(page2.map(r => r.id)).toEqual(expected.slice(2, 4));
  });

  it('listForChannel returns empty when channel has no jobs', () => {
    expect(svc.listForChannel('ch_unknown', { limit: 10, offset: 0 })).toEqual([]);
  });

  it('getStepByNode returns the step matching a runId+nodeId pair', () => {
    const run = svc.createRun({ jobId: 'j', agentId: 'a', definitionSnapshot: def, triggerNodeId: 't', triggerInput: null });
    const s1 = svc.startStep(run.id, { nodeId: 'n1', nodeType: 'terminal' });
    svc.startStep(run.id, { nodeId: 'n2', nodeType: 'terminal' });
    const got = svc.getStepByNode(run.id, 'n1');
    expect(got?.id).toBe(s1.id);
    expect(got?.nodeId).toBe('n1');
  });

  it('getStepByNode returns null for unknown nodeId', () => {
    const run = svc.createRun({ jobId: 'j', agentId: 'a', definitionSnapshot: def, triggerNodeId: 't', triggerInput: null });
    expect(svc.getStepByNode(run.id, 'no_such_node')).toBeNull();
  });

  describe('hasActiveForJob', () => {
    it('returns false when no runs exist for the job', () => {
      expect(svc.hasActiveForJob('job_x')).toBe(false);
    });

    it('returns true when a queued run exists', () => {
      svc.createRun({ jobId: 'job_x', agentId: null, definitionSnapshot: def, triggerNodeId: 't', triggerInput: {} });
      expect(svc.hasActiveForJob('job_x')).toBe(true);
    });

    it('returns true when a running run exists', () => {
      const run = svc.createRun({ jobId: 'job_x', agentId: null, definitionSnapshot: def, triggerNodeId: 't', triggerInput: {} });
      svc.markRunning(run.id);
      expect(svc.hasActiveForJob('job_x')).toBe(true);
    });

    it('returns false for a different jobId', () => {
      svc.createRun({ jobId: 'job_x', agentId: null, definitionSnapshot: def, triggerNodeId: 't', triggerInput: {} });
      expect(svc.hasActiveForJob('job_y')).toBe(false);
    });

    it('returns false when only completed runs exist', () => {
      const run = svc.createRun({ jobId: 'job_x', agentId: null, definitionSnapshot: def, triggerNodeId: 't', triggerInput: {} });
      svc.finishRun(run.id, 'completed');
      expect(svc.hasActiveForJob('job_x')).toBe(false);
    });
  });
});
