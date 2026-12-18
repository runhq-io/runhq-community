import { describe, it, expect, beforeEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { agentEntities, jobs } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { WorkflowService } from './service.js';
import { buildDefaultWorkflow, runBackfill, backfillJobWorkflows } from './backfill.js';

describe('buildDefaultWorkflow', () => {
  it('defaults to the planner-free general seed (lone job-started trigger)', () => {
    const def = buildDefaultWorkflow();
    // The general seed is now a single job-started trigger with no chat
    // node and no edges — the in-graph planner chat node was retired.
    expect(def.nodes).toHaveLength(1);
    expect(def.edges).toHaveLength(0);

    const trigger = def.nodes.find(n => n.type === 'trigger')!;
    expect(trigger).toBeDefined();
    expect(trigger.data).toEqual({ kind: 'job-started' });

    expect(def.nodes.find(n => n.type === 'chat')).toBeUndefined();
  });

  it('returns the claude-code template: job trigger → terminal plus chat trigger → live coder', () => {
    const def = buildDefaultWorkflow('claude-code');
    expect(def.nodes).toHaveLength(4);
    expect(def.edges).toHaveLength(2);

    const terminal = def.nodes.find(n => n.type === 'terminal')!;
    expect(terminal).toBeDefined();
    expect((terminal.data as any).command).toContain('claude');
    expect((terminal.data as any).command).toContain('--dangerously-skip-permissions');
    expect((terminal.data as any).terminalId).toBe('terminal_1');

    const liveCoder = def.nodes.find(n => n.type === 'live-coder')!;
    expect(liveCoder).toBeDefined();
    expect((liveCoder.data as any).kind).toBe('claude');
  });

  it('returns the codex template: job trigger → terminal plus chat trigger → live coder', () => {
    const def = buildDefaultWorkflow('codex');
    expect(def.nodes).toHaveLength(4);
    expect(def.edges).toHaveLength(2);

    const terminal = def.nodes.find(n => n.type === 'terminal')!;
    expect(terminal).toBeDefined();
    expect((terminal.data as any).command).toContain('codex');
    expect((terminal.data as any).command).toContain('danger-full-access');
    expect((terminal.data as any).terminalId).toBe('terminal_1');

    const liveCoder = def.nodes.find(n => n.type === 'live-coder')!;
    expect(liveCoder).toBeDefined();
    expect((liveCoder.data as any).kind).toBe('codex');
  });

  it('produces stable, parseable JSON for all templates', () => {
    for (const id of ['general', 'claude-code', 'codex'] as const) {
      const def = buildDefaultWorkflow(id);
      expect(() => JSON.parse(JSON.stringify(def))).not.toThrow();
    }
  });
});

describe('runBackfill', () => {
  let workflowSvc: WorkflowService;

  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
    workflowSvc = new WorkflowService(getDb());
  });

  it('returns 0 when no agents exist', () => {
    expect(runBackfill(getDb(), workflowSvc)).toEqual({ agentsBackfilled: 0 });
  });

  it('backfills agents missing workflows', () => {
    const db = getDb();
    const a1 = ids.agentEntity();
    const a2 = ids.agentEntity();
    const a3 = ids.agentEntity();
    for (const id of [a1, a2, a3]) {
      db.insert(agentEntities).values({
        id, serverId: 'srv_test', name: id, sortOrder: 0,
        createdAt: Date.now(), updatedAt: Date.now(),
      } as any).run();
    }
    // Pre-create workflow for a2 only — should NOT be re-created.
    workflowSvc.saveForAgent(a2, buildDefaultWorkflow());
    const original = workflowSvc.getForAgent(a2)!;

    const result = runBackfill(getDb(), workflowSvc);
    expect(result).toEqual({ agentsBackfilled: 2 });
    expect(workflowSvc.getForAgent(a1)).not.toBeNull();
    expect(workflowSvc.getForAgent(a3)).not.toBeNull();
    // a2's existing workflow was preserved (same id, same version).
    expect(workflowSvc.getForAgent(a2)!.id).toBe(original.id);
    expect(workflowSvc.getForAgent(a2)!.version).toBe(original.version);
  });

  it('is idempotent — running twice does nothing on second call', () => {
    const db = getDb();
    const id = ids.agentEntity();
    db.insert(agentEntities).values({
      id, serverId: 'srv_test', name: 'a', sortOrder: 0,
      createdAt: Date.now(), updatedAt: Date.now(),
    } as any).run();

    expect(runBackfill(getDb(), workflowSvc).agentsBackfilled).toBe(1);
    expect(runBackfill(getDb(), workflowSvc).agentsBackfilled).toBe(0);
  });
});

describe('backfillJobWorkflows', () => {
  let workflowSvc: WorkflowService;

  const insertJob = (id: string, agentId: string | null) => {
    getDb().insert(jobs).values({
      id, serverId: 'srv_test', projectId: 'proj_test',
      agentId, name: id, sortOrder: 0,
      createdAt: Date.now(), updatedAt: Date.now(),
    } as any).run();
  };

  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
    workflowSvc = new WorkflowService(getDb());
  });

  it('seeds an AGENT-LESS job (agentId null) with the default workflow', () => {
    // An agent-less QuickTask job with no job_workflows row. Before the fix,
    // backfill skipped these (`if (!j.agentId) continue`), so the job stayed
    // unseeded → never pipeline-backed → chat fell through to the legacy
    // run-incapable runner where ask_user silently drops. This is the shape
    // of a job created without an agent.
    const jobId = ids.job();
    insertJob(jobId, null);
    expect(workflowSvc.getJobWorkflow(jobId)).toBeNull();

    const result = backfillJobWorkflows(getDb(), workflowSvc);

    const jw = workflowSvc.getJobWorkflow(jobId);
    expect(jw).not.toBeNull();
    // Agent-less forks carry the synthetic version 0 (no upstream master).
    expect(jw!.forkedFromVersion).toBe(0);
    expect(result.jobsForkedCount).toBeGreaterThanOrEqual(1);
  });

  it('is idempotent for agent-less jobs — second run forks nothing new', () => {
    const jobId = ids.job();
    insertJob(jobId, null);
    expect(backfillJobWorkflows(getDb(), workflowSvc).jobsForkedCount).toBe(1);
    expect(backfillJobWorkflows(getDb(), workflowSvc).jobsForkedCount).toBe(0);
  });
});
