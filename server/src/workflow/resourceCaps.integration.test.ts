import { describe, it, expect, beforeEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { agentEntities, jobs } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { WorkflowService } from './service.js';
import { WorkflowRunService } from './runService.js';
import { WorkflowEngine } from './engine.js';
import { WorkflowEventBus } from './eventBus.js';
import { NodeExecutorRegistry, type NodeExecutor, type ExecutionContext } from './executors/base.js';
import { TriggerNodeExecutor } from './executors/trigger.js';
import { CAPS, RunCapacityError } from './resourceCaps.js';
import type { WorkflowDefinition, WorkflowEvent, WorkflowNode } from '@runhq/server-protocol';

function recordingExecutor<T extends WorkflowNode>(
  type: T['type'],
  fn: (node: T, exec: ExecutionContext) => Promise<unknown>,
): NodeExecutor<T> {
  return { type, execute: fn };
}

/** Build a fresh bus + capture sink for a single test. */
function makeBusCapture(events: WorkflowEvent[]): WorkflowEventBus {
  const bus = new WorkflowEventBus();
  bus.subscribe(e => { events.push(e); });
  return bus;
}

const linearDef: WorkflowDefinition = {
  nodes: [
    { id: 't', type: 'trigger',  position: { x: 0,   y: 0 }, data: { kind: 'job-started' } },
    { id: 'a', type: 'terminal', position: { x: 100, y: 0 }, data: { command: 'echo ok' } },
  ],
  edges: [{ id: 'e', source: 't', target: 'a' }],
};

let workflowSvc: WorkflowService;
let runSvc: WorkflowRunService;
let registry: NodeExecutorRegistry;
let agentId: string;
let jobId: string;
let events: WorkflowEvent[];

function setupDb() {
  closeDb();
  initDb({ path: ':memory:' });
  const db = getDb();
  agentId = ids.agentEntity();
  jobId = ids.job();
  db.insert(agentEntities).values({
    id: agentId, serverId: 'srv', name: 't', sortOrder: 0,
    createdAt: Date.now(), updatedAt: Date.now(),
  } as any).run();
  db.insert(jobs).values({
    id: jobId, agentId, serverId: 'srv', projectId: 'proj',
    createdAt: Date.now(), updatedAt: Date.now(),
  } as any).run();
}

beforeEach(() => {
  setupDb();
  workflowSvc = new WorkflowService(getDb());
  runSvc = new WorkflowRunService(getDb());
  registry = new NodeExecutorRegistry();
  registry.register(new TriggerNodeExecutor());
  events = [];
});

describe('resource caps — integration', () => {
  it('RUN_WALL_TIME_MS constant is set to 15 minutes', () => {
    // The wall-timer logic fires ac.abort() via setTimeout(CAPS.RUN_WALL_TIME_MS) in engine.ts.
    // Running a long wall-time test in CI is not viable; the abort plumbing itself is unit-
    // tested in engine.test.ts via direct signal manipulation. Here we assert the constant value
    // so that any inadvertent change to the cap is caught at review time.
    expect(CAPS.RUN_WALL_TIME_MS).toBe(15 * 60_000);
  });

  it('MAX_ACTIVE_RUNS_PER_SERVER caps concurrent runs — extra enqueues fail', async () => {
    // Seed enough runs in queued state to hit the cap.
    workflowSvc.saveForAgent(agentId, linearDef);
    workflowSvc.forkForJob(jobId, agentId);
    for (let i = 0; i < CAPS.MAX_ACTIVE_RUNS_PER_SERVER; i++) {
      runSvc.createRun({
        jobId, agentId, definitionSnapshot: linearDef,
        triggerNodeId: 't', triggerInput: { i },
      });
    }
    expect(runSvc.countActive()).toBe(CAPS.MAX_ACTIVE_RUNS_PER_SERVER);

    // Engine should refuse the next enqueue.
    const engine = new WorkflowEngine(workflowSvc, runSvc, registry, makeBusCapture(events), () => {});
    await expect(
      engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} }),
    ).rejects.toThrow(/MAX_ACTIVE_RUNS_PER_SERVER/);
    // Typed, so a caller can tell "no room right now" from a real failure.
    await expect(
      engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} }),
    ).rejects.toBeInstanceOf(RunCapacityError);
  });

  it('MAX_NODES is enforced at save time', () => {
    const tooMany: WorkflowDefinition = {
      nodes: Array.from({ length: 31 }, (_, i) => ({
        id: `n${i}`, type: 'terminal' as const, position: { x: 0, y: 0 }, data: { command: 'echo ok' },
      })),
      edges: [],
    };
    expect(() => workflowSvc.saveForAgent(agentId, tooMany)).toThrow();
  });

  it('persistence truncates step output to MAX_PERSISTED_OUTPUT_BYTES', async () => {
    workflowSvc.saveForAgent(agentId, linearDef);
    const huge = 'x'.repeat(CAPS.MAX_PERSISTED_OUTPUT_BYTES + 50_000);
    // Register a terminal executor that returns a huge output object. The engine
    // should truncate it before persisting to the run-steps table.
    registry.register(recordingExecutor('terminal', async () => ({ output: huge })));
    const engine = new WorkflowEngine(workflowSvc, runSvc, registry, makeBusCapture(events), () => {});
    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);
    const steps = runSvc.listSteps(runId);
    const terminalStep = steps.find(s => s.nodeType === 'terminal')!;
    // Output is JSON-stringified before storage; truncation kicks in at MAX_PERSISTED_OUTPUT_BYTES.
    const outputText = JSON.stringify(terminalStep.output);
    expect(outputText.length).toBeLessThanOrEqual(CAPS.MAX_PERSISTED_OUTPUT_BYTES + 100);
  });
});
