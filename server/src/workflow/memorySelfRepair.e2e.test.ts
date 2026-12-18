/**
 * memorySelfRepair.e2e.test.ts
 *
 * End-to-end, mirroring the codebase's existing *.e2e.test.ts strategy: a REAL
 * WorkflowEngine + REAL NodeExecutorRegistry + REAL AgentMemoryStore + REAL
 * memory tools / templating / repair branch. Only the model's token generation
 * is scripted (the `runAgent` dependency is stubbed to drive the tool handlers
 * deterministically), exactly as chat.secrets.e2e.test.ts does.
 *
 * Scenario 1 — cross-run memory dedup: the "don't be redundant" use case.
 *   A chat node, run TWICE for the SAME agent (the cron analog — each fire is a
 *   separate run). The scripted agent reads memory_list('posted'), picks a
 *   topic it has NOT used, and records it via memory_set. Run 2 must pick a
 *   different topic than run 1 — proving cross-run persistence + dedup through
 *   the real engine→executor→store path.
 *
 * Scenario 2 — self-repair: a node fails; the engine runs a REAL RepairRunner
 *   whose scripted agent patches the job graph (as modify_workflow would), records
 *   the fix to memory namespace "repairs", and returns repair_decision('retry').
 *   The engine re-executes the now-fixed node and the run completes.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { agentEntities, jobs } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { WorkflowEngine } from './engine.js';
import { WorkflowEventBus } from './eventBus.js';
import { WorkflowService } from './service.js';
import { WorkflowRunService } from './runService.js';
import { AgentMemoryStore } from './agentMemoryStore.js';
import { buildRepairRunner } from './repair/repairRunner.js';
import { ChatNodeExecutor } from './executors/chat.js';
import { NodeExecutorRegistry, type NodeExecutor, type ExecutionContext } from './executors/base.js';
import type { AdditionalTool, AgentRunStartOptions, AgentRunHandle } from '../agent/types.js';
import type { WorkflowDefinition, WorkflowEvent, WorkflowNode } from '@runhq/server-protocol';

const serverId = 'srv_mem_e2e';

function recordingExecutor<T extends WorkflowNode>(
  type: T['type'],
  fn: (node: T, exec: ExecutionContext) => Promise<unknown>,
): NodeExecutor<T> {
  return { type, execute: fn };
}

let svc: WorkflowService;
let runSvc: WorkflowRunService;
let memory: AgentMemoryStore;
let events: WorkflowEvent[];
let agentId: string;

function findTool(opts: AgentRunStartOptions, name: string): AdditionalTool {
  const t = opts.additionalTools?.find(x => x.definition.name === name);
  if (!t) throw new Error(`scripted agent: tool ${name} not present (have: ${opts.additionalTools?.map(a => a.definition.name).join(',')})`);
  return t;
}

/** Build an AgentRunHandle whose result resolves after `drive` runs. */
function handleFrom(drive: () => Promise<{ finalText?: string; takenEdgeId?: string }>): AgentRunHandle {
  const handle = {
    on: () => handle,
    result: (async () => {
      const r = await drive();
      return { finalText: r.finalText ?? '', tokensConsumed: 0, ...(r.takenEdgeId ? { takenEdgeId: r.takenEdgeId } : {}) };
    })(),
  };
  return handle as unknown as AgentRunHandle;
}

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
  const db = getDb();
  agentId = ids.agentEntity();
  db.insert(agentEntities).values({
    id: agentId, serverId, name: 'poster', sortOrder: 0,
    createdAt: Date.now(), updatedAt: Date.now(),
  } as any).run();
  svc = new WorkflowService(db);
  runSvc = new WorkflowRunService(db);
  memory = new AgentMemoryStore(db);
  events = [];
});

function newJob(): string {
  const db = getDb();
  const jobId = ids.job();
  db.insert(jobs).values({
    id: jobId, agentId, serverId, projectId: 'proj_e2e',
    createdAt: Date.now(), updatedAt: Date.now(),
  } as any).run();
  return jobId;
}

