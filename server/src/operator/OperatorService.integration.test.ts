import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import type { Anthropic } from '@anthropic-ai/sdk';
import { initDb, getDb, closeDb } from '../db/index.js';
import {
  chatChannels,
  agentEntities,
  agentWorkflows,
  operatorAgents,
  operatorTurns,
} from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { OperatorService } from './OperatorService.js';
import { OperatorAgentService } from './OperatorAgentService.js';
import { OperatorPhaseMachine } from './OperatorPhaseMachine.js';
import { OperatorContextBuilder } from './OperatorContextBuilder.js';
import { OperatorToolRegistry } from './OperatorToolRegistry.js';
import { READ_ONLY_TOOLS } from './tools/index.js';
import { ChannelService } from '../services/ChannelService.js';
import { WorkflowService } from '../workflow/service.js';
import { WorkflowRunService } from '../workflow/runService.js';
import { WorkflowRunEventsStore } from '../workflow/runEventsStore.js';
import type { OperatorServices } from './tools/ToolDefinition.js';

/**
 * Integration test for the M5 Operator path. Uses the real db, real
 * services, and real read-only tool catalog (graph_inspect, graph_validate,
 * etc.). The Anthropic SDK is mocked because the test must be deterministic
 * and not make network calls.
 *
 * The mock simulates the "happy path" from the M5 spec: the model receives
 * the user's "what's in this workflow?" prompt, calls `graph_inspect` once,
 * then returns a textual summary using the tool result.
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
      const iterable: AsyncIterable<Anthropic.RawMessageStreamEvent> = {
        [Symbol.asyncIterator]: () => {
          let idx = 0;
          return {
            next: async () => {
              if (idx < round.events.length) {
                return { value: round.events[idx++], done: false };
              }
              return { value: undefined as never, done: true };
            },
          };
        },
      };
      return Object.assign(iterable, {
        finalMessage: async () => round.finalMessage,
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

function makeFinal(content: Anthropic.ContentBlock[], stop_reason: Anthropic.Message['stop_reason'] = 'end_turn'): Anthropic.Message {
  return {
    id: 'msg_' + Math.random().toString(36).slice(2, 8),
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-4-7',
    stop_reason,
    stop_sequence: null,
    container: null,
    context_management: null,
    content,
    usage: {
      input_tokens: 200,
      output_tokens: 80,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      service_tier: null,
      server_tool_use: null,
    },
  } as unknown as Anthropic.Message;
}

describe('OperatorService — integration (real services, mock Anthropic)', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });

  afterEach(() => {
    closeDb();
  });

  it('full read-only turn — model calls graph_inspect, returns a summary', async () => {
    const db = getDb();

    // Seed channel + agent + workflow with a few nodes.
    const channelId = ids.chatChannel();
    const now = Date.now();
    db.insert(chatChannels).values({
      id: channelId,
      serverId: 'srv_test',
      type: 'chat',
      name: 'Operator Integration Channel',
      createdAt: new Date(now),
    }).run();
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
      definition: JSON.stringify({
        nodes: [
          {
            id: 'trigger_a',
            type: 'trigger',
            position: { x: 0, y: 0 },
            data: { kind: 'job-started' },
          },
          {
            id: 'term_a',
            type: 'terminal',
            position: { x: 0, y: 0 },
            data: { command: 'echo hi' },
          },
        ],
        edges: [{ id: 'e1', source: 'trigger_a', target: 'term_a' }],
      }),
      createdAt: now,
      updatedAt: now,
    }).run();

    const channelService = new ChannelService(db);
    const workflowService = new WorkflowService(db);
    const operatorAgentSvc = new OperatorAgentService({ db, ids });
    const phaseMachine = new OperatorPhaseMachine({ db, channelService });
    const contextBuilder = new OperatorContextBuilder({
      workflowService,
      workflowRunService: new WorkflowRunService(db),
      runEventsStore: new WorkflowRunEventsStore(db),
      activeGoalService: { get: () => null },
    });
    const operatorServices: OperatorServices = {
      workflowService,
      workflowRunService: new WorkflowRunService(db),
      runEventsStore: new WorkflowRunEventsStore(db),
      channelService,
      // graph_inspect doesn't use jobService; pass a typed stub that throws
      // on any call so unintended use is loud.
      jobService: new Proxy({} as never, {
        get(_t, prop) {
          throw new Error(`integration test: jobService.${String(prop)} not stubbed`);
        },
      }),
      hasChannelPermission: () => null,
    };
    const toolRegistry = new OperatorToolRegistry(operatorServices);
    for (const t of READ_ONLY_TOOLS) toolRegistry.register(t);

    // Hand-roll the model's two-round response: round 1 = call graph_inspect,
    // round 2 = textual summary using the tool result.
    const anthropic = makeFakeAnthropic([
      {
        events: [],
        finalMessage: makeFinal(
          [
            { type: 'tool_use', id: 'tu_1', name: 'graph_inspect', input: { summary: true } } as never,
          ],
          'tool_use',
        ),
      },
      {
        events: [textDelta('The workflow has 2 nodes: a trigger and a terminal.')],
        finalMessage: makeFinal(
          [{ type: 'text', text: 'The workflow has 2 nodes: a trigger and a terminal.', citations: null }],
        ),
      },
    ]);

    const svc = new OperatorService({
      db,
      operatorAgents: operatorAgentSvc,
      phaseMachine,
      contextBuilder,
      toolRegistry,
      channelService,
      channelPermission: () => null,
      workflowService,
      anthropic,
      clock: () => 1_700_000_000_000,
    });

    const userMsg = channelService.addConversationMessage(
      channelId,
      'user',
      "what's in this workflow?",
    );

    const result = await svc.startTurn({
      channelId,
      callerId: 'user_1',
      userInput: { text: "what's in this workflow?" },
      userMessageId: userMsg.id,
    });

    expect(result.status).toBe('completed');
    expect(result.assistantMessageId).toBeDefined();

    // operator_turns row reflects success + accounting.
    const turn = db.select().from(operatorTurns).where(eq(operatorTurns.id, result.turnId)).all()[0];
    expect(turn.status).toBe('completed');
    expect(turn.phase).toBe('completed');
    expect(turn.toolCallCount).toBe(1);
    expect(turn.tokensIn).toBeGreaterThan(0);
    expect(turn.tokensOut).toBeGreaterThan(0);

    // operator_agents lazily created on first call.
    const opRows = db.select().from(operatorAgents).where(eq(operatorAgents.channelId, channelId)).all();
    expect(opRows).toHaveLength(1);

    // Chat history: original user, ▸ Understanding…, ▸ Executing…, ▸ Reporting…,
    // the graph_inspect tool-activity line, and the assistant summary.
    const msgs = channelService.getConversationMessages(channelId);
    const phases = msgs.filter((m) => m.role === 'system').map((m) => m.content);
    expect(phases).toEqual(['▸ Understanding…', '▸ Executing…', '▸ Reporting…']);

    // Transparency invariant: every tool the model calls while working must
    // surface as a visible tool-activity message (metadata.toolName), carrying
    // the call's input and — once the dispatch resolves — its result. Without
    // this the user sees a long silence between "Executing…" and the summary
    // and cannot tell whether the operator is working or stalled.
    const toolMsgs = msgs.filter(
      (m) => (m.metadata as { toolName?: string } | undefined)?.toolName !== undefined,
    );
    expect(toolMsgs).toHaveLength(1);
    const toolMsg = toolMsgs[0]!;
    const toolMeta = toolMsg.metadata as {
      toolName?: string;
      toolInput?: Record<string, unknown>;
      operatorTool?: { turnId?: string; toolUseId?: string; status?: string };
      toolResult?: { success?: boolean };
    };
    expect(toolMeta.toolName).toBe('graph_inspect');
    expect(toolMeta.operatorTool?.turnId).toBe(result.turnId);
    expect(toolMeta.operatorTool?.toolUseId).toBe('tu_1');
    expect(toolMeta.toolInput).toEqual({ summary: true });
    // The result is filled in once the dispatch completes (start → result),
    // flipping the line from the running spinner to ✓.
    expect(toolMeta.operatorTool?.status).toBe('ok');
    expect(toolMeta.toolResult?.success).toBe(true);

    // The final answer is the assistant message that is NOT a tool-activity line.
    const assistant = msgs.find(
      (m) => m.role === 'assistant' && !(m.metadata as { toolName?: string } | undefined)?.toolName,
    );
    expect(assistant?.content).toMatch(/2 nodes/);
  });
});
