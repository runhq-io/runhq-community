/**
 * ToolAgentLoop Tests
 *
 * Tests core agent loop behavior:
 * - Tool events are emitted correctly (tool:start, tool:end)
 * - Text-only responses are handled correctly (valid behavior)
 * - Event ordering is correct (start -> execute -> end)
 *
 * Anti-hallucination strategy:
 * - We use tool_choice='auto' and rely on system prompt to prevent hallucination
 * - Text-only responses are VALID (clarifying questions, explanations, conversation)
 * - The system prompt explicitly instructs Claude to use tools instead of describing actions
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ToolAgentLoop, type ClaudeService, type ClaudeResponse, type Message } from './ToolAgentLoop.js';
import type { ToolExecutor, ToolResult } from './ToolExecutor.js';
import { AGENT_TOOLS } from './tools.js';

// Mock implementations
function createMockClaudeService(responses: ClaudeResponse[]): ClaudeService {
  let callCount = 0;
  return {
    callWithTools: vi.fn().mockImplementation(async () => {
      const response = responses[callCount];
      callCount++;
      return response;
    }),
  };
}

function createMockToolExecutor(): ToolExecutor {
  return {
    execute: vi.fn().mockImplementation(async (toolName: string) => {
      // Simulate terminal_run returning command output
      if (toolName === 'terminal_run') {
        return { success: true, output: 'hello', exitCode: 0 } as ToolResult;
      }
      return { success: true } as ToolResult;
    }),
  };
}

describe('ToolAgentLoop - Tool Hallucination Bug', () => {
  let loop: ToolAgentLoop;
  let mockToolExecutor: ToolExecutor;
  let toolStartEvents: Array<{ name: string; input: Record<string, unknown> }>;
  let toolEndEvents: Array<{ name: string; result: ToolResult }>;
  let responseEvents: string[];
  let thinkingEvents: string[];

  beforeEach(() => {
    toolStartEvents = [];
    toolEndEvents = [];
    responseEvents = [];
    thinkingEvents = [];
    mockToolExecutor = createMockToolExecutor();
  });

  it('should emit claude:response for text-only responses (valid behavior)', async () => {
    // Text-only responses are valid - Claude may respond with just text for:
    // - Clarifying questions ("What command would you like me to run?")
    // - Explanations ("I don't have access to that resource")
    // - Normal conversation
    //
    // Anti-hallucination is handled via system prompt, not by forcing tool use.
    const textOnlyResponse: ClaudeResponse = {
      content: [
        {
          type: 'text',
          text: "I can help you with that! What command would you like me to run?",
        },
      ],
      stop_reason: 'end_turn',
    };

    const mockClaudeService = createMockClaudeService([textOnlyResponse]);

    loop = new ToolAgentLoop(
      {
        agentId: 'test-agent',
        systemPrompt: 'You are a helpful assistant with terminal tools.',
        maxActions: 10,
      },
      mockClaudeService,
      mockToolExecutor,
      AGENT_TOOLS
    );

    // Listen for events
    const errorEvents: string[] = [];
    loop.on('tool:start', (toolCall) => {
      toolStartEvents.push({ name: toolCall.name, input: toolCall.input });
    });
    loop.on('tool:end', (toolCall, result) => {
      toolEndEvents.push({ name: toolCall.name, result });
    });
    loop.on('claude:response', (text) => {
      responseEvents.push(text);
    });
    loop.on('state:error', (error) => {
      errorEvents.push(error);
    });

    // Start the loop
    await loop.start('Run a command');

    // VERIFY: No tool events since Claude didn't call any tools
    expect(toolStartEvents).toHaveLength(0);
    expect(toolEndEvents).toHaveLength(0);

    // The text response SHOULD be emitted (this is valid behavior)
    expect(responseEvents).toHaveLength(1);
    expect(responseEvents[0]).toContain('What command would you like me to run');

    // No error should be emitted - text-only responses are valid
    expect(errorEvents).toHaveLength(0);

    // The tool executor should NOT have been called (Claude didn't call tools)
    expect(mockToolExecutor.execute).not.toHaveBeenCalled();

    // The Claude API should have been called once
    expect(mockClaudeService.callWithTools).toHaveBeenCalledTimes(1);
  });

  it('should emit tool:start when Claude actually calls terminal_run', async () => {
    // This is the CORRECT behavior: Claude sends tool_use block
    const correctResponse: ClaudeResponse = {
      content: [
        {
          type: 'text',
          text: 'Let me run that for you.',
        },
        {
          type: 'tool_use',
          id: 'tool_123',
          name: 'terminal_run',
          input: {},
        },
      ],
      stop_reason: 'tool_use',
    };

    // After tool execution, Claude responds with text
    const followUpResponse: ClaudeResponse = {
      content: [
        {
          type: 'text',
          text: 'The command finished. What would you like to do next?',
        },
      ],
      stop_reason: 'end_turn',
    };

    const mockClaudeService = createMockClaudeService([correctResponse, followUpResponse]);

    loop = new ToolAgentLoop(
      {
        agentId: 'test-agent',
        systemPrompt: 'You are a helpful assistant with terminal tools.',
        maxActions: 10,
      },
      mockClaudeService,
      mockToolExecutor,
      AGENT_TOOLS
    );

    // Listen for events
    loop.on('tool:start', (toolCall) => {
      toolStartEvents.push({ name: toolCall.name, input: toolCall.input });
    });
    loop.on('tool:end', (toolCall, result) => {
      toolEndEvents.push({ name: toolCall.name, result });
    });
    loop.on('claude:thinking', (text) => {
      thinkingEvents.push(text);
    });

    // Start the loop
    await loop.start('Run echo hello');

    // VERIFY CORRECT BEHAVIOR: tool:start and tool:end should fire
    expect(toolStartEvents).toHaveLength(1);
    expect(toolStartEvents[0].name).toBe('terminal_run');

    expect(toolEndEvents).toHaveLength(1);
    expect(toolEndEvents[0].name).toBe('terminal_run');
    expect(toolEndEvents[0].result.success).toBe(true);
    expect(toolEndEvents[0].result.output).toBe('hello');

    // The tool executor SHOULD have been called
    expect(mockToolExecutor.execute).toHaveBeenCalledWith('terminal_run', {});

    // Thinking event should have the text that preceded the tool call
    expect(thinkingEvents).toHaveLength(1);
    expect(thinkingEvents[0]).toContain('Let me run that');
  });

  it('should handle mixed content blocks correctly', async () => {
    // Claude responds with text AND multiple tool calls
    const mixedResponse: ClaudeResponse = {
      content: [
        {
          type: 'text',
          text: 'I will run the command.',
        },
        {
          type: 'tool_use',
          id: 'tool_1',
          name: 'terminal_run',
          input: { command: 'echo hello' },
        },
      ],
      stop_reason: 'tool_use',
    };

    const followUpResponse: ClaudeResponse = {
      content: [{ type: 'text', text: 'Done!' }],
      stop_reason: 'end_turn',
    };

    const mockClaudeService = createMockClaudeService([mixedResponse, followUpResponse]);

    loop = new ToolAgentLoop(
      {
        agentId: 'test-agent',
        systemPrompt: 'You are a helpful assistant.',
        maxActions: 10,
      },
      mockClaudeService,
      mockToolExecutor,
      AGENT_TOOLS
    );

    loop.on('tool:start', (toolCall) => {
      toolStartEvents.push({ name: toolCall.name, input: toolCall.input });
    });

    await loop.start('Open Google');

    expect(toolStartEvents).toHaveLength(1);
    expect(toolStartEvents[0].name).toBe('terminal_run');
    expect(toolStartEvents[0].input).toEqual({ command: 'echo hello' });
  });

  it('should NOT emit tool:start for incomplete tool_use blocks (missing id or name)', async () => {
    // This tests defensive handling of malformed tool_use blocks
    const malformedResponse: ClaudeResponse = {
      content: [
        {
          type: 'tool_use',
          // Missing id!
          name: 'terminal_run',
          input: {},
        } as any,
        {
          type: 'tool_use',
          id: 'tool_2',
          // Missing name!
          input: {},
        } as any,
        {
          type: 'text',
          text: 'Attempted to run a command.',
        },
      ],
      stop_reason: 'end_turn',
    };

    const mockClaudeService = createMockClaudeService([malformedResponse]);

    loop = new ToolAgentLoop(
      {
        agentId: 'test-agent',
        systemPrompt: 'You are a helpful assistant.',
        maxActions: 10,
      },
      mockClaudeService,
      mockToolExecutor,
      AGENT_TOOLS
    );

    loop.on('tool:start', (toolCall) => {
      toolStartEvents.push({ name: toolCall.name, input: toolCall.input });
    });

    await loop.start('Run a command');

    // Malformed tool_use blocks should be ignored
    expect(toolStartEvents).toHaveLength(0);
    expect(mockToolExecutor.execute).not.toHaveBeenCalled();
  });
});

describe('ToolAgentLoop - Event Ordering', () => {
  it('should emit tool:start BEFORE executing tool and tool:end AFTER', async () => {
    const eventOrder: string[] = [];

    const mockToolExecutor: ToolExecutor = {
      execute: vi.fn().mockImplementation(async (toolName: string) => {
        eventOrder.push(`execute:${toolName}`);
        return { success: true };
      }),
    };

    const response: ClaudeResponse = {
      content: [
        {
          type: 'tool_use',
          id: 'tool_1',
          name: 'terminal_run',
          input: {},
        },
      ],
      stop_reason: 'tool_use',
    };

    const followUp: ClaudeResponse = {
      content: [{ type: 'text', text: 'Done.' }],
      stop_reason: 'end_turn',
    };

    const mockClaudeService = createMockClaudeService([response, followUp]);

    const loop = new ToolAgentLoop(
      {
        agentId: 'test',
        systemPrompt: 'Test',
        maxActions: 10,
      },
      mockClaudeService,
      mockToolExecutor,
      AGENT_TOOLS
    );

    loop.on('tool:start', (toolCall) => {
      eventOrder.push(`start:${toolCall.name}`);
    });
    loop.on('tool:end', (toolCall) => {
      eventOrder.push(`end:${toolCall.name}`);
    });

    await loop.start('Run a command');

    // Verify correct ordering
    expect(eventOrder).toEqual([
      'start:terminal_run',   // Event emitted first
      'execute:terminal_run', // Then tool executes
      'end:terminal_run',     // Then end event
    ]);
  });
});

/**
 * Regression: ask_user pause must be gated on the executor's
 * `waitingForUser` flag.
 *
 * Two production paths feed into the same tool name:
 *   - Legacy CLI-agent path returns `{ success: true, waitingForUser: true }`
 *     and the loop pauses for an external chat-resume.
 *   - Workflow-context path (ServerToolExecutor) blocks on
 *     activeLoop.awaitNextUserMessage internally and returns the user's
 *     reply as a normal tool result (NO `waitingForUser` flag). The loop
 *     must NOT pause in that case — it must let the LLM see the reply in
 *     the next turn.
 *
 * Before this gate the loop paused unconditionally on every `ask_user`
 * call and discarded the workflow branch's reply.
 */
