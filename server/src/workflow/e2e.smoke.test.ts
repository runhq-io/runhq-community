/**
 * E2E smoke test — LLM-free deterministic-fork path
 *
 * Headline value-prop: a workflow with Trigger → Terminal (deterministic) →
 * conditional fork → End nodes routes correctly without any Claude API calls.
 *
 * The test spy is placed on the module's Claude caller so any accidental
 * invocation from any layer (executor, engine, condition evaluator) will be
 * caught by the spy assertion.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { agentEntities, jobs } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { WorkflowEngine } from './engine.js';
import { WorkflowEventBus } from './eventBus.js';
import { WorkflowService } from './service.js';
import { WorkflowRunService } from './runService.js';
import { NodeExecutorRegistry, type NodeExecutor, type ExecutionContext } from './executors/base.js';
import { EndNodeExecutor } from './executors/end.js';
import type { WorkflowDefinition, WorkflowNode } from '@runhq/server-protocol';

/** Minimal helper: returns a NodeExecutor that runs `fn` and has a known `type`. */
function recordingExecutor<T extends WorkflowNode>(
  type: T['type'],
  fn: (node: T, exec: ExecutionContext) => Promise<unknown>,
): NodeExecutor<T> {
  return { type, execute: fn };
}

/** Build a fresh in-memory DB + engine for each test case. */
async function buildHarness() {
  const db = getDb();
  const agentId = ids.agentEntity();
  const jobId = ids.job();

  db.insert(agentEntities).values({
    id: agentId, serverId: 'srv_smoke', name: 'smoke-agent', sortOrder: 0,
    createdAt: Date.now(), updatedAt: Date.now(),
  } as any).run();
  db.insert(jobs).values({
    id: jobId, agentId, serverId: 'srv_smoke', projectId: 'proj_smoke',
    createdAt: Date.now(), updatedAt: Date.now(),
  } as any).run();

  const workflowSvc = new WorkflowService(db);
  const runSvc = new WorkflowRunService(db);
  const registry = new NodeExecutorRegistry();

  // trigger: pass $trigger straight through into ctx
  registry.register(recordingExecutor('trigger', async (_n, exec) => exec.ctx.$trigger ?? {}));
  // terminal: no-op — routing is the thing under test, not shell execution
  registry.register(recordingExecutor('terminal', async () => ({})));
  // end: real executor (just returns {label})
  registry.register(new EndNodeExecutor());

  const eventBus = new WorkflowEventBus();
  const engine = new WorkflowEngine(workflowSvc, runSvc, registry, eventBus, () => {});

  return { workflowSvc, runSvc, engine, agentId, jobId };
}

/**
 * The graph under test:
 *
 *   trigger (t) ──e0──▶ terminal (term) ──e1 (priority=="high")──▶ end (eHigh)
 *                                        ╰──e2 (isDefault)        ──▶ end (eLow)
 *
 * trigger_priority is the flattened form of ctx.$trigger.priority (set via
 * triggerInput), which the condition evaluator receives via flattenCtxForConditions.
 */
const forkDef: WorkflowDefinition = {
  nodes: [
    { id: 't',      type: 'trigger',  position: { x: 0,    y: 0   }, data: { kind: 'job-started' } },
    { id: 'term',   type: 'terminal', position: { x: 0,    y: 100 }, data: { command: 'echo hello' } },
    { id: 'eHigh',  type: 'end',      position: { x: -100, y: 200 }, data: { label: 'high-priority' } },
    { id: 'eLow',   type: 'end',      position: { x: 100,  y: 200 }, data: { label: 'low-priority' } },
  ],
  edges: [
    { id: 'e0', source: 't',    target: 'term' },
    { id: 'e1', source: 'term', target: 'eHigh', data: { description: 'high priority', condition: 'trigger_priority == "high"' } },
    { id: 'e2', source: 'term', target: 'eLow',  data: { description: 'default path',  isDefault: true } },
  ],
};

describe('Workflow E2E smoke — LLM-free deterministic fork', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });

  it('runs Trigger → Terminal → conditional fork → End (high) with zero Claude calls', async () => {
    // Spy on ANY module that might call Claude — place it on the global fetch
    // used by the Anthropic SDK so even indirect calls are caught.
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const { workflowSvc, runSvc, engine, agentId, jobId } = await buildHarness();
    workflowSvc.saveForAgent(agentId, forkDef);

    // triggerInput carries priority: 'high' → flattened to trigger_priority == "high"
    const runId = await engine.enqueue({ actingUserId: null,
      jobId, agentId, triggerNodeId: 't',
      triggerInput: { priority: 'high' },
    });
    await engine.waitForCompletion(runId);

    const run = runSvc.get(runId)!;
    expect(run.status).toBe('completed');

    // eHigh must have been visited; eLow must not
    const ctx = (run as any).ctx as Record<string, unknown>;
    expect(ctx['eHigh']).toBeDefined();
    expect(ctx['eLow']).toBeUndefined();

    // Zero Claude / HTTP calls from any layer
    const httpCalls = fetchSpy.mock.calls.filter(([url]) =>
      typeof url === 'string' && url.includes('anthropic'),
    );
    expect(httpCalls).toHaveLength(0);

    fetchSpy.mockRestore();
  });

  it('falls back to isDefault end node when no condition matches, with zero Claude calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const { workflowSvc, runSvc, engine, agentId, jobId } = await buildHarness();
    workflowSvc.saveForAgent(agentId, forkDef);

    // priority: 'unknown' → trigger_priority == "high" is false → fall back to isDefault (eLow)
    const runId = await engine.enqueue({ actingUserId: null,
      jobId, agentId, triggerNodeId: 't',
      triggerInput: { priority: 'unknown' },
    });
    await engine.waitForCompletion(runId);

    const run = runSvc.get(runId)!;
    expect(run.status).toBe('completed');

    // eLow must have been visited; eHigh must not
    const ctx = (run as any).ctx as Record<string, unknown>;
    expect(ctx['eLow']).toBeDefined();
    expect(ctx['eHigh']).toBeUndefined();

    // Zero Claude / HTTP calls from any layer
    const httpCalls = fetchSpy.mock.calls.filter(([url]) =>
      typeof url === 'string' && url.includes('anthropic'),
    );
    expect(httpCalls).toHaveLength(0);

    fetchSpy.mockRestore();
  });
});