const posterDef: WorkflowDefinition = {
  nodes: [
    { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
    { id: 'write', type: 'chat', position: { x: 0, y: 0 }, data: { instructions: 'pick a fresh topic and post it' } },
  ],
  edges: [{ id: 'e', source: 't', target: 'write' }],
};

describe('E2E: cross-run memory dedup', () => {
  it('a chat node run twice for the same agent picks a different topic each run', async () => {
    svc.saveForAgent(agentId, posterDef);

    const CANDIDATES = ['alpha', 'beta', 'gamma'];
    // Scripted agent: read what was posted, pick the first unused candidate,
    // record it, hand it downstream. This is precisely the design-loop's
    // prescribed anti-repetition pattern, executed against the real tools.
    const runAgent = (opts: AgentRunStartOptions & { userMessage: string }) =>
      Promise.resolve(handleFrom(async () => {
        const listed = JSON.parse((await findTool(opts, 'memory_list').handle({ namespace: 'posted' })).output!);
        const seen = (listed.entries as Array<{ value: { topic: string } }>).map(e => e.value.topic);
        const pick = CANDIDATES.find(c => !seen.includes(c))!;
        await findTool(opts, 'memory_set').handle({ namespace: 'posted', key: pick, value: { topic: pick } });
        await findTool(opts, 'provide_output').handle({ data: { topic: pick } });
        return { finalText: pick };
      }));

    const registry = new NodeExecutorRegistry();
    registry.register(recordingExecutor('trigger', async (_n, exec) => exec.ctx.$trigger ?? {}));
    registry.register(new ChatNodeExecutor({
      runAgent: runAgent as never,
      resolveAgent: () => ({ id: agentId, serverId, config: {} } as never),
    }));

    const bus = new WorkflowEventBus();
    bus.subscribe(e => { events.push(e); });
    const engine = new WorkflowEngine(svc, runSvc, registry, bus, () => {}, undefined, undefined, undefined, memory);

    // Run 1 — fresh agent, nothing posted yet.
    const job1 = newJob();
    const run1 = await engine.enqueue({ actingUserId: null, jobId: job1, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(run1);

    // Run 2 — SEPARATE job + run for the SAME agent (the daily-cron analog).
    const job2 = newJob();
    const run2 = await engine.enqueue({ actingUserId: null, jobId: job2, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(run2);

    expect(runSvc.get(run1)!.status).toBe('completed');
    expect(runSvc.get(run2)!.status).toBe('completed');

    // Cross-run dedup: two distinct topics persisted under the agent's memory.
    const posted = memory.list(agentId, 'posted', { limit: 10 }).map(e => (e.value as { topic: string }).topic).sort();
    expect(posted).toEqual(['alpha', 'beta']);
  });
});

describe('E2E: self-repair patches the graph and retries', () => {
  it('a failing node is fixed via the repair turn, recorded to memory, and the run completes', async () => {
    // The 'work' node fails while its command is BROKEN, succeeds once fixed.
    const brokenDef: WorkflowDefinition = {
      nodes: [
        { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'work', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'BROKEN' } },
      ],
      edges: [{ id: 'e', source: 't', target: 'work' }],
    };
    svc.saveForAgent(agentId, brokenDef);
    const jobId = newJob();

    const registry = new NodeExecutorRegistry();
    registry.register(recordingExecutor('trigger', async (_n, exec) => exec.ctx.$trigger ?? {}));
    registry.register(recordingExecutor('terminal', async (node) => {
      const cmd = (node as { data?: { command?: string } }).data?.command;
      if (cmd === 'BROKEN') throw new Error('command failed: BROKEN');
      return { message: 'ok', exitCode: 0 };
    }));

    // Scripted REPAIR agent: fix the graph the way modify_workflow would
    // (swap BROKEN→FIXED on the job fork), record the fix to memory "repairs",
    // then decide retry.
    const repairRunAgent = (opts: AgentRunStartOptions & { userMessage: string }) =>
      Promise.resolve(handleFrom(async () => {
        const def = svc.getJobWorkflow(jobId)!.definition;
        const patched: WorkflowDefinition = {
          ...def,
          nodes: def.nodes.map(n => (n.id === 'work' ? { ...n, data: { ...(n as any).data, command: 'FIXED' } } : n)),
        };
        svc.saveJobWorkflow(jobId, patched);
        await findTool(opts, 'memory_set').handle({
          namespace: 'repairs', key: 'work:BROKEN', value: { fix: 'command was BROKEN → set to FIXED' },
        });
        await findTool(opts, 'repair_decision').handle({ action: 'retry', reason: 'fixed the command' });
        return { finalText: 'repaired' };
      }));

    const repairRunner = buildRepairRunner({
      runAgent: repairRunAgent as never,
      resolveAgent: () => ({ id: agentId, serverId, config: {} } as never),
      workflowService: svc,
    });

    const bus = new WorkflowEventBus();
    bus.subscribe(e => { events.push(e); });
    const engine = new WorkflowEngine(svc, runSvc, registry, bus, () => {}, undefined, undefined, undefined, memory, repairRunner);

    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);

    expect(runSvc.get(runId)!.status).toBe('completed');
    // The fix was recorded to cross-run memory so a future run is fixed from memory.
    expect(memory.get(agentId, 'repairs', 'work:BROKEN')).toEqual({ fix: 'command was BROKEN → set to FIXED' });
    // A self-repair narration was emitted to the run drawer.
    expect(events.some(e => e.type === 'workflow.step.output' && String((e as any).chunk).includes('[self-repair]'))).toBe(true);
  });
});