describe('ToolAgentLoop - ask_user pause gating', () => {
  function makeAskUserResponse(): ClaudeResponse {
    return {
      content: [
        {
          type: 'tool_use',
          id: 'tool_ask_user_1',
          name: 'ask_user',
          input: { question: 'Which account?', reason: 'ambiguous target' },
        },
      ],
      stop_reason: 'tool_use',
    };
  }

  it('pauses when executor signals waitingForUser=true (legacy CLI path)', async () => {
    const askExec: ToolExecutor = {
      execute: vi.fn().mockResolvedValue({ success: true, waitingForUser: true } as ToolResult),
    };
    const mockClaudeService = createMockClaudeService([makeAskUserResponse()]);

    const loop = new ToolAgentLoop(
      { agentId: 'test', systemPrompt: 'Test', maxActions: 10 },
      mockClaudeService,
      askExec,
      AGENT_TOOLS,
    );

    const waitingEvents: Array<{ question: string; reason?: string }> = [];
    loop.on('state:waiting_for_user', (question, reason) => {
      waitingEvents.push({ question, reason });
    });

    await loop.start('go');

    expect(askExec.execute).toHaveBeenCalledTimes(1);
    // Legacy executor signalled waitingForUser → loop pauses and emits the event.
    expect(waitingEvents).toHaveLength(1);
    expect(waitingEvents[0].question).toBe('Which account?');
    // Loop stops at the pause: Claude API is called once for the initial turn,
    // never again because we never resumed.
    expect(mockClaudeService.callWithTools).toHaveBeenCalledTimes(1);
  });

  it('does NOT pause when executor returns a reply without waitingForUser (workflow-context path)', async () => {
    // Workflow branch behavior: handleAskUser blocks internally and returns
    // the user's reply via `output`. No waitingForUser flag.
    const workflowAskResult: ToolResult = {
      success: true,
      output: JSON.stringify({ userReply: '@runhq_test', question: 'Which account?' }),
    };
    const askExec: ToolExecutor = {
      execute: vi.fn().mockResolvedValue(workflowAskResult),
    };

    // Second LLM turn: after seeing the reply, model wraps up with task_complete.
    const followUp: ClaudeResponse = {
      content: [
        {
          type: 'tool_use',
          id: 'tool_complete_1',
          name: 'task_complete',
          input: { summary: 'done' },
        },
      ],
      stop_reason: 'tool_use',
    };
    // task_complete executor is the same mock — succeed.
    askExec.execute = vi
      .fn()
      .mockResolvedValueOnce(workflowAskResult)
      .mockResolvedValueOnce({ success: true, completed: true, summary: 'done' } as ToolResult);

    const mockClaudeService = createMockClaudeService([makeAskUserResponse(), followUp]);

    const loop = new ToolAgentLoop(
      { agentId: 'test', systemPrompt: 'Test', maxActions: 10 },
      mockClaudeService,
      askExec,
      AGENT_TOOLS,
    );

    const waitingEvents: Array<{ question: string; reason?: string }> = [];
    loop.on('state:waiting_for_user', (question, reason) => {
      waitingEvents.push({ question, reason });
    });
    const completeEvents: string[] = [];
    loop.on('state:complete', (summary) => {
      completeEvents.push(summary);
    });

    await loop.start('go');

    // Loop must NOT pause for ask_user — the workflow branch already has the reply.
    expect(waitingEvents).toHaveLength(0);
    // Two LLM turns: initial → ask_user with reply embedded → follow-up → task_complete.
    expect(mockClaudeService.callWithTools).toHaveBeenCalledTimes(2);
    expect(completeEvents).toEqual(['done']);
  });
});

