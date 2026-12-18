import { describe, expect, it, vi } from 'vitest';
import type { WorkflowNode } from '@runhq/server-protocol';
import { ChatNodeExecutor } from './chat.js';
import type { AgentRunHandle, AgentRunResult, AgentRunStartOptions } from '../../agent/types.js';
import { Redactor } from '../redactor.js';

const chatNode = (data: Extract<WorkflowNode, { type: 'chat' }>['data']): Extract<WorkflowNode, { type: 'chat' }> => ({
  id: 'chat_1',
  type: 'chat',
  position: { x: 0, y: 0 },
  data,
});

const baseExec = () => ({
  runId: 'run_1',
  jobId: 'job_1',
  agentId: 'agent_1',
  ctx: {},
  signal: new AbortController().signal,
  emit: () => {},
  emitEvent: () => {},
  getOutgoingEdges: () => [],
});

function makeRunAgent(
  result: Partial<AgentRunResult>,
): (opts: AgentRunStartOptions & { userMessage: string }) => Promise<AgentRunHandle> {
  return vi.fn(async () => ({
    result: Promise.resolve({
      finalText: '',
      tokensConsumed: 0,
      toolCallCount: 0,
      failureCount: 0,
      chatPostedIncrementally: false,
      ...result,
    }),
    queueUserMessage: () => {},
    abort: () => {},
    on: () => () => {},
  }));
}

describe('ChatNodeExecutor', () => {
  it('returns parsed JSON fields from final assistant text', async () => {
    const runAgent = makeRunAgent({
      finalText: '{"title":"Daily post","content":"Body"}',
      tokensConsumed: 42,
    });
    const exec = new ChatNodeExecutor({
      runAgent,
      resolveAgent: () => ({ id: 'agent_1', name: 'Agent', serverId: 'server_1' }),
    });

    const output = await exec.execute(chatNode({ instructions: 'write JSON' }), baseExec());

    expect(output).toMatchObject({
      title: 'Daily post',
      content: 'Body',
      output: { title: 'Daily post', content: 'Body' },
      tokensConsumed: 42,
    });
  });

  it('uses last visible pre-tool text when route tool leaves finalText empty', async () => {
    const runAgent = makeRunAgent({
      finalText: '',
      lastVisibleText: '```json\n{"title":"Routed post","content":"Body"}\n```',
      tokensConsumed: 10,
      takenEdgeId: 'edge_1',
    });
    const exec = new ChatNodeExecutor({
      runAgent,
      resolveAgent: () => ({ id: 'agent_1', name: 'Agent', serverId: 'server_1' }),
    });

    const output = await exec.execute(chatNode({ instructions: 'write JSON and route' }), baseExec());

    expect(output).toMatchObject({
      title: 'Routed post',
      content: 'Body',
      takenEdgeId: 'edge_1',
      output: { title: 'Routed post', content: 'Body' },
    });
  });

  it('surfaces the agent route reason on the node output (so the engine can explain the transition)', async () => {
    const runAgent = makeRunAgent({
      finalText: '{"ok":true}',
      tokensConsumed: 5,
      takenEdgeId: 'edge_1',
      routeReason: 'the draft is complete',
    });
    const exec = new ChatNodeExecutor({
      runAgent,
      resolveAgent: () => ({ id: 'agent_1', name: 'Agent', serverId: 'server_1' }),
    });

    const output = await exec.execute(chatNode({ instructions: 'write and route' }), baseExec());

    expect(output).toMatchObject({
      takenEdgeId: 'edge_1',
      routeReason: 'the draft is complete',
    });
  });
});

