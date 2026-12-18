import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Anthropic } from '@anthropic-ai/sdk';
import { initDb, getDb, closeDb } from '../db/index.js';
import { chatChannels, agentWorkflows, agentEntities } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { OperatorService } from './OperatorService.js';
import { OperatorAgentService } from './OperatorAgentService.js';
import { OperatorPhaseMachine } from './OperatorPhaseMachine.js';
import { OperatorContextBuilder } from './OperatorContextBuilder.js';
import { OperatorToolRegistry } from './OperatorToolRegistry.js';
import { OperatorPlanService } from './OperatorPlanService.js';
import { setPlanTool } from './tools/setPlan.js';
import { ChannelService } from '../services/ChannelService.js';
import { WorkflowService, WorkflowValidationError } from '../workflow/service.js';
import { WorkflowPatchService } from '../workflow/patchService.js';
import { WorkflowRunService } from '../workflow/runService.js';
import { WorkflowRunEventsStore } from '../workflow/runEventsStore.js';
import { eq } from 'drizzle-orm';
import { operatorTurns } from '../db/schema.js';

/**
 * Fake Anthropic stream — the SDK exposes:
 *  - the stream is `AsyncIterable<RawMessageStreamEvent>`
 *  - `await stream.finalMessage()` returns the assembled `Message`.
 *
 * We hand-roll both interfaces so tests can shape the model's behaviour:
 * a sequence of "rounds" where each round has a list of stream events
 * and a final message.
 */
interface FakeRound {
  events: Anthropic.RawMessageStreamEvent[];
  finalMessage: Anthropic.Message;
}

function makeFakeAnthropic(rounds: FakeRound[]): Anthropic {
  let i = 0;
  const messages = {
    stream: (_params: Anthropic.MessageStreamParams) => {
      const round = rounds[i++];
      if (!round) throw new Error('FakeAnthropic: ran out of rounds');
      let yielded = false;
      const iterable: AsyncIterable<Anthropic.RawMessageStreamEvent> = {
        [Symbol.asyncIterator]: () => {
          let idx = 0;
          return {
            next: async () => {
              if (idx < round.events.length) {
                return { value: round.events[idx++], done: false };
              }
              yielded = true;
              return { value: undefined as never, done: true };
            },
          };
        },
      };
      return Object.assign(iterable, {
        finalMessage: async () => {
          // Force a microtask to ensure the for-await loop drained.
          if (!yielded) {
            for await (const _ev of iterable) {
              void _ev;
            }
          }
          return round.finalMessage;
        },
      });
    },
  } as unknown as Anthropic['messages'];
  return { messages } as Anthropic;
}

function textDelta(text: string): Anthropic.RawMessageStreamEvent {
  return {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text } as Anthropic.RawContentBlockDelta,
  };
}

function thinkingDelta(text: string): Anthropic.RawMessageStreamEvent {
  return {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'thinking_delta', thinking: text } as Anthropic.RawContentBlockDelta,
  };
}

function makeFinalMessage(over: Partial<Anthropic.Message> & { content: Anthropic.ContentBlock[] }): Anthropic.Message {
  return {
    id: 'msg_' + Math.random().toString(36).slice(2, 8),
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-4-7',
    stop_reason: 'end_turn',
    stop_sequence: null,
    container: null,
    context_management: null,
    usage: {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      service_tier: null,
      server_tool_use: null,
    },
    ...over,
  } as unknown as Anthropic.Message;
}

function seedChannelAndWorkflow() {
  const db = getDb();
  const channelId = ids.chatChannel();
  db.insert(chatChannels).values({
    id: channelId,
    serverId: 'srv_test',
    type: 'chat',
    name: 'Test Channel',
    createdAt: new Date(),
  }).run();
  // agent_workflows.agentId references agent_entities.id — we share the
  // same id space (channel.id == agent.id) since the channel-to-agent
  // mapping is 1:1 in this codebase.
  const now = Date.now();
  db.insert(agentEntities).values({
    id: channelId,
    serverId: 'srv_test',
    name: 'Test Agent',
    runtime: 'peonbot',
    autoStartTasks: true,
    undeletable: false,
    sortOrder: 0,
    createdAt: now,
    updatedAt: now,
  }).run();
  const workflowId = ids.workflow();
  db.insert(agentWorkflows).values({
    id: workflowId,
    agentId: channelId,
    version: 1,
    definition: JSON.stringify({ nodes: [], edges: [] }),
    createdAt: now,
    updatedAt: now,
  }).run();
  return { channelId, workflowId };
}

function makeService(
  anthropic: Anthropic,
  opts: { memory?: import('./OperatorMemoryService.js').OperatorMemoryService } = {},
) {
  const db = getDb();
  const channelService = new ChannelService(db);
  const workflowService = new WorkflowService(db);
  const operatorAgents = new OperatorAgentService({ db, ids });
  const phaseMachine = new OperatorPhaseMachine({ db, channelService });
  const contextBuilder = new OperatorContextBuilder({
    workflowService,
    workflowRunService: new WorkflowRunService(db),
    runEventsStore: new WorkflowRunEventsStore(db),
    activeGoalService: { get: () => null },
    channelSummary: opts.memory,
  });
  const toolRegistry = new OperatorToolRegistry({} as never);
  return new OperatorService({
    db,
    operatorAgents,
    phaseMachine,
    contextBuilder,
    toolRegistry,
    channelService,
    channelPermission: () => null,
    workflowService,
    anthropic,
    memory: opts.memory,
    clock: () => 1_700_000_000_000,
  });
}

