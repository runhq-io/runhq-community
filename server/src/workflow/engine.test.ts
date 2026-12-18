import { describe, it, expect, beforeEach, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { initDb, closeDb, getDb } from '../db/index.js';
import { agentEntities, jobs, jobWorkflows } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { WorkflowEngine, type JobContextResolver } from './engine.js';
import { WorkflowEventBus } from './eventBus.js';
import { WorkflowService } from './service.js';
import { WorkflowRunService } from './runService.js';
import { NodeExecutorRegistry, type NodeExecutor, type ExecutionContext } from './executors/base.js';
import { resolveString } from './templating.js';
import type { WorkflowDefinition, WorkflowEvent, WorkflowNode } from '@runhq/server-protocol';

let workflowSvc: WorkflowService;
let runSvc: WorkflowRunService;
let registry: NodeExecutorRegistry;
let events: WorkflowEvent[];
let engine: WorkflowEngine;
let eventBus: WorkflowEventBus;
let agentId: string;
let jobId: string;

function recordingExecutor<T extends WorkflowNode>(
  type: T['type'],
  fn: (node: T, exec: ExecutionContext) => Promise<unknown>,
): NodeExecutor<T> {
  return { type, execute: fn };
}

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

  workflowSvc = new WorkflowService(db);
  runSvc = new WorkflowRunService(db);
  registry = new NodeExecutorRegistry();
  events = [];

  // Default executors used in most tests
  registry.register(recordingExecutor('trigger', async (_n, exec) => exec.ctx.$trigger ?? {}));
  registry.register(recordingExecutor('terminal', async (_n, exec) => ({ message: 'terminal-output', exitCode: 0 })));

  // Subscribe to the bus directly — the bus is now the canonical observation
  // surface for engine emissions (the WS broadcaster bridge is only for prod
  // back-compat). Pass a no-op broadcaster to satisfy the constructor.
  eventBus = new WorkflowEventBus();
  eventBus.subscribe(e => { events.push(e); });
  engine = new WorkflowEngine(workflowSvc, runSvc, registry, eventBus, () => {});
});