describe('ChatNodeExecutor — provide_output structured tool', () => {
  it('exposes a provide_output tool and a structured-output instruction nudge', async () => {
    const calls: AgentRunStartOptions[] = [];
    const runAgent = vi.fn(async (opts: AgentRunStartOptions & { userMessage: string }) => {
      calls.push(opts);
      return {
        result: Promise.resolve({ finalText: 'ok', tokensConsumed: 0, toolCallCount: 0, failureCount: 0, chatPostedIncrementally: false } satisfies AgentRunResult),
        queueUserMessage: () => {}, abort: () => {}, on: () => () => {},
      } satisfies AgentRunHandle;
    });
    const exec = new ChatNodeExecutor({ runAgent, resolveAgent: () => ({ id: 'agent_1', name: 'Agent', serverId: 'server_1' }) });
    await exec.execute(chatNode({ instructions: 'write a post' }), baseExec());

    const tools = calls[0].additionalTools ?? [];
    expect(tools.find((t: any) => t.definition.name === 'provide_output')).toBeTruthy();
    expect(calls[0].promptLayers?.stepInstructions ?? '').toContain('provide_output');
  });

  it('uses provide_output data as the structured output even when the prose JSON is invalid', async () => {
    // The agent calls provide_output during the run, then returns prose whose
    // embedded JSON is broken (unescaped quotes) — the structured fields must
    // come from the validated tool input, not the fragile prose parse.
    const runAgent = vi.fn(async (opts: AgentRunStartOptions & { userMessage: string }) => {
      const tool = (opts.additionalTools ?? []).find((t: any) => t.definition.name === 'provide_output');
      await tool!.handle({ data: { title: 'Awe', content: 'He said "wow" and\npaused.' } });
      return {
        result: Promise.resolve({
          finalText: '```json\n{"title":"Awe","content":"He said "wow" and broke the json"}\n```',
          tokensConsumed: 7, toolCallCount: 1, failureCount: 0, chatPostedIncrementally: false,
        } satisfies AgentRunResult),
        queueUserMessage: () => {}, abort: () => {}, on: () => () => {},
      } satisfies AgentRunHandle;
    });
    const exec = new ChatNodeExecutor({ runAgent, resolveAgent: () => ({ id: 'agent_1', name: 'Agent', serverId: 'server_1' }) });

    const output = await exec.execute(chatNode({ instructions: 'write a post as JSON' }), baseExec()) as Record<string, unknown>;

    expect(output.title).toBe('Awe');
    expect(output.content).toBe('He said "wow" and\npaused.');
    expect(output.output).toEqual({ title: 'Awe', content: 'He said "wow" and\npaused.' });
  });

  it('rejects a non-object provide_output payload', async () => {
    let toolResult: unknown;
    const runAgent = vi.fn(async (opts: AgentRunStartOptions & { userMessage: string }) => {
      const tool = (opts.additionalTools ?? []).find((t: any) => t.definition.name === 'provide_output');
      toolResult = await tool!.handle({ data: 'not an object' });
      return {
        result: Promise.resolve({ finalText: 'fallback prose', tokensConsumed: 0, toolCallCount: 1, failureCount: 0, chatPostedIncrementally: false } satisfies AgentRunResult),
        queueUserMessage: () => {}, abort: () => {}, on: () => () => {},
      } satisfies AgentRunHandle;
    });
    const exec = new ChatNodeExecutor({ runAgent, resolveAgent: () => ({ id: 'agent_1', name: 'Agent', serverId: 'server_1' }) });
    const output = await exec.execute(chatNode({ instructions: 'x' }), baseExec()) as Record<string, unknown>;

    expect((toolResult as { success: boolean }).success).toBe(false);
    // No structured capture → falls back to prose (no title field).
    expect(output.title).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Helpers shared by the credential test suites below.
// ---------------------------------------------------------------------------

const stubAgent = { id: 'agent_1', name: 'Agent', serverId: 'srv_chat_test' };

const execWithSecrets = (secrets: Record<string, string>, redactor?: Redactor) => ({
  ...baseExec(),
  secrets,
  ...(redactor ? { redactor } : {}),
});

function makeCapturingRunAgent() {
  const calls: AgentRunStartOptions[] = [];
  const runAgent = vi.fn(async (opts: AgentRunStartOptions & { userMessage: string }) => {
    calls.push(opts);
    return {
      result: Promise.resolve({
        finalText: 'done',
        tokensConsumed: 0,
        toolCallCount: 0,
        failureCount: 0,
        chatPostedIncrementally: false,
      } satisfies AgentRunResult),
      queueUserMessage: () => {},
      abort: () => {},
      on: () => () => {},
    } satisfies AgentRunHandle;
  });
  return { runAgent, calls };
}

// ---------------------------------------------------------------------------
// Secret Variables: names in system prompt (values never appear)
// ---------------------------------------------------------------------------

describe('chat — Secret Variable names in system prompt', () => {
  it('lists secret NAMES (not values) in the system prompt', async () => {
    const { runAgent, calls } = makeCapturingRunAgent();
    const exec = new ChatNodeExecutor({ runAgent, resolveAgent: () => stubAgent });

    await exec.execute(
      chatNode({ instructions: 'use the secrets' }),
      execWithSecrets({ GH_TOKEN: 'ghp_real1234', STRIPE_KEY: 'sk_live_abc' }, new Redactor()),
    );

    expect(calls).toHaveLength(1);
    const systemPrompt: string = calls[0].promptLayers?.stepInstructions ?? '';

    // Must enumerate the names.
    expect(systemPrompt).toContain('GH_TOKEN');
    expect(systemPrompt).toContain('STRIPE_KEY');
    expect(systemPrompt).toContain('read_secret');

    // Must NOT contain the raw secret values.
    expect(systemPrompt).not.toContain('ghp_real1234');
    expect(systemPrompt).not.toContain('sk_live_abc');
  });

  it('omits the secrets section and read_secret tool when no secrets are available', async () => {
    const { runAgent, calls } = makeCapturingRunAgent();
    const exec = new ChatNodeExecutor({ runAgent, resolveAgent: () => stubAgent });

    await exec.execute(chatNode({ instructions: 'just think' }), baseExec());

    const systemPrompt: string = calls[0].promptLayers?.stepInstructions ?? '';
    expect(systemPrompt).not.toContain('Available Secret Variables');
    expect(systemPrompt).not.toContain('read_secret');

    const tools = calls[0].additionalTools ?? [];
    expect(tools.find((t: any) => t.definition.name === 'read_secret')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// read_secret tool — name-scoped handler + redaction
// ---------------------------------------------------------------------------

describe('chat — read_secret tool', () => {
  it('returns the value for an available secret name', async () => {
    const { runAgent, calls } = makeCapturingRunAgent();
    const exec = new ChatNodeExecutor({ runAgent, resolveAgent: () => stubAgent });

    await exec.execute(
      chatNode({ instructions: 'use GH_TOKEN' }),
      execWithSecrets({ GH_TOKEN: 'abc' }, new Redactor()),
    );

    const tools = calls[0].additionalTools ?? [];
    const readTool = tools.find((t: any) => t.definition.name === 'read_secret');
    expect(readTool).toBeTruthy();

    const result = await readTool!.handle({ name: 'GH_TOKEN' });
    expect(result.success).toBe(true);
    expect((result as any).output).toBe('abc');
  });

  it('rejects an unknown secret name', async () => {
    const { runAgent, calls } = makeCapturingRunAgent();
    const exec = new ChatNodeExecutor({ runAgent, resolveAgent: () => stubAgent });

    await exec.execute(
      chatNode({ instructions: 'use GH_TOKEN' }),
      execWithSecrets({ GH_TOKEN: 'abc' }, new Redactor()),
    );

    const tools = calls[0].additionalTools ?? [];
    const readTool = tools.find((t: any) => t.definition.name === 'read_secret');
    const result = await readTool!.handle({ name: 'NOPE' });

    expect(result.success).toBe(false);
    expect((result as any).error).toMatch(/is not available/);
  });

  it('registers the returned value with the run redactor', async () => {
    const redactor = new Redactor();
    const { runAgent, calls } = makeCapturingRunAgent();
    const exec = new ChatNodeExecutor({ runAgent, resolveAgent: () => stubAgent });

    await exec.execute(
      chatNode({ instructions: 'use GH_TOKEN' }),
      execWithSecrets({ GH_TOKEN: 'ghp_real1234' }, redactor),
    );

    const tools = calls[0].additionalTools ?? [];
    const readTool = tools.find((t: any) => t.definition.name === 'read_secret');

    // Call the tool to trigger redactor registration.
    await readTool!.handle({ name: 'GH_TOKEN' });

    // The value returned by read_secret must now be masked by the redactor.
    const redacted = redactor.redact('ghp_real1234 is my token');
    expect(redacted).not.toContain('ghp_real1234');
  });
});