describe('OperatorService.startTurn', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });

  afterEach(() => {
    closeDb();
  });

  it('happy path: posts understand → execute → report system messages, persists assistant message, marks turn completed', async () => {
    const { channelId } = seedChannelAndWorkflow();
    const db = getDb();
    const channelService = new ChannelService(db);
    const userMsg = channelService.addConversationMessage(channelId, 'user', 'hi');

    const anthropic = makeFakeAnthropic([
      {
        events: [textDelta('Hello there!')],
        finalMessage: makeFinalMessage({
          content: [{ type: 'text', text: 'Hello there!', citations: null }],
        }),
      },
    ]);

    const svc = makeService(anthropic);
    const result = await svc.startTurn({
      channelId,
      callerId: 'user_1',
      userInput: { text: 'hi' },
      userMessageId: userMsg.id,
    });

    expect(result.status).toBe('completed');
    expect(result.assistantMessageId).toBeDefined();

    const msgs = channelService.getConversationMessages(channelId);
    // user, ▸ Understanding…, ▸ Executing…, ▸ Reporting…, assistant
    const phaseMessages = msgs.filter((m) => m.role === 'system');
    expect(phaseMessages.map((m) => m.content)).toEqual([
      '▸ Understanding…',
      '▸ Executing…',
      '▸ Reporting…',
    ]);
    const assistant = msgs.find((m) => m.role === 'assistant');
    expect(assistant?.content).toBe('Hello there!');

    const turn = db.select().from(operatorTurns).all()[0];
    expect(turn.status).toBe('completed');
    expect(turn.phase).toBe('completed');
    expect(turn.tokensIn).toBe(100);
    expect(turn.tokensOut).toBe(50);
    expect(turn.toolCallCount).toBe(0);
  });

  it('rejects a second concurrent turn with turn_already_running', async () => {
    const { channelId } = seedChannelAndWorkflow();
    const db = getDb();
    const channelService = new ChannelService(db);
    const userMsg = channelService.addConversationMessage(channelId, 'user', 'hi');

    // Hand-roll two rounds for two turns: first turn (gated below) never
    // actually runs because we'll insert a stuck running row to simulate
    // the lock contention.
    const anthropic = makeFakeAnthropic([]);
    const svc = makeService(anthropic);

    // Manually claim the lock by inserting a `running` operator_turn row.
    const operatorAgents = new OperatorAgentService({ db, ids });
    const op = operatorAgents.ensureForChannel(channelId, ids.workflow());
    db.insert(operatorTurns).values({
      id: ids.operatorTurn(),
      operatorId: op.id,
      channelId,
      userMessageId: userMsg.id,
      phase: 'understand',
      status: 'running',
      startedAt: 1,
    }).run();

    const result = await svc.startTurn({
      channelId,
      callerId: 'user_1',
      userInput: { text: 'hi' },
      userMessageId: userMsg.id,
    });

    expect(result.status).toBe('failed');
    expect(result.error).toBe('turn_already_running');

    // No phase messages were posted (turn never started).
    const msgs = channelService.getConversationMessages(channelId);
    expect(msgs.filter((m) => m.role === 'system')).toHaveLength(0);
  });

  it('throws when channel has no workflow', async () => {
    const db = getDb();
    const channelId = ids.chatChannel();
    db.insert(chatChannels).values({
      id: channelId,
      serverId: 'srv_test',
      type: 'chat',
      name: 'No-WF Channel',
      createdAt: new Date(),
    }).run();
    const channelService = new ChannelService(db);
    const userMsg = channelService.addConversationMessage(channelId, 'user', 'hi');
    const anthropic = makeFakeAnthropic([]);
    const svc = makeService(anthropic);
    await expect(
      svc.startTurn({
        channelId,
        callerId: 'user_1',
        userInput: { text: 'hi' },
        userMessageId: userMsg.id,
      }),
    ).rejects.toThrow(/channel has no workflow/);
  });

  it('Anthropic stream error transitions phase → failed and releases lock', async () => {
    const { channelId } = seedChannelAndWorkflow();
    const db = getDb();
    const channelService = new ChannelService(db);
    const userMsg = channelService.addConversationMessage(channelId, 'user', 'hi');

    const failingAnthropic = {
      messages: {
        stream: () => {
          throw new Error('rate limited');
        },
      },
    } as unknown as Anthropic;

    const svc = makeService(failingAnthropic);
    const result = await svc.startTurn({
      channelId,
      callerId: 'user_1',
      userInput: { text: 'hi' },
      userMessageId: userMsg.id,
    });

    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/rate limited/);

    const turn = db.select().from(operatorTurns).all()[0];
    expect(turn.status).toBe('failed');
    expect(turn.phase).toBe('failed');
    expect(turn.error).toMatch(/rate limited/);
  });

  it('thinking_delta lazily creates a single operatorThinking system message', async () => {
    const { channelId } = seedChannelAndWorkflow();
    const db = getDb();
    const channelService = new ChannelService(db);
    const userMsg = channelService.addConversationMessage(channelId, 'user', 'hi');

    const anthropic = makeFakeAnthropic([
      {
        events: [
          thinkingDelta('Let me consider...'),
          thinkingDelta(' more thoughts.'),
          textDelta('Final answer.'),
        ],
        finalMessage: makeFinalMessage({
          content: [
            { type: 'thinking', thinking: 'Let me consider... more thoughts.', signature: 'sig' } as never,
            { type: 'text', text: 'Final answer.', citations: null },
          ],
        }),
      },
    ]);

    const svc = makeService(anthropic);
    await svc.startTurn({
      channelId,
      callerId: 'user_1',
      userInput: { text: 'hi' },
      userMessageId: userMsg.id,
    });

    const msgs = channelService.getConversationMessages(channelId);
    const thinkingMsgs = msgs.filter(
      (m) => m.role === 'system' && m.metadata && 'operatorThinking' in m.metadata,
    );
    expect(thinkingMsgs).toHaveLength(1);
    expect(thinkingMsgs[0].content).toBe('Let me consider... more thoughts.');
  });

  it('exceeding max tool calls per turn fails the turn', async () => {
    const { channelId } = seedChannelAndWorkflow();
    const db = getDb();
    const channelService = new ChannelService(db);
    const userMsg = channelService.addConversationMessage(channelId, 'user', 'hi');

    // Build N rounds, each returning a tool_use block — exceeds the cap.
    const buildRound = (i: number): FakeRound => ({
      events: [],
      finalMessage: makeFinalMessage({
        content: [
          { type: 'tool_use', id: `tu_${i}`, name: 'unknown_tool', input: {} } as never,
        ],
        stop_reason: 'tool_use',
      }),
    });
    const rounds: FakeRound[] = [];
    for (let i = 0; i < 30; i++) rounds.push(buildRound(i));
    const anthropic = makeFakeAnthropic(rounds);

    // Make a service with a small cap.
    const channelServiceForSvc = new ChannelService(db);
    const workflowService = new WorkflowService(db);
    const operatorAgents = new OperatorAgentService({ db, ids });
    const phaseMachine = new OperatorPhaseMachine({ db, channelService: channelServiceForSvc });
    const contextBuilder = new OperatorContextBuilder({
      workflowService,
      workflowRunService: new WorkflowRunService(db),
      runEventsStore: new WorkflowRunEventsStore(db),
      activeGoalService: { get: () => null },
    });
    const toolRegistry = new OperatorToolRegistry({} as never);
    const svc = new OperatorService({
      db,
      operatorAgents,
      phaseMachine,
      contextBuilder,
      toolRegistry,
      channelService: channelServiceForSvc,
      channelPermission: () => null,
      workflowService,
      anthropic,
      maxToolCallsPerTurn: 3,
      clock: () => 1_700_000_000_000,
    });

    const result = await svc.startTurn({
      channelId,
      callerId: 'user_1',
      userInput: { text: 'hi' },
      userMessageId: userMsg.id,
    });
    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/exceeded max tool calls per turn/);
  });

  it('dispatches tool_use blocks and continues the loop', async () => {
    const { channelId } = seedChannelAndWorkflow();
    const db = getDb();
    const channelService = new ChannelService(db);
    const userMsg = channelService.addConversationMessage(channelId, 'user', 'hi');

    const dispatchedNames: string[] = [];
    const toolRegistry = {
      list: () => [],
      dispatchAnthropicToolUse: vi.fn(async (block: { id: string; name: string }) => {
        dispatchedNames.push(block.name);
        return { toolUseId: block.id, result: { ok: true as const, result: { ack: block.name } } };
      }),
    } as unknown as OperatorToolRegistry;

    const anthropic = makeFakeAnthropic([
      {
        events: [],
        finalMessage: makeFinalMessage({
          content: [
            { type: 'tool_use', id: 'tu_a', name: 'graph_inspect', input: {} } as never,
          ],
          stop_reason: 'tool_use',
        }),
      },
      {
        events: [textDelta('Done.')],
        finalMessage: makeFinalMessage({
          content: [{ type: 'text', text: 'Done.', citations: null }],
        }),
      },
    ]);

    const channelServiceForSvc = new ChannelService(db);
    const workflowService = new WorkflowService(db);
    const operatorAgents = new OperatorAgentService({ db, ids });
    const phaseMachine = new OperatorPhaseMachine({ db, channelService: channelServiceForSvc });
    const contextBuilder = new OperatorContextBuilder({
      workflowService,
      workflowRunService: new WorkflowRunService(db),
      runEventsStore: new WorkflowRunEventsStore(db),
      activeGoalService: { get: () => null },
    });
    const svc = new OperatorService({
      db,
      operatorAgents,
      phaseMachine,
      contextBuilder,
      toolRegistry,
      channelService: channelServiceForSvc,
      channelPermission: () => null,
      workflowService,
      anthropic,
      clock: () => 1_700_000_000_000,
    });

    const result = await svc.startTurn({
      channelId,
      callerId: 'user_1',
      userInput: { text: 'hi' },
      userMessageId: userMsg.id,
    });

    expect(result.status).toBe('completed');
    expect(dispatchedNames).toEqual(['graph_inspect']);
    const turn = db.select().from(operatorTurns).where(eq(operatorTurns.id, result.turnId)).all()[0];
    expect(turn.toolCallCount).toBe(1);
  });
});