const linearDef: WorkflowDefinition = {
  nodes: [
    { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
    { id: 'a', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo ok' } },
  ],
  edges: [{ id: 'e', source: 't', target: 'a' }],
};

describe('WorkflowEngine', () => {
  it('walks a 2-node trigger→agent flow and emits expected events', async () => {
    workflowSvc.saveForAgent(agentId, linearDef);
    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: { msg: 'hi' } });
    expect(runId).toMatch(/^wrun_/);
    await engine.waitForCompletion(runId);
    const eventTypes = events.map(e => e.type);
    expect(eventTypes).toEqual([
      'workflow.run.started',
      'workflow.node.pending',
      'workflow.step.input',
      'workflow.step.started',
      'workflow.step.finished',
      'workflow.edge.traversed',
      'workflow.node.pending',
      'workflow.step.input',
      'workflow.step.started',
      'workflow.step.finished',
      'workflow.run.finished',
    ]);
    const finished = events.find(e => e.type === 'workflow.run.finished') as any;
    expect(finished.status).toBe('completed');
  });

  it('writes a run checkpoint after each node finishes', async () => {
    workflowSvc.saveForAgent(agentId, linearDef);
    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: { msg: 'hi' } });
    await engine.waitForCompletion(runId);
    const db = getDb();
    const rows = db.all(sql`SELECT run_id, job_id, cursor_node_id, ctx_json FROM workflow_run_checkpoints WHERE run_id = ${runId}`) as Array<{ run_id: string; job_id: string; cursor_node_id: string; ctx_json: string }>;
    expect(rows.length).toBe(1);                       // upsert → exactly one row per run
    expect(rows[0].job_id).toBe(jobId);
    expect(typeof rows[0].cursor_node_id).toBe('string');
    const ctx = JSON.parse(rows[0].ctx_json);
    expect(ctx).toHaveProperty('$visits');             // engine ctx always has $visits
  });

  it('fail-fast: a thrown executor stops the run and records error', async () => {
    workflowSvc.saveForAgent(agentId, linearDef);
    registry.register(recordingExecutor('terminal', async () => { throw new Error('boom'); }));
    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);
    const finished = events.find(e => e.type === 'workflow.run.finished') as any;
    expect(finished.status).toBe('failed');
    expect(finished.error.message).toBe('boom');
    expect(runSvc.get(runId)!.status).toBe('failed');
  });

  // Regression for "Stop doesn't stop the chat": workspace/task chat turns run
  // as workflow-engine runs. Before cancelJob() the engine had NO external
  // abort path — the per-run AbortController was local to executeSteps and only
  // fired on the wall-timer. POST /agents/:id/stop only stopped the (unrelated)
  // ToolLoopRunner and cosmetically forced status to idle, so the run kept
  // stepping and each subsequent node re-emitted 'running' → the Stop button
  // reappeared and the agent visibly resumed a few seconds later.
  it('cancelJob aborts an in-flight run so it finalizes as cancelled (Stop button)', async () => {
    const cancellableDef: WorkflowDefinition = {
      nodes: [
        { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'a', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'long-running' } },
        { id: 'b', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'must-not-run' } },
      ],
      edges: [
        { id: 'e1', source: 't', target: 'a' },
        { id: 'e2', source: 'a', target: 'b' },
      ],
    };
    workflowSvc.saveForAgent(agentId, cancellableDef);

    // Node 'a' blocks until the run's signal aborts — simulates a long agentic
    // turn. Node 'b' must NEVER run once we cancel mid-'a'.
    let bRan = false;
    registry.register(recordingExecutor('terminal', async (n: WorkflowNode, exec) => {
      if (n.id === 'b') { bRan = true; return { message: 'b', exitCode: 0 }; }
      await new Promise<void>((resolve) => {
        if (exec.signal.aborted) return resolve();
        exec.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { message: 'interrupted', exitCode: 0 };
    }));

    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });

    // Wait until the blocking node 'a' has started (trigger 't' + 'a' = 2 starts).
    await vi.waitFor(() => {
      const started = events.filter(e => e.type === 'workflow.step.started').length;
      expect(started).toBeGreaterThanOrEqual(2);
    });

    const signalled = engine.cancelJob(jobId, null);
    expect(signalled).toBe(true);

    await engine.waitForCompletion(runId);

    const finished = events.find(e => e.type === 'workflow.run.finished') as any;
    expect(finished.status).toBe('cancelled');
    expect(runSvc.get(runId)!.status).toBe('cancelled');
    expect(bRan).toBe(false);
  });

  it('cancelJob returns false when the job has no in-flight run', () => {
    expect(engine.cancelJob('job_not_running', null)).toBe(false);
  });

  it('resolves {{terminalNode.output}} downstream (repro: job_ExampleJob000018)', async () => {
    // Terminal node returns the post-fix capture shape: stdout lives at .output.
    // Node 'c' is a second terminal that reads {{a.output}} from ctx — the same
    // reference pattern that caused UnresolvedReferenceError in production when
    // the output field was absent. We use a single terminal executor that
    // branches on node.id because registry.register is keyed by type (last wins).
    let seen: string | undefined;
    registry.register(recordingExecutor('terminal', async (n: WorkflowNode, exec) => {
      if (n.id === 'a') {
        // Post-fix: terminal executor stores stdout at .output
        return {
          sessionId: 's', terminalId: 't', command: 'check', created: false,
          output: 'NEW', exitCode: 0,
        };
      }
      // Node 'c': resolve the downstream template the same way the failed run's
      // router node did. Pre-fix this threw UnresolvedReferenceError; post-fix
      // ctx['a'].output is 'NEW'.
      seen = resolveString('{{a.output}}', exec.ctx);
      return { seen };
    }));

    const def: WorkflowDefinition = {
      nodes: [
        { id: 't', type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'a', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'check' } },
        { id: 'c', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'downstream' } },
      ],
      edges: [
        { id: 'e1', source: 't', target: 'a' },
        { id: 'e2', source: 'a', target: 'c' },
      ],
    };
    workflowSvc.saveForAgent(agentId, def);

    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);

    expect(runSvc.get(runId)!.status).toBe('completed');
    expect(seen).toBe('NEW');
  });

  it('per-job FIFO: enqueues run sequentially', async () => {
    workflowSvc.saveForAgent(agentId, linearDef);
    let order: string[] = [];
    registry.register(recordingExecutor('terminal', async () => {
      order.push('agent-start');
      await new Promise(r => setTimeout(r, 30));
      order.push('agent-end');
      return {};
    }));
    // Enqueue two runs back-to-back. Public enqueue() resolves at run-create
    // time; the FIFO discipline is enforced internally so the second run
    // doesn't begin until the first's step walk completes.
    const id1 = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: { i: 1 } });
    const id2 = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: { i: 2 } });
    await engine.waitForCompletion(id1);
    await engine.waitForCompletion(id2);
    // Two runs each call agent once → 4 entries; agent-start agent-end agent-start agent-end
    expect(order).toEqual(['agent-start', 'agent-end', 'agent-start', 'agent-end']);
  });

  it('enqueue does not block on prior same-job run: HTTP path latency-safe', async () => {
    // Regression guard for an earlier design where a queued same-job enqueue
    // resolved only after the previous run's step walk completed — letting a
    // chat HTTP request hang for up to RUN_WALL_TIME_MS behind an in-flight
    // run on the same job. enqueue() must now return as soon as the new run
    // record is created, even if a long-running prior run is still walking.
    workflowSvc.saveForAgent(agentId, linearDef);
    let firstStarted!: () => void;
    const firstStart = new Promise<void>(r => { firstStarted = r; });
    let releaseFirst!: () => void;
    const release = new Promise<void>(r => { releaseFirst = r; });
    registry.register(recordingExecutor('terminal', async () => {
      firstStarted();
      await release; // park first run inside the terminal step
      return {};
    }));
    const id1 = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: { i: 1 } });
    // Wait until the first run's agent step is actively running before we
    // enqueue the second; that guarantees the FIFO tail is genuinely held.
    await firstStart;
    const t0 = Date.now();
    const id2 = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: { i: 2 } });
    const elapsed = Date.now() - t0;
    expect(id1).not.toBe(id2);
    expect(elapsed).toBeLessThan(50); // returns ~immediately, not after first run completes
    // Second run must be observable as 'queued' even though step walk hasn't started.
    expect(runSvc.get(id2)!.status).toBe('queued');
    // Now release the first run so the suite cleans up.
    releaseFirst();
    await engine.waitForCompletion(id1);
    await engine.waitForCompletion(id2);
  });

  it('injects $job into ctx when a JobContextResolver is configured', async () => {
    workflowSvc.saveForAgent(agentId, linearDef);
    let observedJob: unknown;
    registry.register(recordingExecutor('terminal', async (_n, exec) => {
      observedJob = exec.ctx.$job;
      return {};
    }));

    const jobContextResolver: JobContextResolver = {
      resolve: async (jid) => ({
        jobId: jid,
        agentName: 'TestAgent',
        liveChatInstructions: '',
        taskId: 'todo_42',
        taskTitle: 'Fix the bug',
        allTaskDetails: '# Task: Fix the bug\n\nDetails here.',
        projectPath: '/workspace/proj',
      }),
    };
    const localBus = new WorkflowEventBus();
    localBus.subscribe(e => { events.push(e); });
    const engineWithJob = new WorkflowEngine(
      workflowSvc, runSvc, registry,
      localBus,
      () => {},
      jobContextResolver,
    );

    const runId = await engineWithJob.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engineWithJob.waitForCompletion(runId);

    expect(observedJob).toEqual({
      jobId,
      agentName: 'TestAgent',
      liveChatInstructions: '',
      taskId: 'todo_42',
      taskTitle: 'Fix the bug',
      allTaskDetails: '# Task: Fix the bug\n\nDetails here.',
      projectPath: '/workspace/proj',
    });
  });

  it('omits $job from ctx when resolver returns undefined (no associated todo)', async () => {
    workflowSvc.saveForAgent(agentId, linearDef);
    let observedJob: unknown = 'NOT_SET';
    registry.register(recordingExecutor('terminal', async (_n, exec) => {
      observedJob = exec.ctx.$job;
      return {};
    }));

    const localBus = new WorkflowEventBus();
    localBus.subscribe(e => { events.push(e); });
    const engineWithJob = new WorkflowEngine(
      workflowSvc, runSvc, registry,
      localBus,
      () => {},
      { resolve: async () => undefined },
    );
    const runId = await engineWithJob.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engineWithJob.waitForCompletion(runId);

    expect(observedJob).toBeUndefined();
    expect(observedJob).not.toBe('NOT_SET');
  });

  it('proceeds with run when JobContextResolver throws', async () => {
    workflowSvc.saveForAgent(agentId, linearDef);
    const localBus = new WorkflowEventBus();
    localBus.subscribe(e => { events.push(e); });
    const engineWithJob = new WorkflowEngine(
      workflowSvc, runSvc, registry,
      localBus,
      () => {},
      { resolve: async () => { throw new Error('boom'); } },
    );
    // Silence the warn line the engine emits on resolver failure.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const runId = await engineWithJob.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
      await engineWithJob.waitForCompletion(runId);
      expect(runSvc.get(runId)!.status).toBe('completed');
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('jobContextResolver failed'),
        expect.any(Error),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('seeds ctx.$date (UTC YYYY-MM-DD) and ctx.$now (full ISO) on every run', async () => {
    // Regression: the design agent set a
    // file node's path to `…/draft-{{$date}}.md` — a sensible default for a
    // daily-cron pipeline. The platform didn't define `$date`, so the
    // templating engine threw `unresolved reference {{$date}}` and the file
    // node failed every run. The agent's mental model was right; the
    // platform was missing the builtin.
    workflowSvc.saveForAgent(agentId, linearDef);
    let observedDate: unknown = 'NOT_SET';
    let observedNow: unknown = 'NOT_SET';
    registry.register(recordingExecutor('terminal', async (_n, exec) => {
      observedDate = exec.ctx.$date;
      observedNow = exec.ctx.$now;
      return {};
    }));

    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);

    // $date is the UTC YYYY-MM-DD prefix of $now — used in file paths and
    // similar daily-scoped defaults.
    expect(typeof observedDate).toBe('string');
    expect(observedDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // $now is the full UTC ISO timestamp the run was scheduled with. Same
    // shape as `new Date().toISOString()`.
    expect(typeof observedNow).toBe('string');
    expect(observedNow).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/);

    // The two MUST agree on the same instant — $date is just the YYYY-MM-DD
    // prefix of $now. Important so a pipeline that uses both stays
    // consistent even at the day-boundary.
    expect(observedDate).toBe((observedNow as string).slice(0, 10));
  });

  it('emits workflow.node.pending before each step starts', async () => {
    workflowSvc.saveForAgent(agentId, linearDef);
    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);

    // For every node that emits a step.started, a node.pending for the same
    // nodeId must precede it in the event stream — pending is the "queued for
    // execution" signal the engine raises immediately before the executor
    // starts running.
    const startedEvents = events
      .map((e, idx) => ({ e, idx }))
      .filter(({ e }) => e.type === 'workflow.step.started');
    expect(startedEvents.length).toBeGreaterThan(0);
    for (const { e: started, idx: startedIdx } of startedEvents) {
      const nodeId = (started as { nodeId: string }).nodeId;
      const pendingIdx = events.findIndex(
        (ev, i) =>
          i < startedIdx &&
          ev.type === 'workflow.node.pending' &&
          (ev as { nodeId: string }).nodeId === nodeId,
      );
      expect(pendingIdx).toBeGreaterThan(-1);
      expect(pendingIdx).toBeLessThan(startedIdx);
    }

    // Sanity: the pending event carries the canonical fields the protocol
    // promises — runId, nodeType, occurredAt — so downstream consumers can
    // render the step row before the executor begins emitting output.
    const firstPending = events.find(e => e.type === 'workflow.node.pending') as any;
    expect(firstPending).toMatchObject({
      type: 'workflow.node.pending',
      runId,
      nodeId: 't',
      nodeType: 'trigger',
    });
    expect(typeof firstPending.occurredAt).toBe('number');
  });

  it('emits workflow.step.input with redacted ctx before each step', async () => {
    workflowSvc.saveForAgent(agentId, linearDef);
    const runId = await engine.enqueue({ actingUserId: null,
      jobId, agentId, triggerNodeId: 't',
      // Trigger input contains a secret-shaped key — `token` — alongside a
      // benign field. Both ride through the engine into the executor `ctx`
      // (under `$trigger`) and must therefore be reflected in the step.input
      // event. The secret value MUST be masked; the benign value stays so
      // run_inspect_node has useful debug context.
      triggerInput: { token: 'sk-secret-leak', message: 'hi' },
    });
    await engine.waitForCompletion(runId);

    // step.input is emitted once per step (one per node walked).
    const inputEvents = events.filter(e => e.type === 'workflow.step.input');
    expect(inputEvents.length).toBeGreaterThan(0);
    expect(inputEvents.length).toBe(
      events.filter(e => e.type === 'workflow.step.started').length,
    );

    // Secret value must NOT appear anywhere in the published payload.
    const stringified = JSON.stringify(inputEvents);
    expect(stringified).not.toContain('sk-secret-leak');
    expect(stringified).toContain('[REDACTED]');

    // Per-step ordering: pending → input → started for the same nodeId.
    for (const inputEv of inputEvents) {
      const nodeId = (inputEv as { nodeId: string }).nodeId;
      const inputIdx = events.indexOf(inputEv);
      const pendingIdx = events.findIndex(
        (ev, i) =>
          i < inputIdx &&
          ev.type === 'workflow.node.pending' &&
          (ev as { nodeId: string }).nodeId === nodeId,
      );
      const startedIdx = events.findIndex(
        (ev, i) =>
          i > inputIdx &&
          ev.type === 'workflow.step.started' &&
          (ev as { nodeId: string }).nodeId === nodeId,
      );
      expect(pendingIdx).toBeGreaterThan(-1);
      expect(startedIdx).toBeGreaterThan(-1);
      expect(pendingIdx).toBeLessThan(inputIdx);
      expect(inputIdx).toBeLessThan(startedIdx);
    }

    // The first step (trigger node) carries `$trigger` with the masked token
    // and the unmodified `message`. This is the canonical debug payload that
    // run_inspect_node will surface in the M5 detail view.
    const first = inputEvents[0] as any;
    expect(first.runId).toBe(runId);
    expect(first.nodeId).toBe('t');
    expect(typeof first.occurredAt).toBe('number');
    const trigger = first.inputRedacted?.$trigger;
    expect(trigger).toBeTruthy();
    expect(trigger.token).toBe('[REDACTED]');
    expect(trigger.message).toBe('hi');
  });

  it('emits workflow.edge.traversed for each outgoing edge taken (linear flow)', async () => {
    // 3-node sequential workflow: trigger → A → B. Engine must emit exactly
    // two edge.traversed events in order — once for trigger→A, once for A→B —
    // each immediately after the source node's step.finished. No event for
    // outgoing edges of the terminal node B (none exist).
    const def: WorkflowDefinition = {
      nodes: [
        { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'a', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo a' } },
        { id: 'b', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo b' } },
      ],
      edges: [
        { id: 'e1', source: 't', target: 'a' },
        { id: 'e2', source: 'a', target: 'b' },
      ],
    };
    workflowSvc.saveForAgent(agentId, def);
    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);

    const traversed = events.filter(e => e.type === 'workflow.edge.traversed') as any[];
    expect(traversed).toHaveLength(2);
    expect(traversed[0]).toMatchObject({
      type: 'workflow.edge.traversed',
      runId,
      edgeId: 'e1',
      fromNodeId: 't',
      toNodeId: 'a',
    });
    expect(typeof traversed[0].occurredAt).toBe('number');
    expect(traversed[1]).toMatchObject({
      type: 'workflow.edge.traversed',
      runId,
      edgeId: 'e2',
      fromNodeId: 'a',
      toNodeId: 'b',
    });
    expect(typeof traversed[1].occurredAt).toBe('number');

    // Each edge.traversed event must immediately follow the corresponding
    // source node's step.finished.
    const finishedAIdx = events.findIndex(
      e => e.type === 'workflow.step.finished' && (e as any).nodeId === 't',
    );
    const e1Idx = events.indexOf(traversed[0]);
    expect(e1Idx).toBeGreaterThan(finishedAIdx);
    const finishedBIdx = events.findIndex(
      e => e.type === 'workflow.step.finished' && (e as any).nodeId === 'a',
    );
    const e2Idx = events.indexOf(traversed[1]);
    expect(e2Idx).toBeGreaterThan(finishedBIdx);
  });

  it('emits workflow.edge.traversed only for the chosen edge when executor returns takenEdgeId', async () => {
    // Any executor can return {takenEdgeId} to self-route among its outgoing edges.
    // Engine must emit exactly one edge.traversed event (for e_yes) and not for e_no.
    // This generalises the former router-node special case to any node type.
    const def: WorkflowDefinition = {
      nodes: [
        { id: 't',   type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'r',   type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo route' } },
        { id: 'yes', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo yes' } },
        { id: 'no',  type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo no' } },
      ],
      edges: [
        { id: 'e_t_r', source: 't', target: 'r' },
        { id: 'e_yes', source: 'r', target: 'yes', data: { description: 'yes path', isDefault: true } },
        { id: 'e_no',  source: 'r', target: 'no',  data: { description: 'no path' } },
      ],
    };
    workflowSvc.saveForAgent(agentId, def);
    // Override the terminal executor for node 'r' only — it returns takenEdgeId.
    // The generic terminal default handles 'yes' and 'no'.
    let callCount = 0;
    registry.register(recordingExecutor('terminal', async (_n: WorkflowNode) => {
      callCount++;
      if (callCount === 1) return { takenEdgeId: 'e_yes' }; // first call is 'r'
      return {};
    }));
    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);

    const traversed = events.filter(e => e.type === 'workflow.edge.traversed') as any[];
    const traversedIds = traversed.map(e => e.edgeId);
    // trigger→r is unconditional; r→yes is the chosen branch;
    // r→no must NOT be emitted.
    expect(traversedIds).toEqual(['e_t_r', 'e_yes']);
    expect(traversedIds).not.toContain('e_no');
    expect(traversed[1]).toMatchObject({
      edgeId: 'e_yes',
      fromNodeId: 'r',
      toNodeId: 'yes',
    });
  });

  it('edge.traversed.routing is only-path for unconditional single-edge hops', async () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'a', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo a' } },
        { id: 'b', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo b' } },
      ],
      edges: [
        { id: 'e1', source: 't', target: 'a' },
        { id: 'e2', source: 'a', target: 'b' },
      ],
    };
    workflowSvc.saveForAgent(agentId, def);
    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);

    const traversed = events.filter(e => e.type === 'workflow.edge.traversed') as any[];
    expect(traversed.map(e => e.routing)).toEqual([{ kind: 'only-path' }, { kind: 'only-path' }]);
  });

  it('edge.traversed.routing is agent+reason when the node output carries routeReason', async () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 't',   type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'r',   type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo route' } },
        { id: 'yes', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo yes' } },
        { id: 'no',  type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo no' } },
      ],
      edges: [
        { id: 'e_t_r', source: 't', target: 'r' },
        { id: 'e_yes', source: 'r', target: 'yes', data: { description: 'yes path', isDefault: true } },
        { id: 'e_no',  source: 'r', target: 'no',  data: { description: 'no path' } },
      ],
    };
    workflowSvc.saveForAgent(agentId, def);
    let callCount = 0;
    registry.register(recordingExecutor('terminal', async (_n: WorkflowNode) => {
      callCount++;
      // First call is node 'r' — emulate an agentic route() with a reason.
      if (callCount === 1) return { takenEdgeId: 'e_yes', routeReason: 'looks complete' };
      return {};
    }));
    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);

    const traversed = events.filter(e => e.type === 'workflow.edge.traversed') as any[];
    expect(traversed.find(e => e.edgeId === 'e_t_r').routing).toEqual({ kind: 'only-path' });
    expect(traversed.find(e => e.edgeId === 'e_yes').routing).toEqual({ kind: 'agent', reason: 'looks complete' });
  });

  it('edge.traversed.routing is agent (no reason) when the node self-routes without a routeReason', async () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 't',   type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'r',   type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo route' } },
        { id: 'yes', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo yes' } },
        { id: 'no',  type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo no' } },
      ],
      edges: [
        { id: 'e_t_r', source: 't', target: 'r' },
        { id: 'e_yes', source: 'r', target: 'yes', data: { description: 'yes path', isDefault: true } },
        { id: 'e_no',  source: 'r', target: 'no',  data: { description: 'no path' } },
      ],
    };
    workflowSvc.saveForAgent(agentId, def);
    let callCount = 0;
    registry.register(recordingExecutor('terminal', async (_n: WorkflowNode) => {
      callCount++;
      if (callCount === 1) return { takenEdgeId: 'e_yes' };
      return {};
    }));
    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);

    // Agent self-routed without a reason → kind 'agent' but no reason field.
    // (The edge descriptions are required by graph validation but are NOT used
    // for agentic routing — only condition routing surfaces them.)
    const traversed = events.filter(e => e.type === 'workflow.edge.traversed') as any[];
    expect(traversed.find(e => e.edgeId === 'e_yes').routing).toEqual({ kind: 'agent' });
  });

  it('edge.traversed.routing is condition (with label + expression) when a described condition matches', async () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 't', type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'a', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo a' } },
        { id: 'b', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo b' } },
        { id: 'c', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo c' } },
      ],
      edges: [
        { id: 'e0', source: 't', target: 'a' },
        { id: 'e1', source: 'a', target: 'b', data: { description: 'x is 1', condition: 'trigger_x == 1' } },
        { id: 'e2', source: 'a', target: 'c', data: { description: 'x is 2', condition: 'trigger_x == 2' } },
      ],
    };
    workflowSvc.saveForAgent(agentId, def);
    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: { x: 2 } });
    await engine.waitForCompletion(runId);

    const traversed = events.filter(e => e.type === 'workflow.edge.traversed') as any[];
    expect(traversed.find(e => e.edgeId === 'e2').routing).toEqual({
      kind: 'condition', label: 'x is 2', expression: 'trigger_x == 2',
    });
  });

  // NB: an edge with a condition but no description cannot be saved — graph
  // validation (assertMultiEdgeDescriptions) requires a description on every
  // edge of a multi-edge node. So `condition` routing always carries a label in
  // practice; the engine's expression-only fallback is defensive and is covered
  // by the pure translateEvent unit test in chatLogBroadcaster.test.ts.

  it('edge.traversed.routing is default when no condition matches and an isDefault edge exists', async () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 't', type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'a', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo a' } },
        { id: 'b', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo b' } },
        { id: 'c', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo c' } },
      ],
      edges: [
        { id: 'e0', source: 't', target: 'a' },
        { id: 'e1', source: 'a', target: 'b', data: { description: 'x is 1', condition: 'trigger_x == 1' } },
        { id: 'e2', source: 'a', target: 'c', data: { description: 'otherwise', condition: 'trigger_x == 2', isDefault: true } },
      ],
    };
    workflowSvc.saveForAgent(agentId, def);
    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: { x: 99 } });
    await engine.waitForCompletion(runId);

    const traversed = events.filter(e => e.type === 'workflow.edge.traversed') as any[];
    expect(traversed.find(e => e.edgeId === 'e2').routing).toEqual({ kind: 'default' });
  });

  it('recovers from a stale takenEdgeId by giving the agent one re-route turn', async () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'a', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo a' } },
        { id: 'b', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo b' } },
      ],
      edges: [
        { id: 'e_t_a', source: 't', target: 'a' },
        { id: 'e_a_b', source: 'a', target: 'b' },
      ],
    };
    workflowSvc.saveForAgent(agentId, def);

    // Register an active loop on this job so the engine has a handle to
    // append the [BAD_ROUTE] notice to. Capture appended messages.
    const appended: string[] = [];
    engine.registerActiveLoop(jobId, { append: (m: string) => appended.push(m) });

    // 'a' returns a stale edge id first time, valid the second time.
    let aCallCount = 0;
    registry.register(recordingExecutor('terminal', async (n: WorkflowNode) => {
      if (n.id === 'a') {
        aCallCount++;
        if (aCallCount === 1) return { takenEdgeId: 'e_NONEXISTENT' };
        return { takenEdgeId: 'e_a_b' };
      }
      return {};
    }));

    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);

    const finished = events.find(e => e.type === 'workflow.run.finished') as any;
    expect(finished.status).toBe('completed');
    expect(aCallCount).toBe(2); // first attempt (stale) + recovery
    expect(appended.length).toBeGreaterThan(0);
    expect(appended[0]).toMatch(/BAD_ROUTE|stale|outgoing/);
  });

  describe('multi-edge dispatch', () => {
    // Helpers scoped to this describe block
    const mkTrigger = (id: string): WorkflowNode =>
      ({ id, type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } });
    const mkTerminal = (id: string): WorkflowNode =>
      ({ id, type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo ok' } });
    type MkEdge = WorkflowDefinition['edges'][number];
    const mkEdge = (id: string, source: string, target: string, opts?: { description?: string; condition?: string; isDefault?: boolean }): MkEdge =>
      ({ id, source, target, ...(opts ? { data: opts } : {}) });

    interface RunWithOptions {
      nodes: WorkflowNode[];
      edges: MkEdge[];
      triggerInput?: Record<string, unknown>;
      /**
       * Optional per-type executor overrides.  Keys are node `type` strings;
       * values are objects with an `execute` method (same shape as NodeExecutor).
       * An override replaces the default executor for that type in this run only.
       */
      executorOverrides?: Record<string, { execute: (node: any, exec: any) => Promise<unknown> }>;
    }

    async function runWith(opts: RunWithOptions): Promise<{ finalCtx: Record<string, unknown>; run: ReturnType<typeof runSvc.get> }> {
      const localBus = new WorkflowEventBus();
      const localReg = new NodeExecutorRegistry();
      // Trigger executor
      localReg.register(recordingExecutor('trigger', async (_n, exec) => exec.ctx.$trigger ?? {}));
      // Terminal executor: just returns {} so the run progresses — may be
      // overridden below via executorOverrides.
      localReg.register(recordingExecutor('terminal', async () => ({})));

      // Apply any per-type overrides after the defaults are registered.
      for (const [type, executor] of Object.entries(opts.executorOverrides ?? {})) {
        localReg.register({ type: type as any, execute: executor.execute });
      }

      const localEngine = new WorkflowEngine(
        workflowSvc, runSvc, localReg, localBus, () => {},
      );

      const def: WorkflowDefinition = { nodes: opts.nodes, edges: opts.edges };
      workflowSvc.saveForAgent(agentId, def);

      const runId = await localEngine.enqueue({ actingUserId: null,
        jobId, agentId, triggerNodeId: opts.nodes[0].id,
        triggerInput: opts.triggerInput ?? {},
      });
      await localEngine.waitForCompletion(runId);

      const run = runSvc.get(runId)!;
      return { finalCtx: (run as any).ctx ?? {}, run };
    }

    it('takes the only outgoing edge when there is one (deterministic)', async () => {
      const { finalCtx } = await runWith({
        nodes: [mkTrigger('t'), mkTerminal('a'), mkTerminal('b')],
        edges: [
          mkEdge('e0', 't', 'a'),
          mkEdge('e1', 'a', 'b'),
        ],
      });
      expect(finalCtx['b']).toBeDefined();
    });

    it('terminates when a node has zero outgoing edges', async () => {
      const { finalCtx } = await runWith({
        nodes: [mkTrigger('t'), mkTerminal('a')],
        edges: [mkEdge('e0', 't', 'a')],
      });
      expect(finalCtx['a']).toBeDefined();
    });

    describe('condition-based routing', () => {
      it('pickNext follows the first truthy edge condition when no takenEdgeId', async () => {
        // trigger → a (terminal) → [e1: condition "trigger_x == 1", e2: condition "trigger_x == 2"]
        // triggerInput has x=2 → $trigger is in ctx the whole run; flattenCtxForConditions
        // maps ctx.$trigger.x → trigger_x in the condition evaluator.
        // Expected: e2 condition matches → node c reached; node b not visited.
        const { finalCtx } = await runWith({
          triggerInput: { x: 2 },
          nodes: [
            mkTrigger('t'),
            mkTerminal('a'),
            mkTerminal('b'),
            mkTerminal('c'),
          ],
          edges: [
            mkEdge('e0', 't', 'a'),
            mkEdge('e1', 'a', 'b', { description: 'x is 1', condition: 'trigger_x == 1' }),
            mkEdge('e2', 'a', 'c', { description: 'x is 2', condition: 'trigger_x == 2' }),
          ],
        });
        // node c should be reached (e2 condition matched); node b should not
        expect(finalCtx['c']).toBeDefined();
        expect(finalCtx['b']).toBeUndefined();
      });

      it('pickNext falls back to isDefault when no condition matches', async () => {
        // Same shape; trigger input has x=99 → neither condition matches;
        // e2 has isDefault=true → e2 (node c) should be taken.
        const { finalCtx } = await runWith({
          triggerInput: { x: 99 },
          nodes: [
            mkTrigger('t'),
            mkTerminal('a'),
            mkTerminal('b'),
            mkTerminal('c'),
          ],
          edges: [
            mkEdge('e0', 't', 'a'),
            mkEdge('e1', 'a', 'b', { description: 'x is 1', condition: 'trigger_x == 1' }),
            mkEdge('e2', 'a', 'c', { description: 'otherwise', condition: 'trigger_x == 2', isDefault: true }),
          ],
        });
        expect(finalCtx['c']).toBeDefined();
        expect(finalCtx['b']).toBeUndefined();
      });

      it('pickNext throws when multi-edge node has no condition match and no isDefault', async () => {
        // Same shape; trigger input has x=99; no isDefault edge → run fails
        // with an error message that mentions the node id.
        const { run } = await runWith({
          triggerInput: { x: 99 },
          nodes: [
            mkTrigger('t'),
            mkTerminal('a'),
            mkTerminal('b'),
            mkTerminal('c'),
          ],
          edges: [
            mkEdge('e0', 't', 'a'),
            mkEdge('e1', 'a', 'b', { description: 'x is 1', condition: 'trigger_x == 1' }),
            mkEdge('e2', 'a', 'c', { description: 'x is 2', condition: 'trigger_x == 2' }),
          ],
        });
        expect(run!.status).toBe('failed');
        expect(run!.error?.message).toMatch(/pickNext.*node "a"/);
        expect(run!.error?.message).toMatch(/no condition matched/);
        expect(run!.error?.message).toMatch(/no isDefault/);
      });
    });

    describe('visit cap', () => {
      it('aborts the run when a node is visited more than MAX_VISITS_PER_NODE times', async () => {
        // Use a condition that always routes back to 'a' to create an infinite loop.
        const { run } = await runWith({
          nodes: [mkTrigger('t'), mkTerminal('a'), mkTerminal('b')],
          edges: [
            mkEdge('e0', 't', 'a'),
            mkEdge('eLoop', 'a', 'a', { description: 'loop', condition: '1 == 1' }),
            mkEdge('eOut', 'a', 'b', { description: 'exit', condition: '1 == 2' }),
          ],
        });
        expect(run!.status).toBe('failed');
        expect(run!.error?.message).toMatch(/visited too many|too many visits|loop/i);
      });

      it('records visits in ctx.$visits', async () => {
        const { finalCtx } = await runWith({
          nodes: [mkTrigger('t'), mkTerminal('a')],
          edges: [mkEdge('e0', 't', 'a')],
        });
        const visits = finalCtx.$visits as Record<string, number>;
        expect(visits['t']).toBe(1);
        expect(visits['a']).toBe(1);
      });
    });

    describe('agentic-mode pre-routing', () => {
      it('honors takenEdgeId from a non-router node, skipping condition evaluation', async () => {
        // Override the terminal executor to return a takenEdgeId, simulating
        // what agentic mode does when the route tool fires. No conditions are
        // set on the edges — takenEdgeId must bypass the whole condition chain.
        const { finalCtx } = await runWith({
          executorOverrides: {
            terminal: {
              execute: async () => ({ takenEdgeId: 'eRight' }),
            },
          },
          nodes: [
            mkTrigger('t'),
            mkTerminal('a'),
            mkTerminal('b'),
            mkTerminal('c'),
          ],
          edges: [
            mkEdge('e0', 't', 'a'),
            mkEdge('eLeft', 'a', 'b', { description: 'left', isDefault: true }),
            mkEdge('eRight', 'a', 'c', { description: 'right' }),
          ],
        });
        expect(finalCtx['c']).toBeDefined();
        expect(finalCtx['b']).toBeUndefined();
      });

      it('evaluates conditions for multi-edge nodes whose output lacks takenEdgeId', async () => {
        // Node 'a' returns plain output (no takenEdgeId); eLeft has a
        // matching condition → eLeft (node b) should be taken.
        const { finalCtx } = await runWith({
          triggerInput: { side: 'left' },
          nodes: [mkTrigger('t'), mkTerminal('a'), mkTerminal('b'), mkTerminal('c')],
          edges: [
            mkEdge('e0', 't', 'a'),
            mkEdge('eLeft', 'a', 'b', { description: 'go left', condition: 'trigger_side == "left"' }),
            mkEdge('eRight', 'a', 'c', { description: 'go right', condition: 'trigger_side == "right"' }),
          ],
        });
        expect(finalCtx['b']).toBeDefined();
        expect(finalCtx['c']).toBeUndefined();
      });
    });
  });

  it('emitWorkflowEvent publishes an event through the engine bus', () => {
    engine.emitWorkflowEvent({
      type: 'workflow.graph.mutated',
      runId: 'run_x', jobId: 'job_x', byNodeId: 'n1', ops: [], occurredAt: 0,
    });
    expect(events.find(e => e.type === 'workflow.graph.mutated')).toBeDefined();
  });

  it('emitWorkflowEvent is a no-op when event has no jobId', () => {
    const before = events.length;
    // Cast to bypass TS — simulates a caller passing an event without jobId.
    engine.emitWorkflowEvent({ type: 'workflow.graph.mutated', runId: 'run_x', byNodeId: 'n1', ops: [], occurredAt: 0 } as any);
    expect(events.length).toBe(before);
  });

  it('getActiveLoop returns the registered ActiveLoopHandle for a jobId', () => {
    const handle: import('./engine.js').ActiveLoopHandle = { append: () => {} };
    engine.registerActiveLoop('job_y', handle);
    expect(engine.getActiveLoop('job_y')).toBe(handle);
    expect(engine.getActiveLoop('job_other')).toBeUndefined();
  });

  it('clean-finish when current cursor node deleted mid-run (live edit)', async () => {
    workflowSvc.saveForAgent(agentId, linearDef);
    // Hijack terminal executor to delete the next node mid-run.
    const def2: WorkflowDefinition = {
      nodes: [
        { id: 't', type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'a', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo a' } },
        { id: 'b', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo b' } },
      ],
      edges: [
        { id: 'e1', source: 't', target: 'a' },
        { id: 'e2', source: 'a', target: 'b' },
      ],
    };
    workflowSvc.saveForAgent(agentId, def2);
    workflowSvc.forkForJob(jobId, agentId);
    let removedB = false;
    registry.register(recordingExecutor('terminal', async (n: any) => {
      if (n.id === 'a' && !removedB) {
        // Mutate the job workflow to remove node 'b' before its turn.
        const updated: WorkflowDefinition = {
          nodes: def2.nodes.filter(n => n.id !== 'b'),
          edges: def2.edges.filter(e => e.target !== 'b'),
        };
        workflowSvc.saveJobWorkflow(jobId, updated);
        removedB = true;
      }
      return {};
    }));
    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);
    const finished = events.find(e => e.type === 'workflow.run.finished') as any;
    expect(finished.status).toBe('completed');
    const stepStarts = events.filter(e => e.type === 'workflow.step.started').map(e => (e as any).nodeId);
    expect(stepStarts).not.toContain('b');
  });

  describe('run-start validation', () => {
    // These tests insert directly into the `jobWorkflows` table to simulate a
    // workflow that was persisted BEFORE a validator rule was introduced (or
    // by any path that bypassed `workflowSvc.validate`). The engine's
    // pre-flight validation must catch this and fail the run without invoking
    // any executor — otherwise structurally-broken graphs would burn real
    // side effects (terminal commands, HTTP requests) until the visit
    // cap trips.

    function seedInvalidJobWorkflow(def: WorkflowDefinition): void {
      const db = getDb();
      const now = Date.now();
      db.insert(jobWorkflows).values({
        id: ids.jobWorkflow(),
        jobId,
        agentId,
        definition: JSON.stringify(def),
        forkedFromVersion: 1,
        forkedAt: now,
        updatedAt: now,
      } as any).run();
    }

    it('rejects a persisted inescapable cycle at run start without executing any step', async () => {
      // The screenshot graph: router → {terminal, http}; terminal ↔ http
      // form an SCC with no exit edge.
      const cyclic: WorkflowDefinition = {
        nodes: [
          { id: 't',  type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
          { id: 'r',  type: 'terminal',  position: { x: 0, y: 0 }, data: { command: 'echo route' } },
          { id: 'tm', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo' } },
          { id: 'ht', type: 'http',     position: { x: 0, y: 0 }, data: { method: 'GET', url: 'https://example.com' } },
        ],
        edges: [
          { id: 'e0', source: 't',  target: 'r' },
          { id: 'e1', source: 'r',  target: 'tm', data: { description: 'go terminal' } },
          { id: 'e2', source: 'r',  target: 'ht', data: { description: 'go http' } },
          { id: 'e3', source: 'tm', target: 'ht' },
          { id: 'e4', source: 'ht', target: 'tm' },
        ],
      };
      seedInvalidJobWorkflow(cyclic);

      // Wire a counting terminal executor so we can prove zero side effects.
      let terminalCalls = 0;
      let httpCalls = 0;
      registry.register(recordingExecutor('terminal', async () => { terminalCalls++; return { exitCode: 0, stdout: '' }; }));
      registry.register(recordingExecutor('http',     async () => { httpCalls++;     return {}; }));
      // Router/edge-picker would need a real Claude caller; the validator runs
      // before any of that, so we don't need to wire it.

      const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
      await engine.waitForCompletion(runId);

      const finished = events.find(e => e.type === 'workflow.run.finished') as any;
      expect(finished.status).toBe('failed');
      expect(finished.error.nodeId).toBe('engine');
      expect(finished.error.message).toMatch(/workflow validation failed at run start/i);
      expect(finished.error.message).toMatch(/inescapable cycle/i);
      // channelId must travel with the failure event — without it the
      // WorkflowStateChannel has no cached run.started mapping to fall back
      // on and would drop the event for live canvas subscribers.
      expect(finished.channelId).toBeDefined();

      // No run.started event should fire — the run aborted before any step
      // could begin emitting.
      expect(events.find(e => e.type === 'workflow.run.started')).toBeUndefined();
      // No executor was invoked.
      expect(terminalCalls).toBe(0);
      expect(httpCalls).toBe(0);
      // No step events at all.
      expect(events.filter(e => e.type.startsWith('workflow.step.'))).toHaveLength(0);
      // Persisted run is failed.
      expect(runSvc.get(runId)!.status).toBe('failed');
    });

    it('lets a valid persisted workflow run to completion', async () => {
      // Baseline that proves the new pre-flight is not over-rejecting.
      workflowSvc.saveForAgent(agentId, linearDef);
      const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
      await engine.waitForCompletion(runId);
      const finished = events.find(e => e.type === 'workflow.run.finished') as any;
      expect(finished.status).toBe('completed');
    });
  });
});
