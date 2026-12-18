import { describe, it, expect, beforeEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { agentEntities, jobs } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { WorkflowEngine } from './engine.js';
import { WorkflowEventBus } from './eventBus.js';
import { WorkflowService } from './service.js';
import { WorkflowRunService } from './runService.js';
import { NodeExecutorRegistry, type NodeExecutor, type ExecutionContext } from './executors/base.js';
import type { WorkflowDefinition, WorkflowEvent, WorkflowNode } from '@runhq/server-protocol';
import type { RepairRunner } from './repair/repairRunner.js';

let svc: WorkflowService;
let runSvc: WorkflowRunService;
let events: WorkflowEvent[];
let agentId: string;
let jobId: string;

function recordingExecutor<T extends WorkflowNode>(
  type: T['type'],
  fn: (node: T, exec: ExecutionContext) => Promise<unknown>,
): NodeExecutor<T> {
  return { type, execute: fn };
}

// A registry whose 'terminal' node fails the first `failures` times it runs,
// then succeeds — models a transient/structural fault that repair can clear.
function flakyRegistry(failures: number): NodeExecutorRegistry {
  const reg = new NodeExecutorRegistry();
  let left = failures;
  reg.register(recordingExecutor('trigger', async (_n, exec) => exec.ctx.$trigger ?? {}));
  reg.register(recordingExecutor('terminal', async () => {
    if (left > 0) { left -= 1; throw new Error('boom@terminal'); }
    return { message: 'ok', exitCode: 0 };
  }));
  return reg;
}

const linearDef: WorkflowDefinition = {
  nodes: [
    { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
    { id: 'n1', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo ok' } },
  ],
  edges: [{ id: 'e1', source: 't', target: 'n1' }],
};

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
  const db = getDb();
  agentId = ids.agentEntity();
  jobId = ids.job();
  db.insert(agentEntities).values({
    id: agentId, serverId: 'srv_test', name: 'test', sortOrder: 0,
    createdAt: Date.now(), updatedAt: Date.now(),
  } as any).run();
  db.insert(jobs).values({
    id: jobId, agentId, serverId: 'srv_test', projectId: 'proj_test',
    createdAt: Date.now(), updatedAt: Date.now(),
  } as any).run();
  svc = new WorkflowService(db);
  runSvc = new WorkflowRunService(db);
  events = [];
});

function makeEngine(reg: NodeExecutorRegistry, runner?: RepairRunner): WorkflowEngine {
  const bus = new WorkflowEventBus();
  bus.subscribe(e => { events.push(e); });
  return new WorkflowEngine(svc, runSvc, reg, bus, () => {}, undefined, undefined, undefined, undefined, runner);
}

describe('engine self-repair', () => {
  it('retries the failed node when the repair agent returns retry, and completes', async () => {
    svc.saveForAgent(agentId, linearDef);
    const runner: RepairRunner = { attempt: async () => ({ action: 'retry', reason: 'fixed' }) };
    const engine = makeEngine(flakyRegistry(1), runner);
    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);
    expect(runSvc.get(runId)!.status).toBe('completed');
  });

  it('fails with the diagnosis when the repair agent aborts', async () => {
    svc.saveForAgent(agentId, linearDef);
    const runner: RepairRunner = { attempt: async () => ({ action: 'abort', reason: 'cannot fix selector' }) };
    const engine = makeEngine(flakyRegistry(99), runner);
    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);
    const run = runSvc.get(runId)!;
    expect(run.status).toBe('failed');
    expect(run.error?.message).toMatch(/cannot fix selector/);
  });

  it('stops after MAX_REPAIR_ATTEMPTS_PER_NODE even if the agent keeps saying retry', async () => {
    svc.saveForAgent(agentId, linearDef);
    let attempts = 0;
    const runner: RepairRunner = { attempt: async () => { attempts++; return { action: 'retry', reason: 'try again' }; } };
    const engine = makeEngine(flakyRegistry(99), runner);
    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);
    expect(runSvc.get(runId)!.status).toBe('failed');
    expect(attempts).toBe(2); // MAX_REPAIR_ATTEMPTS_PER_NODE
  });

  it('with no runner, fails immediately (back-compat)', async () => {
    svc.saveForAgent(agentId, linearDef);
    const engine = makeEngine(flakyRegistry(1)); // no runner
    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);
    expect(runSvc.get(runId)!.status).toBe('failed');
  });
});