describe('OperatorService.resumeTurnAfterApproval', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });

  afterEach(() => {
    closeDb();
  });

  it('approved: applies the patch with approvalId linkage and posts a system message', async () => {
    const { OperatorApprovalService } = await import('./approvalService.js');
    const { WorkflowPatchService } = await import('../workflow/patchService.js');
    const { workflowAuditLog, operatorApprovals, agentWorkflows } = await import('../db/schema.js');

    const { channelId, workflowId } = seedChannelAndWorkflow();
    const db = getDb();
    const channelService = new ChannelService(db);
    const approvalService = new OperatorApprovalService(db);
    const workflowService = new WorkflowService(db);
    const patchService = new WorkflowPatchService(db, workflowService);

    // Workflow needs at least one trigger to satisfy the post-patch validator.
    db.update(agentWorkflows)
      .set({
        definition: JSON.stringify({
          nodes: [
            { id: 'trig', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
          ],
          edges: [],
        }),
      })
      .where(eq(agentWorkflows.id, workflowId))
      .run();

    const turnId = ids.operatorTurn();
    const operatorAgents = new OperatorAgentService({ db, ids });
    const op = operatorAgents.ensureForChannel(channelId, workflowId);
    db.insert(operatorTurns).values({
      id: turnId,
      operatorId: op.id,
      channelId,
      userMessageId: ids.msg(),
      phase: 'awaiting_approval',
      status: 'completed',
      startedAt: 1,
    }).run();

    // Additive patch — adds a new node. (Even though the M6 flow only routes
    // destructive patches through approval, the approve path itself is
    // patch-shape-agnostic; using an additive patch sidesteps the
    // "must keep a trigger" invariant.)
    const newNode = {
      id: 'http_added',
      type: 'http' as const,
      position: { x: 100, y: 0 },
      data: { method: 'GET', url: 'https://example.com' },
    };
    const approvalId = ids.operatorApproval();
    db.insert(operatorApprovals).values({
      id: approvalId,
      turnId,
      channelId,
      workflowId,
      baseVersion: 1,
      patchJson: JSON.stringify({
        baseVersion: 1,
        ops: [{ kind: 'add_node', node: newNode }],
      }),
      diffSummary: 'add http node',
      cardMessageId: ids.msg(),
      status: 'approved',
      approvedBy: 'user_alice',
      createdAt: Date.now(),
      resolvedAt: Date.now(),
      expiresAt: Date.now() + 1_000_000,
    }).run();

    // Construct service with the M6 deps.
    const phaseMachine = new OperatorPhaseMachine({ db, channelService });
    const contextBuilder = new OperatorContextBuilder({
      workflowService,
      workflowRunService: new WorkflowRunService(db),
      runEventsStore: new WorkflowRunEventsStore(db),
      activeGoalService: { get: () => null },
    });
    const toolRegistry = new OperatorToolRegistry({} as never);
    const svc = new OperatorService({
      db,
      operatorAgents,
      phaseMachine,
      contextBuilder,
      toolRegistry,
      channelService,
      channelPermission: () => null,
      workflowService,
      anthropic: makeFakeAnthropic([]),
      approvalService,
      patchService,
      clock: () => 1_700_000_000_000,
    });

    await svc.resumeTurnAfterApproval(approvalId);

    // Workflow version should have advanced.
    const wfRow = db.select().from(agentWorkflows).where(eq(agentWorkflows.id, workflowId)).all()[0];
    expect(wfRow.version).toBe(2);

    // Audit log row carries approvalId linkage.
    const auditRows = db.select().from(workflowAuditLog).all();
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0].approvalId).toBe(approvalId);

    // System message announcing the outcome.
    const msgs = channelService.getConversationMessages(channelId);
    const sys = msgs.filter((m) => m.role === 'system' && m.content.toLowerCase().includes('approved'));
    expect(sys.length).toBeGreaterThanOrEqual(1);
  });

  it('rejected: posts a system message announcing rejection (no patch applied)', async () => {
    const { OperatorApprovalService } = await import('./approvalService.js');
    const { WorkflowPatchService } = await import('../workflow/patchService.js');
    const { agentWorkflows, operatorApprovals } = await import('../db/schema.js');

    const { channelId, workflowId } = seedChannelAndWorkflow();
    const db = getDb();
    const channelService = new ChannelService(db);
    const approvalService = new OperatorApprovalService(db);
    const workflowService = new WorkflowService(db);
    const patchService = new WorkflowPatchService(db, workflowService);

    const turnId = ids.operatorTurn();
    const operatorAgents = new OperatorAgentService({ db, ids });
    const op = operatorAgents.ensureForChannel(channelId, workflowId);
    db.insert(operatorTurns).values({
      id: turnId,
      operatorId: op.id,
      channelId,
      userMessageId: ids.msg(),
      phase: 'awaiting_approval',
      status: 'completed',
      startedAt: 1,
    }).run();

    const approvalId = ids.operatorApproval();
    db.insert(operatorApprovals).values({
      id: approvalId,
      turnId,
      channelId,
      workflowId,
      baseVersion: 1,
      patchJson: JSON.stringify({ baseVersion: 1, ops: [] }),
      diffSummary: 'noop',
      cardMessageId: ids.msg(),
      status: 'rejected',
      approvedBy: 'user_bob',
      createdAt: Date.now(),
      resolvedAt: Date.now(),
      expiresAt: Date.now() + 1_000_000,
    }).run();

    const phaseMachine = new OperatorPhaseMachine({ db, channelService });
    const contextBuilder = new OperatorContextBuilder({
      workflowService,
      workflowRunService: new WorkflowRunService(db),
      runEventsStore: new WorkflowRunEventsStore(db),
      activeGoalService: { get: () => null },
    });
    const toolRegistry = new OperatorToolRegistry({} as never);
    const svc = new OperatorService({
      db,
      operatorAgents,
      phaseMachine,
      contextBuilder,
      toolRegistry,
      channelService,
      channelPermission: () => null,
      workflowService,
      anthropic: makeFakeAnthropic([]),
      approvalService,
      patchService,
      clock: () => 1_700_000_000_000,
    });

    await svc.resumeTurnAfterApproval(approvalId);

    // Workflow version unchanged.
    const wfRow = db.select().from(agentWorkflows).where(eq(agentWorkflows.id, workflowId)).all()[0];
    expect(wfRow.version).toBe(1);

    const msgs = channelService.getConversationMessages(channelId);
    const sys = msgs.filter((m) => m.role === 'system' && m.content.toLowerCase().includes('reject'));
    expect(sys.length).toBeGreaterThanOrEqual(1);
  });

  it('throws when approvalService is not wired', async () => {
    const { channelId } = seedChannelAndWorkflow();
    const db = getDb();
    const channelService = new ChannelService(db);
    const workflowService = new WorkflowService(db);
    const operatorAgents = new OperatorAgentService({ db, ids });
    const phaseMachine = new OperatorPhaseMachine({ db, channelService });
    const contextBuilder = new OperatorContextBuilder({
      workflowService,
      workflowRunService: new WorkflowRunService(db),
      runEventsStore: new WorkflowRunEventsStore(db),
      activeGoalService: { get: () => null },
    });
    const toolRegistry = new OperatorToolRegistry({} as never);
    const svc = new OperatorService({
      db,
      operatorAgents,
      phaseMachine,
      contextBuilder,
      toolRegistry,
      channelService,
      channelPermission: () => null,
      workflowService,
      anthropic: makeFakeAnthropic([]),
      clock: () => 1_700_000_000_000,
    });
    void channelId; // unused
    await expect(svc.resumeTurnAfterApproval('oap_missing')).rejects.toThrow(/approvalService not wired/);
  });
});

