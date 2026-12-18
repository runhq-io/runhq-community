/**
 * engine.redaction.test.ts
 *
 * Verifies that the per-run Redactor wired into the engine at Task 2.5
 * correctly scrubs registered credential values from every emitted
 * WorkflowEvent before it reaches the event bus.
 *
 * Strategy: construct a real engine backed by an in-memory SQLite database
 * (same pattern as engine.test.ts). Register a credential value with the
 * per-run redactor from inside a custom executor. Capture every emitted event.
 * Assert that the raw credential value is absent from every event's serialized
 * payload.
 *
 * This is an integration test that exercises the real redaction code path —
 * not a mock-only unit test. The redactor is instantiated by the engine at the
 * start of `executeSteps`, passed into `ExecutionContext.redactor`, and its
 * `redactDeep` is called on every credential-bearing event via `emitRedacted`.
 */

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
import { Redactor } from './redactor.js';

// ---------------------------------------------------------------------------
// Test scaffold — same pattern as engine.test.ts
// ---------------------------------------------------------------------------

let workflowSvc: WorkflowService;
let runSvc: WorkflowRunService;
let registry: NodeExecutorRegistry;
let events: WorkflowEvent[];
let engine: WorkflowEngine;
let eventBus: WorkflowEventBus;
let agentId: string;
let jobId: string;

// The raw bearer token that simulates a real credential value.
const SECRET_TOKEN = 'ghp_super_secret_bearer_token_1234';
const REDACTED_LABEL = '[REDACTED:GH.token]';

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

  eventBus = new WorkflowEventBus();
  eventBus.subscribe(e => { events.push(e); });
  engine = new WorkflowEngine(workflowSvc, runSvc, registry, eventBus, () => {});
});