/**
 * B5: after the SAME tool fails 3 consecutive times, the loop injects a
 * [REFLECTION:TOOL_FAILURE] user message into its own queue so the agent
 * reflects (per reflectionPolicy) instead of blindly retrying a tool whose
 * config — or the pipeline shape — is wrong.
 */
describe('ToolAgentLoop - consecutive tool-failure reflection', () => {
  function failingToolResponse(id: string): ClaudeResponse {
    return {
      content: [
        {
          type: 'tool_use',
          id,
          name: 'http_request',
          input: { url: 'https://nope.invalid' },
        },
      ],
      stop_reason: 'tool_use',
    };
  }

  it('queues [REFLECTION:TOOL_FAILURE] on the 3rd consecutive same-tool failure', async () => {
    // Three turns: each calls http_request, each fails. A 4th turn ends the
    // loop with text so it stops cleanly after the reflection is queued.
    const responses: ClaudeResponse[] = [
      failingToolResponse('t1'),
      failingToolResponse('t2'),
      failingToolResponse('t3'),
      { content: [{ type: 'text', text: 'I will reconsider.' }], stop_reason: 'end_turn' },
    ];
    const mockClaudeService = createMockClaudeService(responses);

    const failingExec: ToolExecutor = {
      execute: vi
        .fn()
        .mockResolvedValue({ success: false, error: 'getaddrinfo ENOTFOUND nope.invalid' } as ToolResult),
    };

    const loop = new ToolAgentLoop(
      { agentId: 'test', systemPrompt: 'Test', maxActions: 20 },
      mockClaudeService,
      failingExec,
      AGENT_TOOLS,
    );

    // Spy on the public queue method to capture exactly what gets injected.
    const queued: Array<string | unknown[]> = [];
    const origQueue = loop.queueUserMessage.bind(loop);
    vi.spyOn(loop, 'queueUserMessage').mockImplementation((msg) => {
      queued.push(msg as string | unknown[]);
      return origQueue(msg);
    });

    await loop.start('fetch the data');

    const reflections = queued.filter(
      (m): m is string => typeof m === 'string' && m.startsWith('[REFLECTION:TOOL_FAILURE]'),
    );
    expect(reflections).toHaveLength(1);
    expect(reflections[0]).toMatch(/http_request/);
    expect(reflections[0]).toMatch(/3 consecutive/);
    expect(reflections[0]).toMatch(/ENOTFOUND/);
    expect(reflections[0]).toMatch(/modify_workflow/);
  });

  it('does NOT queue a reflection when failures are not consecutive (success resets the counter)', async () => {
    const responses: ClaudeResponse[] = [
      failingToolResponse('a1'),
      failingToolResponse('a2'),
      failingToolResponse('a3'),
      { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' },
    ];
    const mockClaudeService = createMockClaudeService(responses);

    // fail, fail, success → counter never reaches 3 consecutive.
    const exec: ToolExecutor = {
      execute: vi
        .fn()
        .mockResolvedValueOnce({ success: false, error: 'boom' } as ToolResult)
        .mockResolvedValueOnce({ success: false, error: 'boom' } as ToolResult)
        .mockResolvedValueOnce({ success: true } as ToolResult),
    };

    const loop = new ToolAgentLoop(
      { agentId: 'test', systemPrompt: 'Test', maxActions: 20 },
      mockClaudeService,
      exec,
      AGENT_TOOLS,
    );

    const queued: Array<string | unknown[]> = [];
    const origQueue = loop.queueUserMessage.bind(loop);
    vi.spyOn(loop, 'queueUserMessage').mockImplementation((msg) => {
      queued.push(msg as string | unknown[]);
      return origQueue(msg);
    });

    await loop.start('go');

    const reflections = queued.filter(
      (m): m is string => typeof m === 'string' && m.startsWith('[REFLECTION:TOOL_FAILURE]'),
    );
    expect(reflections).toHaveLength(0);
  });
});

describe('ToolAgentLoop - injectQueuedMessages per-message identity', () => {
  function makeLoop(): ToolAgentLoop {
    return new ToolAgentLoop(
      { agentId: 'test', systemPrompt: 'Test', maxActions: 20 },
      createMockClaudeService([]),
      createMockToolExecutor(),
      AGENT_TOOLS,
    );
  }

  it('injectQueuedMessages emits each queued message as its own user turn', () => {
    const loop = makeLoop();
    loop.queueUserMessage('first message');
    loop.queueUserMessage('second message');

    (loop as any).injectQueuedMessages();

    const userTurns = (loop as any).messages.filter((m: any) => m.role === 'user');
    expect(userTurns.length).toBe(2);

    const texts = userTurns.map((m: any) =>
      typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
    );
    expect(texts[0]).toContain('first message');
    expect(texts[1]).toContain('second message');
    // Not collapsed into one blob.
    expect(texts[0]).not.toContain('second message');
    // Queue is drained.
    expect((loop as any).getQueuedMessageCount()).toBe(0);
  });

  it('injectQueuedMessages with a single queued message emits exactly one turn', () => {
    const loop = makeLoop();
    loop.queueUserMessage('only one');

    (loop as any).injectQueuedMessages();

    const userTurns = (loop as any).messages.filter((m: any) => m.role === 'user');
    expect(
      userTurns.filter((m: any) => JSON.stringify(m.content).includes('only one')).length,
    ).toBe(1);
  });

  it('injectQueuedMessages preserves per-message content shape (string vs blocks)', () => {
    const loop = makeLoop();
    loop.queueUserMessage('a plain string');
    loop.queueUserMessage([{ type: 'text', text: 'a block message' }] as any);

    (loop as any).injectQueuedMessages();

    const userTurns = (loop as any).messages.filter((m: any) => m.role === 'user');
    expect(userTurns.length).toBe(2);
    // String message stays a string turn.
    expect(typeof userTurns[0].content).toBe('string');
    expect(userTurns[0].content).toBe('a plain string');
    // Block message stays a content-block array turn.
    expect(Array.isArray(userTurns[1].content)).toBe(true);
    expect(JSON.stringify(userTurns[1].content)).toContain('a block message');
  });

  it('injectQueuedMessages returns the count and is a no-op when empty', () => {
    const loop = makeLoop();
    expect((loop as any).injectQueuedMessages()).toBe(0);
    loop.queueUserMessage('x');
    loop.queueUserMessage('y');
    expect((loop as any).injectQueuedMessages()).toBe(2);
  });
});

describe('ToolAgentLoop — intentional abort is not a terminal failure', () => {
  // Regression: workflow-node agents
  // call `route()` to advance to the next node, which aborts the per-node
  // AgentRun's AbortController to tear down the loop. That abort cancels the
  // currently-in-flight `claude.callWithTools` fetch, which rejects with
  // "This operation was aborted" / AbortError. The catch block in `runLoop`
  // treated that like any other error and emitted `state:error`, so
  // EventTranslator emitted `terminal.failure` and AgentRun posted a
  // misleading "⛔ Run terminated: This operation was aborted" bubble to chat
  // for every successful workflow node that routed onward. The workflow as a
  // whole completed normally — the bubble was pure UX noise.
  //
  // Contract: an AbortError from the in-flight model call MUST NOT surface as
  // `state:error` (which becomes `terminal.failure`). The loop should stop
  // quietly with `loop:stop('aborted')` so EventTranslator finalizes state
  // as `complete`.
  it('AbortError from callWithTools stops the loop quietly without state:error', async () => {
    const abortService: ClaudeService = {
      callWithTools: vi.fn().mockImplementation(async () => {
        const err = new Error('This operation was aborted');
        err.name = 'AbortError';
        throw err;
      }),
    };

    const loop = new ToolAgentLoop(
      { agentId: 'a', systemPrompt: 's', maxActions: 5 },
      abortService,
      createMockToolExecutor(),
      AGENT_TOOLS,
    );

    const errors: string[] = [];
    const stops: string[] = [];
    loop.on('state:error', (msg: string) => errors.push(msg));
    loop.on('loop:stop', (reason: string) => stops.push(reason));

    await loop.start('do something');

    expect(errors, 'AbortError must not surface as state:error (it would emit terminal.failure)').toEqual([]);
    expect(stops, 'loop must stop with an aborted reason, not "error"').toEqual(['aborted']);
  });

  it('plain "This operation was aborted" Error (no AbortError name) also stops quietly', async () => {
    // Some fetch implementations throw a generic Error whose `.name` is
    // "Error" but whose `.message` is "This operation was aborted". The
    // detection must accept either signal.
    const service: ClaudeService = {
      callWithTools: vi.fn().mockImplementation(async () => {
        throw new Error('This operation was aborted');
      }),
    };

    const loop = new ToolAgentLoop(
      { agentId: 'a', systemPrompt: 's', maxActions: 5 },
      service,
      createMockToolExecutor(),
      AGENT_TOOLS,
    );

    const errors: string[] = [];
    const stops: string[] = [];
    loop.on('state:error', (msg: string) => errors.push(msg));
    loop.on('loop:stop', (reason: string) => stops.push(reason));

    await loop.start('do something');

    expect(errors).toEqual([]);
    expect(stops).toEqual(['aborted']);
  });

  it('NON-abort errors still surface as state:error (regression guard for real failures)', async () => {
    // If we made the detection too loose we'd swallow real failures. A
    // genuine "model returned 500" error must still raise state:error so
    // the chat surfaces a real Run-terminated bubble.
    const service: ClaudeService = {
      callWithTools: vi.fn().mockImplementation(async () => {
        throw new Error('upstream 503 from claude proxy');
      }),
    };

    const loop = new ToolAgentLoop(
      { agentId: 'a', systemPrompt: 's', maxActions: 5 },
      service,
      createMockToolExecutor(),
      AGENT_TOOLS,
    );

    const errors: string[] = [];
    const stops: string[] = [];
    loop.on('state:error', (msg: string) => errors.push(msg));
    loop.on('loop:stop', (reason: string) => stops.push(reason));

    await loop.start('do something');

    expect(errors).toEqual(['upstream 503 from claude proxy']);
    expect(stops).toEqual(['error']);
  });
});