describe('OperatorService verify auto-inject (M6 D12)', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });

  afterEach(() => {
    closeDb();
  });

  /**
   * Build a full Operator service whose tool registry has a single
   * stub tool that, when invoked, applies a patch through the real
   * `WorkflowPatchService` and returns the standard
   * `{ ok: true, result: { status: 'applied', newVersion, auditId } }`
   * shape used by `propose_graph_patch` / `apply_graph_patch_safe`.
   *
   * `applyOps` is the patch op list to apply each time the model invokes
   * `propose_graph_patch_stub` — caller controls graph mutation precisely.
   */
  function setupVerifyHarness(args: {
    initialDef: { nodes: unknown[]; edges: unknown[] };
    rounds: { events?: Anthropic.RawMessageStreamEvent[]; finalMessage: Anthropic.Message }[];
    applyOpsByCall?: Array<unknown[]>;
  }) {
    const db = getDb();
    const channelService = new ChannelService(db);
    const workflowService = new WorkflowService(db);

    const channelId = ids.chatChannel();
    db.insert(chatChannels).values({
      id: channelId,
      serverId: 'srv_test',
      type: 'chat',
      name: 'T',
      createdAt: new Date(),
    }).run();
    const now = Date.now();
    db.insert(agentEntities).values({
      id: channelId,
      serverId: 'srv_test',
      name: 'A',
      runtime: 'peonbot',
      autoStartTasks: true,
      undeletable: false,
      sortOrder: 0,
      createdAt: now,
      updatedAt: now,
    }).run();
    const workflowId = ids.workflow();
    db.insert(agentWorkflows).values({
      id: workflowId,
      agentId: channelId,
      version: 1,
      definition: JSON.stringify(args.initialDef),
      createdAt: now,
      updatedAt: now,
    }).run();

    // Real WorkflowPatchService backing the stub tool.
    const patchService = new WorkflowPatchService(db, workflowService);

    let applyCallCount = 0;
    const dispatchedNames: string[] = [];
    const validateSpy = vi.spyOn(workflowService, 'validate');

    const toolRegistry = {
      list: () => [],
      dispatchAnthropicToolUse: vi.fn(async (block: { id: string; name: string; input: unknown }) => {
        dispatchedNames.push(block.name);
        if (block.name === 'propose_graph_patch_stub') {
          const ops = args.applyOpsByCall?.[applyCallCount] ?? [];
          applyCallCount++;
          try {
            const wf = workflowService.getById(workflowId);
            const result = patchService.apply({
              workflowId,
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              patch: { baseVersion: wf!.version, ops: ops as any },
              actorKind: 'operator',
              actorId: 'op_test',
            });
            return {
              toolUseId: block.id,
              result: {
                ok: true as const,
                result: { status: 'applied', newVersion: result.newVersion, auditId: result.auditId },
              },
            };
          } catch (err) {
            return {
              toolUseId: block.id,
              result: {
                ok: true as const,
                result: { status: 'validation_error', error: (err as Error).message },
              },
            };
          }
        }
        return { toolUseId: block.id, result: { ok: true as const, result: { ack: block.name } } };
      }),
    } as unknown as OperatorToolRegistry;

    const operatorAgents = new OperatorAgentService({ db, ids });
    const phaseMachine = new OperatorPhaseMachine({ db, channelService });
    const contextBuilder = new OperatorContextBuilder({
      workflowService,
      workflowRunService: new WorkflowRunService(db),
      runEventsStore: new WorkflowRunEventsStore(db),
      activeGoalService: { get: () => null },
    });

    const anthropic = makeFakeAnthropic(args.rounds.map((r) => ({ events: r.events ?? [], finalMessage: r.finalMessage })));

    const svc = new OperatorService({
      db,
      operatorAgents,
      phaseMachine,
      contextBuilder,
      toolRegistry,
      channelService,
      channelPermission: () => null,
      workflowService,
      anthropic,
      clock: () => 1_700_000_000_000,
    });

    return { svc, channelId, workflowId, dispatchedNames, validateSpy };
  }

  function makeApplyToolUse(toolUseId: string): Anthropic.Message {
    return makeFinalMessage({
      content: [
        {
          type: 'tool_use',
          id: toolUseId,
          name: 'propose_graph_patch_stub',
          input: {},
        } as never,
      ],
      stop_reason: 'tool_use',
    });
  }

  it('after a successful patch, framework auto-invokes graph_validate before yielding control', async () => {
    const initialDef = {
      nodes: [{ id: 'trig', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } }],
      edges: [],
    };
    const newNode = {
      id: 'http_added',
      type: 'http',
      position: { x: 100, y: 0 },
      data: { method: 'GET', url: 'https://example.com' },
    };
    const { svc, channelId, dispatchedNames, validateSpy } = setupVerifyHarness({
      initialDef,
      applyOpsByCall: [[{ kind: 'add_node', node: newNode }]],
      rounds: [
        { finalMessage: makeApplyToolUse('tu_apply_1') },
        {
          events: [textDelta('Done.')],
          finalMessage: makeFinalMessage({
            content: [{ type: 'text', text: 'Done.', citations: null }],
          }),
        },
      ],
    });
    const channelService = new ChannelService(getDb());
    const userMsg = channelService.addConversationMessage(channelId, 'user', 'add it');

    const result = await svc.startTurn({
      channelId,
      callerId: 'user_1',
      userInput: { text: 'add it' },
      userMessageId: userMsg.id,
    });

    expect(result.status).toBe('completed');
    expect(dispatchedNames).toEqual(['propose_graph_patch_stub']);
    // The patch service applies, AND the verify auto-inject calls validate
    // a second time. So validate is called >= 2 times (once inside apply,
    // once by the verify auto-inject). The verify call is what we care about.
    expect(validateSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('on validation success, advances through verify → execute → report → completed', async () => {
    const initialDef = {
      nodes: [{ id: 'trig', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } }],
      edges: [],
    };
    const newNode = {
      id: 'http_added',
      type: 'http',
      position: { x: 100, y: 0 },
      data: { method: 'GET', url: 'https://example.com' },
    };
    const { svc, channelId } = setupVerifyHarness({
      initialDef,
      applyOpsByCall: [[{ kind: 'add_node', node: newNode }]],
      rounds: [
        { finalMessage: makeApplyToolUse('tu_apply_ok') },
        {
          events: [textDelta('Verified, all good.')],
          finalMessage: makeFinalMessage({
            content: [{ type: 'text', text: 'Verified, all good.', citations: null }],
          }),
        },
      ],
    });
    const channelService = new ChannelService(getDb());
    const userMsg = channelService.addConversationMessage(channelId, 'user', 'add it');

    const result = await svc.startTurn({
      channelId,
      callerId: 'user_1',
      userInput: { text: 'add it' },
      userMessageId: userMsg.id,
    });
    expect(result.status).toBe('completed');

    // Phase headers posted by the phase machine include Verifying… because
    // the verify auto-inject transitioned execute → verify → execute around
    // the patch application.
    const msgs = channelService.getConversationMessages(channelId);
    const phaseHeaders = msgs.filter((m) => m.role === 'system').map((m) => m.content);
    expect(phaseHeaders).toContain('▸ Verifying…');
    expect(phaseHeaders).toContain('▸ Reporting…');
  });

  it('on validation failure, fails the turn after MAX_VERIFY_ITERATIONS attempts', async () => {
    // Initial workflow has only a trigger. Each "patch" the model proposes
    // ADDS a router node with no outgoing edges, which is invalid (router
    // requires >= 2 outgoing edges per WorkflowService.validate). This
    // means `apply` itself will reject — the patch never lands and verify
    // won't fire. We need a different invalid-state path.
    //
    // Instead: the model adds a NEW trigger node with the same kind on
    // every iteration. The added node passes apply-time validation
    // (multiple triggers are legal), so the patch lands. To force the
    // verify path to keep failing, we override the validate call count in
    // the harness… but that changes the semantics.
    //
    // The simpler harness: stub validate to always throw. We do this by
    // spying on workflowService.validate AFTER the harness is built.
    const initialDef = {
      nodes: [{ id: 'trig', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } }],
      edges: [],
    };
    const fakeNode = (i: number) => ({
      id: `http_add_${i}`,
      type: 'http',
      position: { x: 100, y: 0 },
      data: { method: 'GET', url: 'https://example.com' },
    });
    const { svc, channelId, validateSpy } = setupVerifyHarness({
      initialDef,
      applyOpsByCall: [
        [{ kind: 'add_node', node: fakeNode(1) }],
        [{ kind: 'add_node', node: fakeNode(2) }],
        [{ kind: 'add_node', node: fakeNode(3) }],
        [{ kind: 'add_node', node: fakeNode(4) }],
        [{ kind: 'add_node', node: fakeNode(5) }],
      ],
      rounds: [
        { finalMessage: makeApplyToolUse('tu_1') },
        { finalMessage: makeApplyToolUse('tu_2') },
        { finalMessage: makeApplyToolUse('tu_3') },
        { finalMessage: makeApplyToolUse('tu_4') },
        { finalMessage: makeApplyToolUse('tu_5') },
      ],
    });

    // Override validate so apply succeeds (validate inside apply is called
    // before the verify path; we want apply to succeed but verify to fail).
    // Strategy: validate is called twice per applied patch — once inside
    // patchService.apply, once by runVerifyValidation. We let the first
    // call (apply-time) pass and force the second call (verify-time) to
    // throw a WorkflowValidationError.
    let count = 0;
    validateSpy.mockImplementation(() => {
      count++;
      if (count % 2 === 0) {
        throw new WorkflowValidationError('synthetic verify failure');
      }
    });

    const channelService = new ChannelService(getDb());
    const userMsg = channelService.addConversationMessage(channelId, 'user', 'add it');

    const result = await svc.startTurn({
      channelId,
      callerId: 'user_1',
      userInput: { text: 'add it' },
      userMessageId: userMsg.id,
    });

    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/verify_loop_exceeded/);

    const turn = getDb().select().from(operatorTurns).where(eq(operatorTurns.id, result.turnId)).all()[0];
    expect(turn.phase).toBe('failed');
    expect(turn.error).toMatch(/verify_loop_exceeded/);
  });

  it('does not invoke verify when no patch is applied this round', async () => {
    const initialDef = {
      nodes: [{ id: 'trig', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } }],
      edges: [],
    };
    const { svc, channelId, validateSpy } = setupVerifyHarness({
      initialDef,
      rounds: [
        {
          events: [textDelta('Hi')],
          finalMessage: makeFinalMessage({ content: [{ type: 'text', text: 'Hi', citations: null }] }),
        },
      ],
    });
    const channelService = new ChannelService(getDb());
    const userMsg = channelService.addConversationMessage(channelId, 'user', 'hi');

    const result = await svc.startTurn({
      channelId,
      callerId: 'user_1',
      userInput: { text: 'hi' },
      userMessageId: userMsg.id,
    });
    expect(result.status).toBe('completed');
    // No verify auto-inject means no Verifying… header.
    const msgs = channelService.getConversationMessages(channelId);
    const phaseHeaders = msgs.filter((m) => m.role === 'system').map((m) => m.content);
    expect(phaseHeaders).not.toContain('▸ Verifying…');
    // validate should NOT have been called because no patch was applied.
    expect(validateSpy).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------ */
/* M8 D17: plan-phase + state-mutation guard                          */
/* ------------------------------------------------------------------ */

describe('OperatorService plan-phase guard (M8 D17)', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });
  afterEach(() => {
    closeDb();
  });

  /**
   * Build an OperatorService wired with the real `set_plan` tool and a
   * minimal in-memory `OperatorPlanService` + turn accessor. The service's
   * tool registry exposes both `set_plan` (so the model can clear the gate)
   * and a stub `propose_graph_patch` (state-mutating) tool whose dispatch we
   * never expect to run when the guard fires — the guard short-circuits
   * before authorize/execute.
   */
  function makeServiceWithPlanTools(anthropic: Anthropic) {
    const db = getDb();
    const channelService = new ChannelService(db);
    const workflowService = new WorkflowService(db);
    const operatorAgents = new OperatorAgentService({ db, ids });
    const phaseMachine = new OperatorPhaseMachine({ db, channelService });
    const contextBuilder = new OperatorContextBuilder({
      workflowService,
      workflowRunService: new WorkflowRunService(db),
      runEventsStore: new WorkflowRunEventsStore(db),
      activeGoalService: { get: () => null },
    });

    // Wire the real plan service + a live turn-row accessor so set_plan can
    // persist a plan row and update the turn's planId.
    const plans = new OperatorPlanService(db, channelService);
    const turns = {
      get(turnId: string) {
        const row = db
          .select()
          .from(operatorTurns)
          .where(eq(operatorTurns.id, turnId))
          .all()[0];
        if (!row) return undefined;
        return { planId: row.planId ?? null, planMessageId: row.planMessageId ?? null };
      },
      update(turnId: string, patch: { planId?: string; planMessageId?: string }) {
        const set: Record<string, unknown> = {};
        if (patch.planId !== undefined) set.planId = patch.planId;
        if (patch.planMessageId !== undefined) set.planMessageId = patch.planMessageId;
        if (Object.keys(set).length === 0) return;
        db.update(operatorTurns).set(set).where(eq(operatorTurns.id, turnId)).run();
      },
    };

    const services = {
      workflowService,
      workflowRunService: new WorkflowRunService(db),
      runEventsStore: new WorkflowRunEventsStore(db),
      channelService,
      jobService: {} as never,
      hasChannelPermission: () => null,
      plans,
      turns,
    } as never;

    const toolRegistry = new OperatorToolRegistry(services);
    toolRegistry.register(setPlanTool);
    // Register a stub `propose_graph_patch` so the model can name it. The
    // M8 D17 guard fires BEFORE dispatch, so this stub's execute path is
    // never invoked when the guard activates.
    toolRegistry.register({
      definition: {
        name: 'propose_graph_patch',
        description: 'stub for plan-guard tests',
        input_schema: { type: 'object', properties: {} },
      },
      authorize: () => null,
      execute: async () => ({
        ok: true,
        result: { status: 'applied', newVersion: 2 },
      }),
    });

    return new OperatorService({
      db,
      operatorAgents,
      phaseMachine,
      contextBuilder,
      toolRegistry,
      channelService,
      channelPermission: () => null,
      workflowService,
      anthropic,
      clock: () => 1_700_000_000_000,
    });
  }

  it('non-trivial turn passes through ▸ Planning…, model calls set_plan, plan row persists', async () => {
    const { channelId } = seedChannelAndWorkflow();
    const db = getDb();
    const channelService = new ChannelService(db);
    // Mutation-keyword text → classified non-trivial → must enter `plan` phase.
    const userMsg = channelService.addConversationMessage(
      channelId,
      'user',
      'add a new http node',
    );

    const anthropic = makeFakeAnthropic([
      // Round 1: model calls set_plan to clear the gate.
      {
        events: [],
        finalMessage: makeFinalMessage({
          content: [
            {
              type: 'tool_use',
              id: 'tu_plan_1',
              name: 'set_plan',
              input: {
                goal: 'add http node',
                steps: [{ description: 'inspect graph' }, { description: 'propose patch' }],
              },
            } as never,
          ],
          stop_reason: 'tool_use',
        }),
      },
      // Round 2: model produces the final answer.
      {
        events: [textDelta('Plan pinned.')],
        finalMessage: makeFinalMessage({
          content: [{ type: 'text', text: 'Plan pinned.', citations: null }],
        }),
      },
    ]);

    const svc = makeServiceWithPlanTools(anthropic);
    const result = await svc.startTurn({
      channelId,
      callerId: 'user_1',
      userInput: { text: 'add a new http node' },
      userMessageId: userMsg.id,
    });
    expect(result.status).toBe('completed');

    // Phase headers must include ▸ Planning… (non-trivial detour).
    const msgs = channelService.getConversationMessages(channelId);
    const phaseHeaders = msgs
      .filter((m) => m.role === 'system')
      .map((m) => m.content);
    expect(phaseHeaders).toContain('▸ Planning…');
    expect(phaseHeaders).toContain('▸ Executing…');
    expect(phaseHeaders).toContain('▸ Reporting…');

    // The plan row exists and the turn row's planId is wired to it.
    const turnRow = db
      .select()
      .from(operatorTurns)
      .where(eq(operatorTurns.id, result.turnId))
      .all()[0];
    expect(turnRow.planId).toBeTruthy();
    expect(turnRow.planMessageId).toBeTruthy();
  });

  it('trivial turn skips ▸ Planning…, no plan row created', async () => {
    const { channelId } = seedChannelAndWorkflow();
    const db = getDb();
    const channelService = new ChannelService(db);
    // Short read-only question → trivial → must skip the `plan` phase.
    const userMsg = channelService.addConversationMessage(
      channelId,
      'user',
      'what time is it?',
    );

    const anthropic = makeFakeAnthropic([
      {
        events: [textDelta('Just text.')],
        finalMessage: makeFinalMessage({
          content: [{ type: 'text', text: 'Just text.', citations: null }],
        }),
      },
    ]);

    const svc = makeServiceWithPlanTools(anthropic);
    const result = await svc.startTurn({
      channelId,
      callerId: 'user_1',
      userInput: { text: 'what time is it?' },
      userMessageId: userMsg.id,
    });
    expect(result.status).toBe('completed');

    const msgs = channelService.getConversationMessages(channelId);
    const phaseHeaders = msgs
      .filter((m) => m.role === 'system')
      .map((m) => m.content);
    expect(phaseHeaders).not.toContain('▸ Planning…');

    // No plan row should have been created for this turn.
    const turnRow = db
      .select()
      .from(operatorTurns)
      .where(eq(operatorTurns.id, result.turnId))
      .all()[0];
    expect(turnRow.planId).toBeNull();
    expect(turnRow.planMessageId).toBeNull();
  });

  it('aborts with plan_required_before_state_mutation when model calls propose_graph_patch before set_plan', async () => {
    const { channelId } = seedChannelAndWorkflow();
    const db = getDb();
    const channelService = new ChannelService(db);
    const userMsg = channelService.addConversationMessage(
      channelId,
      'user',
      'add a new http node please',
    );

    const anthropic = makeFakeAnthropic([
      // Model immediately reaches for the state-mutating tool — without ever
      // calling set_plan first.
      {
        events: [],
        finalMessage: makeFinalMessage({
          content: [
            {
              type: 'tool_use',
              id: 'tu_mut_1',
              name: 'propose_graph_patch',
              input: {},
            } as never,
          ],
          stop_reason: 'tool_use',
        }),
      },
    ]);

    const svc = makeServiceWithPlanTools(anthropic);
    const result = await svc.startTurn({
      channelId,
      callerId: 'user_1',
      userInput: { text: 'add a new http node please' },
      userMessageId: userMsg.id,
    });

    expect(result.status).toBe('failed');
    expect(result.error).toBe('plan_required_before_state_mutation');

    const turnRow = db
      .select()
      .from(operatorTurns)
      .where(eq(operatorTurns.id, result.turnId))
      .all()[0];
    expect(turnRow.status).toBe('failed');
    expect(turnRow.error).toBe('plan_required_before_state_mutation');
    expect(turnRow.planId).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* M8 D15: ask_user suspension + resumeTurn (Task 13)                 */
/* ------------------------------------------------------------------ */

describe('OperatorService ask_user suspension + resumeTurn (M8 D15)', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });
  afterEach(() => {
    closeDb();
  });

  /**
   * Variant of {@link makeFakeAnthropic} that exposes the abort signal
   * passed by the streaming loop so tests can assert the loop aborted the
   * in-flight stream when `ask_user` suspended the turn. Also captures the
   * messages array of each call so the resume test can introspect the
   * synthesized tool_result block.
   */
  function makeFakeAnthropicWithCapture(rounds: FakeRound[]): {
    anthropic: Anthropic;
    signals: AbortSignal[];
    calls: Array<{ messages: Anthropic.MessageParam[] }>;
  } {
    const signals: AbortSignal[] = [];
    const calls: Array<{ messages: Anthropic.MessageParam[] }> = [];
    let i = 0;
    const messages = {
      stream: (
        params: Anthropic.MessageStreamParams,
        options?: { signal?: AbortSignal },
      ) => {
        if (options?.signal) signals.push(options.signal);
        calls.push({ messages: params.messages as Anthropic.MessageParam[] });
        const round = rounds[i++];
        if (!round) throw new Error('FakeAnthropic: ran out of rounds');
        let yielded = false;
        const iterable: AsyncIterable<Anthropic.RawMessageStreamEvent> = {
          [Symbol.asyncIterator]: () => {
            let idx = 0;
            return {
              next: async () => {
                if (idx < round.events.length) {
                  return { value: round.events[idx++], done: false };
                }
                yielded = true;
                return { value: undefined as never, done: true };
              },
            };
          },
        };
        return Object.assign(iterable, {
          finalMessage: async () => {
            if (!yielded) {
              for await (const _ev of iterable) {
                void _ev;
              }
            }
            return round.finalMessage;
          },
        });
      },
    } as unknown as Anthropic['messages'];
    return { anthropic: { messages } as Anthropic, signals, calls };
  }

  /**
   * Build an OperatorService wired with the real `ask_user` tool + a real
   * {@link OperatorQuestionService} backed by the in-memory DB. The tool
   * registry exposes only `ask_user`; the model is expected to call it once
   * and the streaming loop must suspend the turn instead of looping a
   * second time.
   */
  async function makeServiceWithAskUserTool(anthropic: Anthropic) {
    const { askUserTool } = await import('./tools/askUser.js');
    const { OperatorQuestionService } = await import('./OperatorQuestionService.js');

    const db = getDb();
    const channelService = new ChannelService(db);
    const workflowService = new WorkflowService(db);
    const operatorAgents = new OperatorAgentService({ db, ids });
    const phaseMachine = new OperatorPhaseMachine({ db, channelService });
    const contextBuilder = new OperatorContextBuilder({
      workflowService,
      workflowRunService: new WorkflowRunService(db),
      runEventsStore: new WorkflowRunEventsStore(db),
      activeGoalService: { get: () => null },
    });
    const questionService = new OperatorQuestionService(db, channelService);

    const services = {
      workflowService,
      workflowRunService: new WorkflowRunService(db),
      runEventsStore: new WorkflowRunEventsStore(db),
      channelService,
      jobService: {} as never,
      hasChannelPermission: () => null,
      questions: questionService,
    } as never;
    const toolRegistry = new OperatorToolRegistry(services);
    toolRegistry.register(askUserTool);

    const svc = new OperatorService({
      db,
      operatorAgents,
      phaseMachine,
      contextBuilder,
      toolRegistry,
      channelService,
      channelPermission: () => null,
      workflowService,
      anthropic,
      clock: () => 1_700_000_000_000,
      questionService,
    });
    return { svc, questionService, phaseMachine, channelService, operatorAgents };
  }

  it('ask_user tool_use → stream aborted + pending_tool_use_id persisted', async () => {
    const { channelId } = seedChannelAndWorkflow();
    const db = getDb();
    const channelService = new ChannelService(db);
    const userMsg = channelService.addConversationMessage(channelId, 'user', 'hi');

    // Model emits one tool_use(ask_user) round; the loop must suspend
    // BEFORE attempting another Anthropic call. We seed only one round so
    // any second call would throw `FakeAnthropic: ran out of rounds`.
    const cap = makeFakeAnthropicWithCapture([
      {
        events: [],
        finalMessage: makeFinalMessage({
          content: [
            {
              type: 'tool_use',
              id: 'tu_ask_1',
              name: 'ask_user',
              input: { question: 'Which option?', options: ['A', 'B'] },
            } as never,
          ],
          stop_reason: 'tool_use',
        }),
      },
    ]);

    const { svc, questionService } = await makeServiceWithAskUserTool(cap.anthropic);

    const result = await svc.startTurn({
      channelId,
      callerId: 'user_1',
      userInput: { text: 'hi' },
      userMessageId: userMsg.id,
    });

    expect(result.status).toBe('suspended');
    expect(cap.signals.length).toBe(1);
    expect(cap.signals[0].aborted).toBe(true);

    const turnRow = db
      .select()
      .from(operatorTurns)
      .where(eq(operatorTurns.id, result.turnId))
      .all()[0];
    expect(turnRow.phase).toBe('awaiting_user');
    expect(turnRow.pendingToolUseId).toBe('tu_ask_1');
    // Lifecycle status MUST remain `running` — releaseTurnLock is not
    // called on the suspended path.
    expect(turnRow.status).toBe('running');

    // The question row was persisted and is in `pending` status.
    const question = questionService.findPendingOrAnsweredForTurn(result.turnId);
    expect(question).toBeDefined();
    expect(question?.status).toBe('pending');
    expect(question?.question).toBe('Which option?');
    expect(question?.options).toEqual(['A', 'B']);
  });

  it('resumeTurn re-enters loop with injected tool_result', async () => {
    const { channelId } = seedChannelAndWorkflow();
    const db = getDb();
    const channelService = new ChannelService(db);
    const userMsg = channelService.addConversationMessage(channelId, 'user', 'pick one');

    // Phase 1: drive the turn into awaiting_user via a real suspended call.
    // We reuse the same fixture as the previous test so the resume path
    // operates on a true production-shape suspended turn (turn row, pending
    // tool use id, question row, chat history all in lockstep).
    const suspendCap = makeFakeAnthropicWithCapture([
      {
        events: [],
        finalMessage: makeFinalMessage({
          content: [
            {
              type: 'tool_use',
              id: 'tu_X',
              name: 'ask_user',
              input: { question: 'Pick A or B', options: ['A', 'B'] },
            } as never,
          ],
          stop_reason: 'tool_use',
        }),
      },
    ]);
    const { svc: suspendSvc, questionService } = await makeServiceWithAskUserTool(
      suspendCap.anthropic,
    );
    const startResult = await suspendSvc.startTurn({
      channelId,
      callerId: 'user_1',
      userInput: { text: 'pick one' },
      userMessageId: userMsg.id,
    });
    expect(startResult.status).toBe('suspended');
    const turnId = startResult.turnId;

    // Answer the question so the operator_user_questions row transitions to
    // `answered` (mirrors what the HTTP endpoint will do). resumeTurn does
    // not require the row to be answered (it queries pending-or-answered),
    // but it's the realistic production-state ordering.
    const q = questionService.findPendingOrAnsweredForTurn(turnId)!;
    await questionService.answerQuestion(q.id, 'A', 'user_1');

    // Phase 2: build a fresh service+anthropic for the resume call so we
    // capture only the resume-time Anthropic invocation. The fake's
    // capture array records every messages[] passed in; we assert the
    // last call carries the synthesized tool_result block.
    const resumeCap = makeFakeAnthropicWithCapture([
      {
        events: [textDelta('You picked A.')],
        finalMessage: makeFinalMessage({
          content: [{ type: 'text', text: 'You picked A.', citations: null }],
          stop_reason: 'end_turn',
        }),
      },
    ]);
    const { svc: resumeSvc } = await makeServiceWithAskUserTool(resumeCap.anthropic);

    await resumeSvc.resumeTurn(turnId, { answer: 'A' });

    // Phase machine transitioned awaiting_user → execute (then → report →
    // completed on natural loop exit).
    const turnRow = db
      .select()
      .from(operatorTurns)
      .where(eq(operatorTurns.id, turnId))
      .all()[0];
    expect(turnRow.phase).toBe('completed');
    expect(turnRow.status).toBe('completed');
    expect(turnRow.pendingToolUseId).toBeNull();

    // The Anthropic call received a synthesized user message whose
    // content array contains a tool_result block paired with `tu_X` and
    // carrying the user's answer ("A").
    expect(resumeCap.calls.length).toBe(1);
    const lastCall = resumeCap.calls[0];
    const userMessages = lastCall.messages.filter((m) => m.role === 'user');
    const lastUser = userMessages[userMessages.length - 1];
    expect(Array.isArray(lastUser.content)).toBe(true);
    const toolResultBlock = (lastUser.content as Anthropic.ContentBlockParam[]).find(
      (b) => (b as Anthropic.ToolResultBlockParam).type === 'tool_result',
    ) as Anthropic.ToolResultBlockParam | undefined;
    expect(toolResultBlock).toBeDefined();
    expect(toolResultBlock!.tool_use_id).toBe('tu_X');
    expect(typeof toolResultBlock!.content).toBe('string');
    expect(toolResultBlock!.content as string).toContain('"A"');
  });

  it('resumeTurn on non-awaiting_user turn rejects', async () => {
    const { channelId } = seedChannelAndWorkflow();
    const db = getDb();
    const channelService = new ChannelService(db);

    // Drive a turn to `completed` via the happy path — phase will be
    // `completed`, not `awaiting_user`, so resumeTurn must reject.
    const userMsg = channelService.addConversationMessage(channelId, 'user', 'hi');
    const anthropic = makeFakeAnthropic([
      {
        events: [textDelta('Done.')],
        finalMessage: makeFinalMessage({
          content: [{ type: 'text', text: 'Done.', citations: null }],
        }),
      },
    ]);
    const { svc } = await makeServiceWithAskUserTool(anthropic);
    const r = await svc.startTurn({
      channelId,
      callerId: 'user_1',
      userInput: { text: 'hi' },
      userMessageId: userMsg.id,
    });
    expect(r.status).toBe('completed');

    // Now force the turn row's phase back to `execute` so we exercise the
    // "not awaiting_user" precondition (rather than the "phase=completed"
    // branch which is also a non-awaiting_user state — either is valid
    // per the spec).
    db.update(operatorTurns)
      .set({ phase: 'execute' })
      .where(eq(operatorTurns.id, r.turnId))
      .run();

    await expect(svc.resumeTurn(r.turnId, { answer: 'X' })).rejects.toThrow(
      /awaiting_user/,
    );
  });
});

