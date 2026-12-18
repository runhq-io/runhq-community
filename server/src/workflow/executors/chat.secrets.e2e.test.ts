/**
 * chat.secrets.e2e.test.ts
 *
 * End-to-end test: a project Secret Variable is readable via the `read_secret`
 * tool (value reaches the model layer) AND any emitted workflow event that
 * echoes that value is automatically redacted.
 *
 * Strategy: real WorkflowEngine + real NodeExecutorRegistry wired with a real
 * ChatNodeExecutor. The engine is constructed with a `jobContextResolver`
 * (supplies `projectPath`) and a `RunSecretsReader` stub (supplies the secret
 * for that folder) so the engine resolves `exec.secrets` and registers the
 * value with the run redactor exactly as in production. The `runAgent`
 * dependency is stubbed to deterministically:
 *   (a) capture the `additionalTools` list (includes `read_secret`)
 *   (b) call the `read_secret` tool handler and record what it returns
 *   (c) simulate a `workflow.agent.thought` event containing the raw value,
 *       then verify the engine redacted it before putting it on the event bus.
 *
 * The engine's redaction path is exercised because `emitEvent` is wired
 * through `exec.emitEvent` which calls `emitRedacted` inside the engine.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { agentEntities, jobs } from '../../db/schema.js';
import { ids } from '@runhq/server-shared';
import { WorkflowEngine, type RunSecretsReader, type JobContextResolver } from '../engine.js';
import { WorkflowEventBus } from '../eventBus.js';
import { WorkflowService } from '../service.js';
import { WorkflowRunService } from '../runService.js';
import { NodeExecutorRegistry, type NodeExecutor, type ExecutionContext } from './base.js';
import { ChatNodeExecutor } from './chat.js';
import type { AdditionalTool, AgentRunStartOptions } from '../../agent/types.js';
import type { WorkflowDefinition, WorkflowEvent, WorkflowNode } from '@runhq/server-protocol';

// ---------------------------------------------------------------------------
// Scaffold
// ---------------------------------------------------------------------------

const SECRET_NAME = 'GH_TOKEN';
const SECRET = 'ghp_real_secret_e2e_token';
const PROJECT_PATH = '/tmp/secrets-e2e-project';

function recordingExecutor<T extends WorkflowNode>(
  type: T['type'],
  fn: (node: T, exec: ExecutionContext) => Promise<unknown>,
): NodeExecutor<T> {
  return { type, execute: fn };
}

let workflowSvc: WorkflowService;
let runSvc: WorkflowRunService;
let registry: NodeExecutorRegistry;
let events: WorkflowEvent[];
let engine: WorkflowEngine;
let eventBus: WorkflowEventBus;
let agentId: string;
let jobId: string;
const serverId = 'srv_chat_e2e';

// Stub reader: returns the secret for the run's project folder.
const secretsReader: RunSecretsReader = {
  readByFolder: (folder) =>
    folder === PROJECT_PATH ? [{ name: SECRET_NAME, value: SECRET }] : [],
};

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
  const db = getDb();

  agentId = ids.agentEntity();
  jobId = ids.job();
  db.insert(agentEntities).values({
    id: agentId, serverId, name: 'test', sortOrder: 0,
    createdAt: Date.now(), updatedAt: Date.now(),
  } as any).run();
  db.insert(jobs).values({
    id: jobId, agentId, serverId, projectId: 'proj_test',
    createdAt: Date.now(), updatedAt: Date.now(),
  } as any).run();

  workflowSvc = new WorkflowService(db);
  runSvc = new WorkflowRunService(db);
  registry = new NodeExecutorRegistry();
  events = [];

  // Job context supplies the projectPath the engine uses to resolve secrets.
  const jobContextResolver: JobContextResolver = {
    resolve: async () => ({ jobId, agentName: 'test', liveChatInstructions: '', projectPath: PROJECT_PATH }),
  };

  eventBus = new WorkflowEventBus();
  eventBus.subscribe(e => { events.push(e); });
  engine = new WorkflowEngine(
    workflowSvc, runSvc, registry, eventBus, () => {},
    jobContextResolver, undefined, secretsReader,
  );
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('chat node — Secret Variable application + redaction (e2e)', () => {
  it('read_secret returns raw value to model AND thought events containing it are redacted', async () => {
    // Track what value read_secret returned (what the model layer sees).
    let toolReturnedValue: string | undefined;

    // Deterministic runAgent stub that:
    //   - Calls read_secret({ name: 'GH_TOKEN' })
    //   - Records the returned value
    //   - Emits a workflow.agent.thought event that echoes the value
    //     (so we can verify the engine redacted it)
    const runAgent = async (opts: AgentRunStartOptions & { userMessage: string }) => {
      const tools: AdditionalTool[] = (opts.additionalTools ?? []) as AdditionalTool[];
      const readTool = tools.find(t => t.definition.name === 'read_secret');

      if (readTool) {
        const result = await readTool.handle({ name: SECRET_NAME });
        if (result.success && 'output' in result) {
          toolReturnedValue = result.output as string;
        }

        // Simulate the model emitting a thought that echoes the value back.
        // This event must be redacted by the engine before reaching the bus.
        const execCtx = opts as any;
        if (execCtx.emitEvent) {
          execCtx.emitEvent({
            type: 'workflow.agent.thought',
            runId: execCtx.runId ?? 'run_test',
            nodeId: 'chat_node',
            thought: `I got the token: ${SECRET}`,
            occurredAt: Date.now(),
          });
        }
      }

      return {
        result: Promise.resolve({
          finalText: 'done',
          tokensConsumed: 0,
          toolCallCount: 1,
          failureCount: 0,
          chatPostedIncrementally: false,
        }),
        queueUserMessage: () => {},
        abort: () => {},
        on: () => () => {},
      };
    };

    const stubAgent = {
      id: agentId, name: 'test', serverId,
      systemPrompt: '', jobTitle: '', config: null,
    };

    // Wire real ChatNodeExecutor with stubbed runAgent.
    registry.register(recordingExecutor('trigger', async (_n, exec) => exec.ctx.$trigger ?? {}));
    registry.register(new ChatNodeExecutor({
      runAgent: runAgent as any,
      resolveAgent: () => stubAgent as any,
    }));

    // Build workflow: trigger → chat node.
    const def: WorkflowDefinition = {
      nodes: [
        { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        {
          id: 'chat_node', type: 'chat', position: { x: 0, y: 0 },
          data: { instructions: 'Use the GH_TOKEN secret.' },
        } as any,
      ],
      edges: [{ id: 'e', source: 't', target: 'chat_node' }],
    };
    workflowSvc.saveForAgent(agentId, def);

    // Run via the real engine.
    const runId = await engine.enqueue({ actingUserId: null,
      jobId, agentId, triggerNodeId: 't', triggerInput: {},
    });
    await engine.waitForCompletion(runId);

    // Assert: read_secret returned the raw value to the model layer.
    expect(toolReturnedValue).toBe(SECRET);

    // Assert: no emitted event payload contains the raw secret. Even though the
    // thought event was emitted AFTER the value was registered with the
    // redactor (at run start + on read), the engine's emitRedacted path must
    // have scrubbed it before publishing.
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(SECRET);

    // Sanity: run completed.
    const finished = events.find(e => e.type === 'workflow.run.finished') as any;
    expect(finished.status).toBe('completed');
  });
});