// ---------------------------------------------------------------------------
// Workflow definition: trigger → terminal (which registers a credential)
// ---------------------------------------------------------------------------
const def: WorkflowDefinition = {
  nodes: [
    { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
    { id: 'a', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo ok' } },
  ],
  edges: [{ id: 'e', source: 't', target: 'a' }],
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Engine redaction — per-run Redactor lifecycle', () => {
  it('redactor is present on ExecutionContext and is a Redactor instance', async () => {
    workflowSvc.saveForAgent(agentId, def);
    let capturedRedactor: unknown;
    registry.register(recordingExecutor('trigger', async (_n, exec) => {
      capturedRedactor = exec.redactor;
      return {};
    }));
    registry.register(recordingExecutor('terminal', async () => ({})));

    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);

    expect(capturedRedactor).toBeInstanceOf(Redactor);
  });

  it('same Redactor instance is shared across all steps within one run', async () => {
    workflowSvc.saveForAgent(agentId, def);
    const redactors: Redactor[] = [];
    registry.register(recordingExecutor('trigger', async (_n, exec) => {
      redactors.push(exec.redactor!);
      return {};
    }));
    registry.register(recordingExecutor('terminal', async (_n, exec) => {
      redactors.push(exec.redactor!);
      return {};
    }));

    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);

    expect(redactors).toHaveLength(2);
    // Both steps in the same run must receive the SAME Redactor instance so
    // that a secret registered in step 1 is scrubbed from step 2's events.
    expect(redactors[0]).toBe(redactors[1]);
  });

  it('secret registered inside an executor is scrubbed from step.output events', async () => {
    workflowSvc.saveForAgent(agentId, def);
    registry.register(recordingExecutor('trigger', async (_n, exec) => exec.ctx.$trigger ?? {}));
    registry.register(recordingExecutor('terminal', async (_n, exec) => {
      // Simulate what a secret-surfacing executor does: register a secret value.
      exec.redactor!.register(SECRET_TOKEN, REDACTED_LABEL);
      // Emit a stdout chunk that contains the secret — as if a process echoed
      // back the Authorization header or the token appeared in a debug log.
      exec.emit(`Running with token: ${SECRET_TOKEN}`);
      return { result: `ok, token was ${SECRET_TOKEN}` };
    }));

    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);

    const serialized = JSON.stringify(events);

    // The raw token must not appear in any emitted event.
    expect(serialized).not.toContain(SECRET_TOKEN);
    // The redacted label must appear (confirms the path was exercised, not just absent).
    expect(serialized).toContain(REDACTED_LABEL);
  });

  it('secret registered in step 1 is scrubbed from step.input of step 2', async () => {
    // This tests the ctx-write redaction: when step 1 writes its output to
    // ctx[node.id], the engine redacts it first. Step 2's step.input event
    // therefore contains the redacted output (not the raw secret).
    workflowSvc.saveForAgent(agentId, def);
    registry.register(recordingExecutor('trigger', async (_n, exec) => {
      exec.redactor!.register(SECRET_TOKEN, REDACTED_LABEL);
      // Return the secret as the trigger's output — it would normally flow into
      // ctx['t'] and then appear in node 'a's step.input event.
      return { triggerResult: SECRET_TOKEN };
    }));
    registry.register(recordingExecutor('terminal', async () => ({})));

    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);

    // step.input for node 'a' carries ctx which includes ctx['t'] (trigger output).
    const inputEvents = events.filter(e => e.type === 'workflow.step.input') as any[];
    const serialized = JSON.stringify(inputEvents);

    expect(serialized).not.toContain(SECRET_TOKEN);
    // The redacted form must be present in the serialized events.
    expect(serialized).toContain(REDACTED_LABEL);
  });

  it('secret in step.finished output is scrubbed', async () => {
    workflowSvc.saveForAgent(agentId, def);
    registry.register(recordingExecutor('trigger', async (_n, exec) => {
      exec.redactor!.register(SECRET_TOKEN, REDACTED_LABEL);
      return { sensitiveField: SECRET_TOKEN };
    }));
    registry.register(recordingExecutor('terminal', async () => ({})));

    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);

    const finishedEvents = events.filter(e => e.type === 'workflow.step.finished') as any[];
    const serialized = JSON.stringify(finishedEvents);
    expect(serialized).not.toContain(SECRET_TOKEN);
    expect(serialized).toContain(REDACTED_LABEL);
  });

  it('secret in emitEvent (generic escape hatch) is scrubbed', async () => {
    workflowSvc.saveForAgent(agentId, def);
    registry.register(recordingExecutor('trigger', async (_n, exec) => exec.ctx.$trigger ?? {}));
    registry.register(recordingExecutor('terminal', async (_n, exec) => {
      exec.redactor!.register(SECRET_TOKEN, REDACTED_LABEL);
      // Simulate a terminal executor emitting a workflow.executor.stderr event
      // that contains the secret (e.g., a curl command that printed the token).
      exec.emitEvent!({
        type: 'workflow.executor.stderr' as any,
        runId: exec.runId,
        nodeId: 'a',
        chunk: `Error: invalid token ${SECRET_TOKEN}`,
        occurredAt: Date.now(),
      } as any);
      return {};
    }));

    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);

    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(SECRET_TOKEN);
    expect(serialized).toContain(REDACTED_LABEL);
  });

  it('emitToolEvent payload containing a secret is scrubbed', async () => {
    workflowSvc.saveForAgent(agentId, def);
    registry.register(recordingExecutor('trigger', async (_n, exec) => exec.ctx.$trigger ?? {}));
    registry.register(recordingExecutor('terminal', async (_n, exec) => {
      exec.redactor!.register(SECRET_TOKEN, REDACTED_LABEL);
      // Simulate an agent emitting a tool-call event whose payload contains the
      // credential value (e.g., an HTTP tool call with an Authorization header).
      exec.emitToolEvent!({
        phase: 'start',
        toolName: 'http_request',
        toolUseId: 'tu_1',
        payload: { headers: { Authorization: `Bearer ${SECRET_TOKEN}` } },
      });
      return {};
    }));

    const runId = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: {} });
    await engine.waitForCompletion(runId);

    const toolEvents = events.filter(e => e.type === 'workflow.step.tool') as any[];
    expect(toolEvents).toHaveLength(1);
    const serialized = JSON.stringify(toolEvents);
    expect(serialized).not.toContain(SECRET_TOKEN);
    expect(serialized).toContain(REDACTED_LABEL);
  });

  it('events that do not carry credential data are unaffected by the redactor', async () => {
    // Sanity check: run.started / node.pending / edge.traversed / run.finished
    // (no user data) must still be emitted correctly. The redactor is a no-op
    // when no secrets have been registered.
    workflowSvc.saveForAgent(agentId, def);
    registry.register(recordingExecutor('trigger', async (_n, exec) => exec.ctx.$trigger ?? {}));
    registry.register(recordingExecutor('terminal', async () => ({})));

    const runId = await engine.enqueue({ actingUserId: null,
      jobId, agentId, triggerNodeId: 't',
      triggerInput: { message: 'benign payload' },
    });
    await engine.waitForCompletion(runId);

    const types = events.map(e => e.type);
    expect(types).toContain('workflow.run.started');
    expect(types).toContain('workflow.node.pending');
    expect(types).toContain('workflow.edge.traversed');
    expect(types).toContain('workflow.run.finished');

    const finished = events.find(e => e.type === 'workflow.run.finished') as any;
    expect(finished.status).toBe('completed');

    // Benign payload must pass through unmodified.
    const inputEvents = events.filter(e => e.type === 'workflow.step.input') as any[];
    const serialized = JSON.stringify(inputEvents);
    expect(serialized).toContain('benign payload');
  });

  it('each run gets an independent Redactor — secrets from run 1 do not leak into run 2', async () => {
    // Two sequential runs on the same job. Run 1 registers SECRET_TOKEN.
    // Run 2 MUST NOT scrub SECRET_TOKEN from its events (fresh Redactor).
    workflowSvc.saveForAgent(agentId, def);

    let runCount = 0;
    registry.register(recordingExecutor('trigger', async (_n, exec) => exec.ctx.$trigger ?? {}));
    registry.register(recordingExecutor('terminal', async (_n, exec) => {
      runCount++;
      if (runCount === 1) {
        exec.redactor!.register(SECRET_TOKEN, REDACTED_LABEL);
        exec.emit(`run1: ${SECRET_TOKEN}`);
      } else {
        // In run 2: emit the same token string but DO NOT register it.
        // Since run 2 has a fresh Redactor, the token should appear unmasked.
        exec.emit(`run2: ${SECRET_TOKEN}`);
      }
      return {};
    }));

    const run1Id = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: { run: 1 } });
    await engine.waitForCompletion(run1Id);
    const run1Events = [...events];

    events.length = 0; // reset captured events for run 2

    const run2Id = await engine.enqueue({ actingUserId: null, jobId, agentId, triggerNodeId: 't', triggerInput: { run: 2 } });
    await engine.waitForCompletion(run2Id);
    const run2Events = [...events];

    // Run 1: token must be scrubbed.
    const run1Output = run1Events.filter(e => e.type === 'workflow.step.output') as any[];
    expect(JSON.stringify(run1Output)).not.toContain(SECRET_TOKEN);
    expect(JSON.stringify(run1Output)).toContain(REDACTED_LABEL);

    // Run 2: token was NOT registered → must appear verbatim.
    const run2Output = run2Events.filter(e => e.type === 'workflow.step.output') as any[];
    expect(JSON.stringify(run2Output)).toContain(SECRET_TOKEN);
  });
});