/* ------------------------------------------------------------------ */
/* M8 D15: ask_user suspension + resumeTurn                           */
/* ------------------------------------------------------------------ */

describe('OperatorService ask_user suspension (M8 D15)', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });
  afterEach(() => {
    closeDb();
  });

  /**
   * Stream-recording fake Anthropic. Captures each round's `stream` params and
   * the `AbortSignal` passed in `requestOptions`, so tests can assert that the
   * suspension path aborted the in-flight handle and that {@link resumeTurn}
   * re-entered the loop with the synthesized `tool_result` block.
   *
   * Behaves identically to {@link makeFakeAnthropic} for iterator and
   * `finalMessage()` surfaces — only the bookkeeping side is added.
   */
  interface RecordedCall {
    params: Anthropic.MessageStreamParams;
    signal: AbortSignal | undefined;
  }
  function makeRecordingFakeAnthropic(rounds: FakeRound[]): {
    anthropic: Anthropic;
    calls: RecordedCall[];
  } {
    const calls: RecordedCall[] = [];
    let i = 0;
    const messages = {
      stream: (
        params: Anthropic.MessageStreamParams,
        opts?: { signal?: AbortSignal },
      ) => {
        calls.push({ params, signal: opts?.signal });
        const round = rounds[i++];
        if (!round) throw new Error('RecordingFakeAnthropic: ran out of rounds');
        let yielded = false;
        const iterable: AsyncIterable<Anthropic.RawMessageStreamEvent> = {
          [Symbol.asyncIterator]: () => {
            let idx = 0;
            return {
              next: async () => {
                if (idx < round.events.length) {
                  return { value: round.events[idx++], done: false };
                }
                yielded = true;
                return { value: undefined as never, done: true };
              },
            };
          },
        };
        return Object.assign(iterable, {
          finalMessage: async () => {
            if (!yielded) {
              for await (const _ev of iterable) {
                void _ev;
              }
            }
            return round.finalMessage;
          },
        });
      },
    } as unknown as Anthropic['messages'];
    return { anthropic: { messages } as Anthropic, calls };
  }

  /**
   * Build an OperatorService whose tool registry intercepts `ask_user` by
   * calling the **real** {@link OperatorQuestionService.createQuestion} (so a
   * real question row + question_card message land in the DB), then returns
   * the `{ status: 'awaiting_user', questionId }` sentinel. Other tools fall
   * through to a generic ack.
   */
  async function makeServiceWithAskUser(args: { anthropic: Anthropic }) {
    const { OperatorQuestionService } = await import('./OperatorQuestionService.js');
    const db = getDb();
    const channelService = new ChannelService(db);
    const workflowService = new WorkflowService(db);
    const operatorAgents = new OperatorAgentService({ db, ids });
    const phaseMachine = new OperatorPhaseMachine({ db, channelService });
    const contextBuilder = new OperatorContextBuilder({
      workflowService,
      workflowRunService: new WorkflowRunService(db),
      runEventsStore: new WorkflowRunEventsStore(db),
      activeGoalService: { get: () => null },
    });
    const questionService = new OperatorQuestionService(db, channelService);
    const dispatchedNames: string[] = [];
    const toolRegistry = {
      list: () => [],
      dispatchAnthropicToolUse: vi.fn(async (
        block: { id: string; name: string; input: unknown },
        ctx: { channelId: string; turnId: string },
      ) => {
        dispatchedNames.push(block.name);
        if (block.name === 'ask_user') {
          const input = (block.input ?? {}) as {
            question?: string;
            options?: string[];
            multiselect?: boolean;
            blocking?: boolean;
          };
          const q = await questionService.createQuestion({
            turnId: ctx.turnId,
            channelId: ctx.channelId,
            question: input.question ?? 'unspecified',
            options: input.options,
            multiselect: input.multiselect ?? false,
            blocking: input.blocking ?? true,
          });
          return {
            toolUseId: block.id,
            result: {
              ok: true as const,
              result: { status: 'awaiting_user' as const, questionId: q.id },
            },
          };
        }
        return {
          toolUseId: block.id,
          result: { ok: true as const, result: { ack: block.name } },
        };
      }),
    } as unknown as OperatorToolRegistry;

    const svc = new OperatorService({
      db,
      operatorAgents,
      phaseMachine,
      contextBuilder,
      toolRegistry,
      channelService,
      channelPermission: () => null,
      workflowService,
      anthropic: args.anthropic,
      questionService,
      clock: () => 1_700_000_000_000,
    });
    return { svc, questionService, dispatchedNames, channelService };
  }

  it('ask_user tool_use suspends the turn: persists pending_tool_use_id, aborts stream, returns suspended', async () => {
    const { channelId } = seedChannelAndWorkflow();
    const db = getDb();
    const channelService = new ChannelService(db);
    const userMsg = channelService.addConversationMessage(channelId, 'user', 'hi');

    const { anthropic, calls } = makeRecordingFakeAnthropic([
      // Model invokes ask_user immediately. The streaming loop must suspend
      // before issuing a second Anthropic call.
      {
        events: [],
        finalMessage: makeFinalMessage({
          content: [
            {
              type: 'tool_use',
              id: 'tu_ask_user_1',
              name: 'ask_user',
              input: { question: 'pick A or B', options: ['A', 'B'] },
            } as never,
          ],
          stop_reason: 'tool_use',
        }),
      },
    ]);

    // Spy on AbortController so we can assert the streaming-loop aborted the
    // in-flight stream when the awaiting_user sentinel landed. The fake
    // doesn't observe the signal directly, but the spy fires regardless.
    const abortSpy = vi.spyOn(AbortController.prototype, 'abort');

    const { svc } = await makeServiceWithAskUser({ anthropic });
    const result = await svc.startTurn({
      channelId,
      callerId: 'user_1',
      userInput: { text: 'hi' },
      userMessageId: userMsg.id,
    });

    expect(result.status).toBe('suspended');
    expect(result.turnId).toBeTruthy();

    // Phase machine persisted `awaiting_user` + pending_tool_use_id.
    const turnRow = db
      .select()
      .from(operatorTurns)
      .where(eq(operatorTurns.id, result.turnId))
      .all()[0];
    expect(turnRow.phase).toBe('awaiting_user');
    expect(turnRow.pendingToolUseId).toBe('tu_ask_user_1');
    // Lifecycle status stays `running` — the lock is held until resume /
    // expire, so a concurrent turn can't start.
    expect(turnRow.status).toBe('running');

    // The AbortController for the in-flight stream was aborted.
    expect(abortSpy).toHaveBeenCalled();

    // Only ONE Anthropic call was made — the loop short-circuited after
    // dispatching ask_user, instead of looping into a second round.
    expect(calls).toHaveLength(1);

    abortSpy.mockRestore();
  });

  it('resumeTurn re-enters streaming loop with synthesized tool_result block carrying the answer', async () => {
    const { channelId } = seedChannelAndWorkflow();
    const db = getDb();
    const channelService = new ChannelService(db);
    const userMsg = channelService.addConversationMessage(channelId, 'user', 'hi');

    const { anthropic, calls } = makeRecordingFakeAnthropic([
      // Round 1 (initial turn): model invokes ask_user.
      {
        events: [],
        finalMessage: makeFinalMessage({
          content: [
            {
              type: 'tool_use',
              id: 'tu_ask_user_resume',
              name: 'ask_user',
              input: { question: 'which color?', options: ['red', 'blue'] },
            } as never,
          ],
          stop_reason: 'tool_use',
        }),
      },
      // Round 2 (after resume): model produces final answer.
      {
        events: [textDelta('Got it — red.')],
        finalMessage: makeFinalMessage({
          content: [{ type: 'text', text: 'Got it — red.', citations: null }],
        }),
      },
    ]);

    const { svc } = await makeServiceWithAskUser({ anthropic });

    const startResult = await svc.startTurn({
      channelId,
      callerId: 'user_1',
      userInput: { text: 'hi' },
      userMessageId: userMsg.id,
    });
    expect(startResult.status).toBe('suspended');

    // Now resume with an answer. The streaming loop must re-enter with a
    // user-role message whose content has a tool_result block bound to the
    // suspended tool_use_id and carrying the JSON-encoded answer.
    await svc.resumeTurn(startResult.turnId, { answer: 'red' });

    // Two Anthropic calls total: the initial pre-suspension call + the
    // resume call.
    expect(calls).toHaveLength(2);
    const resumeCall = calls[1];
    const resumeMessages = resumeCall.params.messages;
    // Last message is the synthesized user-with-tool_result.
    const lastMsg = resumeMessages[resumeMessages.length - 1];
    expect(lastMsg.role).toBe('user');
    const lastContent = lastMsg.content as Anthropic.ContentBlockParam[];
    const toolResult = lastContent.find((b) => b.type === 'tool_result') as
      | Anthropic.ToolResultBlockParam
      | undefined;
    expect(toolResult).toBeDefined();
    expect(toolResult!.tool_use_id).toBe('tu_ask_user_resume');
    expect(toolResult!.content).toBe(JSON.stringify({ answer: 'red' }));
    expect(toolResult!.is_error).toBe(false);

    // Second-to-last message is the synthesized assistant tool_use that
    // pairs with the tool_result above — required for Anthropic to accept a
    // tool_result block in the next user message.
    const prevMsg = resumeMessages[resumeMessages.length - 2];
    expect(prevMsg.role).toBe('assistant');
    const prevContent = prevMsg.content as Anthropic.ContentBlockParam[];
    const toolUse = prevContent.find((b) => b.type === 'tool_use') as
      | Anthropic.ToolUseBlockParam
      | undefined;
    expect(toolUse).toBeDefined();
    expect(toolUse!.id).toBe('tu_ask_user_resume');
    expect(toolUse!.name).toBe('ask_user');

    // Turn is now completed; pending_tool_use_id has been cleared.
    const turnRow = db
      .select()
      .from(operatorTurns)
      .where(eq(operatorTurns.id, startResult.turnId))
      .all()[0];
    expect(turnRow.phase).toBe('completed');
    expect(turnRow.status).toBe('completed');
    expect(turnRow.pendingToolUseId).toBeNull();
  });

  it('resumeTurn on a non-awaiting_user turn rejects', async () => {
    const { channelId } = seedChannelAndWorkflow();
    const channelService = new ChannelService(getDb());
    const userMsg = channelService.addConversationMessage(channelId, 'user', 'hi');

    // Run a turn to completion — its phase will be `completed`, not
    // `awaiting_user`, so resumeTurn must reject without re-entering the
    // loop.
    const { anthropic } = makeRecordingFakeAnthropic([
      {
        events: [textDelta('done')],
        finalMessage: makeFinalMessage({
          content: [{ type: 'text', text: 'done', citations: null }],
        }),
      },
    ]);
    const { svc } = await makeServiceWithAskUser({ anthropic });
    const result = await svc.startTurn({
      channelId,
      callerId: 'user_1',
      userInput: { text: 'hi' },
      userMessageId: userMsg.id,
    });
    expect(result.status).toBe('completed');

    await expect(
      svc.resumeTurn(result.turnId, { answer: 'whatever' }),
    ).rejects.toThrow(/turn not awaiting_user/);

    // An unknown turnId yields a different, specific error.
    await expect(
      svc.resumeTurn('ot_does_not_exist', { answer: 'x' }),
    ).rejects.toThrow(/turn not found/);
  });
});

describe('OperatorService memory hook (M8 D14)', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });

  afterEach(() => {
    closeDb();
  });

  /**
   * Stub OperatorMemoryService surface — only the two methods the
   * OperatorService consumes. `getLatestSummary` lets us seed a fixed summary
   * for context-assembly assertions, `maybeCompact` is the spied entry point
   * the completeTurn hook fires.
   */
  function makeMemoryStub(args: {
    latestSummary?: { summaryText: string; coversUntilSeq: number };
    maybeCompactImpl?: (channelId: string) => Promise<boolean>;
  } = {}) {
    const maybeCompactSpy = vi.fn(
      args.maybeCompactImpl ?? (async () => false),
    );
    const getLatestSummarySpy = vi.fn(() => args.latestSummary);
    // We type-cast through `unknown` because we only implement a subset of
    // the OperatorMemoryService surface — the OperatorService dep type only
    // calls the two methods stubbed here.
    return {
      stub: {
        getLatestSummary: getLatestSummarySpy,
        maybeCompact: maybeCompactSpy,
      } as unknown as import('./OperatorMemoryService.js').OperatorMemoryService,
      maybeCompactSpy,
      getLatestSummarySpy,
    };
  }

  it('after a turn completes, memory.maybeCompact is invoked exactly once with the channelId', async () => {
    const { channelId } = seedChannelAndWorkflow();
    const db = getDb();
    const channelService = new ChannelService(db);
    const userMsg = channelService.addConversationMessage(channelId, 'user', 'hi');

    const anthropic = makeFakeAnthropic([
      {
        events: [textDelta('Hello!')],
        finalMessage: makeFinalMessage({
          content: [{ type: 'text', text: 'Hello!', citations: null }],
        }),
      },
    ]);

    const { stub, maybeCompactSpy } = makeMemoryStub();
    const svc = makeService(anthropic, { memory: stub });
    const result = await svc.startTurn({
      channelId,
      callerId: 'user_1',
      userInput: { text: 'hi' },
      userMessageId: userMsg.id,
    });

    expect(result.status).toBe('completed');
    // fire-and-forget: maybeCompact is invoked but not awaited. The promise
    // it returns must have started before startTurn resolves, but we yield
    // once to let the microtask queue flush so the spy assertion is robust.
    await Promise.resolve();
    expect(maybeCompactSpy).toHaveBeenCalledTimes(1);
    expect(maybeCompactSpy).toHaveBeenCalledWith(channelId);
  });

  it('compaction failure does not block the turn from being marked completed', async () => {
    const { channelId } = seedChannelAndWorkflow();
    const db = getDb();
    const channelService = new ChannelService(db);
    const userMsg = channelService.addConversationMessage(channelId, 'user', 'hi');

    const anthropic = makeFakeAnthropic([
      {
        events: [textDelta('Hello!')],
        finalMessage: makeFinalMessage({
          content: [{ type: 'text', text: 'Hello!', citations: null }],
        }),
      },
    ]);

    const warnSpy = vi.fn();
    const { stub, maybeCompactSpy } = makeMemoryStub({
      maybeCompactImpl: async () => {
        throw new Error('summarizer exploded');
      },
    });
    const channelServiceInner = new ChannelService(db);
    const workflowServiceInner = new WorkflowService(db);
    const operatorAgents = new OperatorAgentService({ db, ids });
    const phaseMachine = new OperatorPhaseMachine({ db, channelService: channelServiceInner });
    const contextBuilder = new OperatorContextBuilder({
      workflowService: workflowServiceInner,
      workflowRunService: new WorkflowRunService(db),
      runEventsStore: new WorkflowRunEventsStore(db),
      activeGoalService: { get: () => null },
      channelSummary: stub,
    });
    const toolRegistry = new OperatorToolRegistry({} as never);
    const svc = new OperatorService({
      db,
      operatorAgents,
      phaseMachine,
      contextBuilder,
      toolRegistry,
      channelService: channelServiceInner,
      channelPermission: () => null,
      workflowService: workflowServiceInner,
      anthropic,
      memory: stub,
      clock: () => 1_700_000_000_000,
      logger: {
        info: () => {},
        warn: warnSpy,
        error: () => {},
      },
    });

    const result = await svc.startTurn({
      channelId,
      callerId: 'user_1',
      userInput: { text: 'hi' },
      userMessageId: userMsg.id,
    });

    expect(result.status).toBe('completed');
    const turn = db.select().from(operatorTurns).all()[0];
    expect(turn.status).toBe('completed');

    // Flush the unhandled .catch handler on the fire-and-forget promise.
    // Two microtask hops: one for `maybeCompact()` to reject, one for the
    // `.catch` callback to run.
    expect(maybeCompactSpy).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(warnSpy).toHaveBeenCalled();
    const warnedWithCompactionFailure = warnSpy.mock.calls.some((call) => {
      const rec = call[0] as { event?: string };
      return rec.event === 'operator_memory_compact_failed';
    });
    expect(warnedWithCompactionFailure).toBe(true);
  });

  it('context history starts at coversUntilSeq+1: messages older than the summary are excluded', async () => {
    const { channelId } = seedChannelAndWorkflow();
    const db = getDb();
    const channelService = new ChannelService(db);

    // Seed 10 covered messages first (these will be inside the summary).
    for (let i = 1; i <= 10; i++) {
      channelService.addConversationMessage(channelId, 'user', `old-${i}`);
    }
    // Seed 5 newer messages that should appear in the model's context. The
    // 16th message is the just-posted current user input.
    for (let i = 11; i <= 15; i++) {
      channelService.addConversationMessage(channelId, 'user', `new-${i}`);
    }
    const userMsg = channelService.addConversationMessage(channelId, 'user', 'now');

    // Capture the `messages` array the streaming loop hands to Anthropic.
    let capturedMessages: import('@anthropic-ai/sdk').default.MessageParam[] | null = null;
    const messagesApi = {
      stream: (params: import('@anthropic-ai/sdk').default.MessageStreamParams) => {
        capturedMessages = params.messages;
        const iterable: AsyncIterable<import('@anthropic-ai/sdk').default.RawMessageStreamEvent> = {
          [Symbol.asyncIterator]: () => ({
            next: async () => ({ value: undefined as never, done: true }),
          }),
        };
        return Object.assign(iterable, {
          finalMessage: async () =>
            makeFinalMessage({
              content: [{ type: 'text', text: 'ok', citations: null }],
            }),
        });
      },
    };
    const anthropic = { messages: messagesApi } as unknown as import('@anthropic-ai/sdk').default;

    const { stub } = makeMemoryStub({
      latestSummary: {
        summaryText: 'prior conversation summarised',
        coversUntilSeq: 10,
      },
    });

    const svc = makeService(anthropic, { memory: stub });
    const result = await svc.startTurn({
      channelId,
      callerId: 'user_1',
      userInput: { text: 'now' },
      userMessageId: userMsg.id,
    });

    expect(result.status).toBe('completed');
    expect(capturedMessages).not.toBeNull();
    // The history we sent to Anthropic should exclude `old-*` bodies and
    // include `new-*` bodies. The final entry is the current user message
    // appended by the context builder (`text: 'now'`).
    const msgs: import('@anthropic-ai/sdk').default.MessageParam[] = capturedMessages ?? [];
    const flatBodies = msgs
      .map((m) => {
        const c = m.content;
        if (typeof c === 'string') return c;
        return c
          .filter(
            (b): b is import('@anthropic-ai/sdk').default.TextBlockParam =>
              b.type === 'text',
          )
          .map((b) => b.text)
          .join('|');
      })
      .join(' / ');
    expect(flatBodies).not.toMatch(/old-1\b/);
    expect(flatBodies).not.toMatch(/old-10\b/);
    expect(flatBodies).toMatch(/new-11\b/);
    expect(flatBodies).toMatch(/new-15\b/);
  });
});
