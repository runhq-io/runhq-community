/**
 * TerminalNodeExecutor tests.
 *
 * Deterministic-mode tests verify the legacy "write Command to PTY" path.
 * Agentic-mode tests verify the executor's CONTRACT WITH AgentRun: that it
 * calls `runAgent` with the right surface, tool policy, additional tools,
 * outgoing edges, and prompt layers — not the internal Claude-call shape
 * (which is now AgentRun's concern, covered by its own unit tests).
 */

import { describe, it, expect, vi } from 'vitest';
import { TerminalNodeExecutor, buildTerminalReadTool, buildTerminalInterruptTool, type AgenticTerminalToolContext } from './terminal.js';
import type { AgentRunHandle, AgentRunResult, AgentRunStartOptions } from '../../agent/types.js';
import type { AgentLike } from '../../services/agentLoopFactory.js';

function makeNode(data: Record<string, unknown> = {}) {
  return {
    id: 'n1',
    type: 'terminal' as const,
    position: { x: 0, y: 0 },
    data: { command: 'echo hello', ...data },
  } as any;
}

function makeExec(over: Record<string, unknown> = {}) {
  return {
    jobId: 'job-1',
    runId: 'run-1',
    agentId: 'agent-1',
    ctx: {},
    signal: new AbortController().signal,
    emit: vi.fn(),
    emitEvent: vi.fn(),
    emitToolEvent: vi.fn(),
    getOutgoingEdges: vi.fn().mockReturnValue([]),
    ...over,
  } as any;
}

// ---------------------------------------------------------------------------
// Test helpers for agentic mode
// ---------------------------------------------------------------------------

interface StubRunAgentRecord {
  calls: Array<AgentRunStartOptions & { userMessage: string }>;
  /** The fake result the stub handle resolves with. Override per-test. */
  result: AgentRunResult;
}

function makeStubRunAgent(result?: Partial<AgentRunResult>): { runAgent: any; record: StubRunAgentRecord } {
  const record: StubRunAgentRecord = {
    calls: [],
    result: {
      finalText: 'ok',
      tokensConsumed: 100,
      toolCallCount: 1,
      failureCount: 0,
      chatPostedIncrementally: false,
      ...result,
    },
  };
  const runAgent = vi.fn(async (opts: AgentRunStartOptions & { userMessage: string }): Promise<AgentRunHandle> => {
    record.calls.push(opts);
    return {
      result: Promise.resolve(record.result),
      queueUserMessage: vi.fn(),
      abort: vi.fn(),
      on: vi.fn(() => () => {}),
    };
  });
  return { runAgent, record };
}

const stubAgent: AgentLike = {
  id: 'agent-1',
  name: 'test agent',
  serverId: 'srv-1',
  systemPrompt: '',
  jobTitle: '',
  config: null,
};

function makeAgenticDeps(overrides: Record<string, unknown> = {}) {
  const { runAgent, record } = makeStubRunAgent({ takenEdgeId: 'eOk' });
  return {
    sessionResolver: {
      resolveOrCreate: vi.fn().mockResolvedValue({ sessionId: 's-1', created: false }),
      write: vi.fn(),
      injectEnv: vi.fn(),
    },
    chatNotifier: { systemMessage: vi.fn().mockResolvedValue(undefined) },
    terminalManager: { getCleanLog: vi.fn().mockReturnValue('') },
    runAgent,
    resolveAgent: vi.fn(() => stubAgent),
    record,
    ...overrides,
  };
}

/** Make getCleanLog echo a finished sentinel-wrapped command back at the tools. */
function wireAgenticTokenEcho(deps: ReturnType<typeof makeAgenticDeps>, stdout: string, code: number) {
  deps.terminalManager.getCleanLog = vi.fn(() => {
    const writes = deps.sessionResolver.write.mock.calls.map((c: unknown[]) => c[1] as string);
    const wrapped = writes.find(w => w.includes('__RUNHQ_BOC_'));
    if (!wrapped) return '';
    const tok = wrapped.match(/__RUNHQ_BOC_([0-9a-f]+)__/)![1];
    return `__RUNHQ_BOC_${tok}__\n${stdout}\n__RUNHQ_EOC_${tok}__${code}__\n$ `;
  });
}

function makeAgenticExec(over: Record<string, unknown> = {}) {
  return makeExec({
    getOutgoingEdges: vi.fn().mockReturnValue([
      { id: 'eOk', source: 'n1', target: 'n2', data: { description: 'success' } },
    ]),
    ...over,
  });
}

function agenticNode(dataOver: Record<string, unknown> = {}) {
  return {
    id: 'n1',
    type: 'terminal' as const,
    position: { x: 0, y: 0 },
    data: { terminalId: 'terminal_1', instructions: 'do the thing', ...dataOver },
  } as any;
}

// ---------------------------------------------------------------------------
// Deterministic-mode tests — unchanged behavior
// ---------------------------------------------------------------------------

describe('TerminalNodeExecutor — deterministic mode', () => {
  it('resolves to existing terminal by id and writes the command', async () => {
    const sessionResolver = {
      resolveOrCreate: vi.fn().mockResolvedValue({ sessionId: 's-1', created: false }),
      write: vi.fn(),
      injectEnv: vi.fn(),
    };
    const chatNotifier = { systemMessage: vi.fn().mockResolvedValue(undefined) };

    const exec = new TerminalNodeExecutor({ sessionResolver, chatNotifier });
    const node = makeNode({ terminalId: 'server', command: 'ls -la' });
    const result = await exec.execute(node, makeExec());

    expect(sessionResolver.resolveOrCreate).toHaveBeenCalledWith('job-1', 'server');
    expect(sessionResolver.write).toHaveBeenCalledWith('s-1', 'ls -la\r');
    expect(chatNotifier.systemMessage).not.toHaveBeenCalled();
    expect(result).toMatchObject({ sessionId: 's-1', terminalId: 'server', created: false });
  });

  it('emits a chat-channel system message when a terminal is auto-created', async () => {
    const sessionResolver = {
      resolveOrCreate: vi.fn().mockResolvedValue({ sessionId: 's-2', created: true }),
      write: vi.fn(),
      injectEnv: vi.fn(),
    };
    const chatNotifier = { systemMessage: vi.fn().mockResolvedValue(undefined) };

    const exec = new TerminalNodeExecutor({ sessionResolver, chatNotifier });
    await exec.execute(makeNode({ terminalId: 'tests', command: 'bun test' }), makeExec());

    expect(chatNotifier.systemMessage).toHaveBeenCalledWith(
      'job-1',
      expect.stringContaining('tests'),
    );
  });

  it('prefixes "cd <escaped-cwd> &&" when cwd is set', async () => {
    const sessionResolver = {
      resolveOrCreate: vi.fn().mockResolvedValue({ sessionId: 's-3', created: false }),
      write: vi.fn(),
      injectEnv: vi.fn(),
    };
    const exec = new TerminalNodeExecutor({
      sessionResolver,
      chatNotifier: { systemMessage: vi.fn() },
    });
    const node = makeNode({ terminalId: 'terminal_1', cwd: '/home/some user', command: 'pwd' });
    await exec.execute(node, makeExec());

    expect(sessionResolver.write).toHaveBeenCalledWith(
      's-3',
      "cd '/home/some user' && pwd\r",
    );
  });

  it('skips the cd prefix when cwd is empty or undefined', async () => {
    const sessionResolver = {
      resolveOrCreate: vi.fn().mockResolvedValue({ sessionId: 's-4', created: false }),
      write: vi.fn(),
      injectEnv: vi.fn(),
    };
    const exec = new TerminalNodeExecutor({
      sessionResolver,
      chatNotifier: { systemMessage: vi.fn() },
    });
    await exec.execute(makeNode({ terminalId: 'terminal_1', command: 'pwd' }), makeExec());

    expect(sessionResolver.write).toHaveBeenCalledWith('s-4', 'pwd\r');
  });

  it('defaults terminalId to terminal_1 when not specified', async () => {
    const sessionResolver = {
      resolveOrCreate: vi.fn().mockResolvedValue({ sessionId: 's-5', created: false }),
      write: vi.fn(),
      injectEnv: vi.fn(),
    };
    const exec = new TerminalNodeExecutor({
      sessionResolver,
      chatNotifier: { systemMessage: vi.fn() },
    });
    await exec.execute(makeNode({ command: 'ls' }), makeExec());

    expect(sessionResolver.resolveOrCreate).toHaveBeenCalledWith('job-1', 'terminal_1');
  });

  it('throws when no session resolver is wired', async () => {
    const exec = new TerminalNodeExecutor({});
    await expect(
      exec.execute(makeNode({ terminalId: 'terminal_1', command: 'ls' }), makeExec()),
    ).rejects.toThrow(/session resolver not wired/);
  });

  it('falls back to deterministic mode when instructions is set but runAgent is missing', async () => {
    const sessionResolver = {
      resolveOrCreate: vi.fn().mockResolvedValue({ sessionId: 's-1', created: false }),
      write: vi.fn(),
      injectEnv: vi.fn(),
    };
    const exec = new TerminalNodeExecutor({
      sessionResolver,
      chatNotifier: { systemMessage: vi.fn() },
      // runAgent intentionally omitted
    });

    const node = makeNode({ command: 'echo hi', instructions: 'do the thing' });
    await exec.execute(node, makeExec());

    expect(sessionResolver.write).toHaveBeenCalledWith('s-1', 'echo hi\r');
  });
});

describe('TerminalNodeExecutor — deterministic mode output capture', () => {
  function captureDeps(scrollback: string) {
    return {
      sessionResolver: {
        resolveOrCreate: vi.fn().mockResolvedValue({ sessionId: 's-cap', created: false }),
        write: vi.fn(),
        injectEnv: vi.fn(),
      },
      chatNotifier: { systemMessage: vi.fn() },
      terminalManager: { getCleanLog: vi.fn().mockReturnValue(scrollback) },
    };
  }

  // The executor writes the wrapped line (with a freshly generated token) first;
  // we read the token out of that write call and return matching scrollback.
  function wireTokenEcho(deps: ReturnType<typeof captureDeps>, stdout: string, code: number) {
    deps.terminalManager.getCleanLog.mockImplementation(() => {
      const writes = deps.sessionResolver.write.mock.calls.map(c => c[1] as string);
      const wrapped = writes.find(w => w.includes('__RUNHQ_BOC_'));
      if (!wrapped) return '';
      const tok = wrapped.match(/__RUNHQ_BOC_([0-9a-f]+)__/)![1];
      return `__RUNHQ_BOC_${tok}__\n${stdout}\n__RUNHQ_EOC_${tok}__${code}__\n$ `;
    });
  }

  it('captures stdout into output and parses exitCode when terminalManager is wired', async () => {
    const deps = captureDeps('');
    wireTokenEcho(deps, 'RESUME', 0);
    const exec = new TerminalNodeExecutor(deps);
    const result = await exec.execute(makeNode({ command: 'echo RESUME', captureOutput: true }), makeExec());

    const written = deps.sessionResolver.write.mock.calls.map(c => c[1]).join('');
    expect(written).toContain('__RUNHQ_BOC_');
    expect(written).toContain("printf '__RUNHQ_EOC_");
    expect(result).toMatchObject({ output: 'RESUME', exitCode: 0, sessionId: 's-cap' });
    expect((result as any).timedOut).toBeUndefined();
  });

  it('captures NEW with a non-zero exit code', async () => {
    const deps = captureDeps('');
    wireTokenEcho(deps, 'NEW', 3);
    const exec = new TerminalNodeExecutor(deps);
    const result = await exec.execute(makeNode({ command: 'check.sh', captureOutput: true }), makeExec());
    expect(result).toMatchObject({ output: 'NEW', exitCode: 3 });
  });

  it('fire-and-forget (output empty) when captureOutput is unset and terminalManager is absent', async () => {
    const sessionResolver = {
      resolveOrCreate: vi.fn().mockResolvedValue({ sessionId: 's-nofb', created: false }),
      write: vi.fn(),
      injectEnv: vi.fn(),
    };
    const exec = new TerminalNodeExecutor({ sessionResolver, chatNotifier: { systemMessage: vi.fn() } });
    const result = await exec.execute(makeNode({ command: 'ls' }), makeExec());

    expect(sessionResolver.write).toHaveBeenCalledWith('s-nofb', 'ls\r');
    expect(result).toMatchObject({ output: '', exitCode: null });
  });

  it('throws when captureOutput is true but no terminalManager is wired', async () => {
    const sessionResolver = {
      resolveOrCreate: vi.fn().mockResolvedValue({ sessionId: 's-x', created: false }),
      write: vi.fn(),
      injectEnv: vi.fn(),
    };
    const exec = new TerminalNodeExecutor({ sessionResolver, chatNotifier: { systemMessage: vi.fn() } });
    await expect(
      exec.execute(makeNode({ command: 'check.sh', captureOutput: true }), makeExec()),
    ).rejects.toThrow(/captureOutput is enabled but no terminal manager/);
  });

  it('times out to partial output + exitCode null when the end sentinel never appears', async () => {
    const deps = captureDeps('');
    deps.terminalManager.getCleanLog.mockImplementation(() => {
      const wrapped = (deps.sessionResolver.write.mock.calls.map(c => c[1] as string)
        .find(w => w.includes('__RUNHQ_BOC_'))) ?? '';
      const tok = wrapped.match(/__RUNHQ_BOC_([0-9a-f]+)__/)?.[1];
      return tok ? `__RUNHQ_BOC_${tok}__\nworking...` : '';
    });
    const exec = new TerminalNodeExecutor(deps);
    const ac = new AbortController();
    const resultPromise = exec.execute(makeNode({ command: 'sleep 999', captureOutput: true }), makeExec({ signal: ac.signal }));
    ac.abort();
    const result = await resultPromise;
    expect(result).toMatchObject({ output: 'working...', exitCode: null, timedOut: true });
  });

  it('defaults to fire-and-forget when captureOutput is unset, even with terminalManager wired', async () => {
    const deps = captureDeps('');                  // terminalManager IS wired
    const exec = new TerminalNodeExecutor(deps);
    const result = await exec.execute(makeNode({ command: 'claude --name task:x' }), makeExec());

    // Plain command written (no sentinels); returns immediately.
    expect(deps.sessionResolver.write).toHaveBeenCalledWith('s-cap', 'claude --name task:x\r');
    const written = deps.sessionResolver.write.mock.calls.map(c => c[1]).join('');
    expect(written).not.toContain('__RUNHQ_BOC_');
    expect(result).toMatchObject({ output: '', exitCode: null });
  });
});


// ---------------------------------------------------------------------------
// Agentic-mode tests — verify the executor's contract with AgentRun.
// ---------------------------------------------------------------------------

describe('TerminalNodeExecutor — agentic mode', () => {
  it('calls runAgent with workflow-node surface when instructions is set', async () => {
    const deps = makeAgenticDeps();
    const exec = new TerminalNodeExecutor(deps);
    const result = await exec.execute(agenticNode(), makeAgenticExec());

    expect(deps.runAgent).toHaveBeenCalledTimes(1);
    const call = deps.record.calls[0]!;
    expect(call.surface).toBe('workflow-node');
    expect(call.jobId).toBe('job-1');
    expect(result).toMatchObject({ takenEdgeId: 'eOk' });
  });

  it('auto-captures the node\'s terminal output as `.output` (deterministic-shape parity)', async () => {
    // Regression: an agentic fetch-titles node provided
    // `{titles: [...]}` while the downstream codex command referenced
    // `{{node.output}}` → templating: unresolved reference. The agentic
    // path must always expose `.output` like the deterministic path does.
    const deps = makeAgenticDeps();
    deps.terminalManager.getCleanLog = vi.fn()
      .mockReturnValueOnce('PRE-EXISTING SCROLLBACK') // start-of-node snapshot
      .mockReturnValue('PRE-EXISTING SCROLLBACK$ curl …\n["title one","title two"]\n');
    const exec = new TerminalNodeExecutor(deps);
    const result = (await exec.execute(agenticNode(), makeAgenticExec())) as Record<string, unknown>;

    expect(result.output).toBe('$ curl …\n["title one","title two"]\n');
    expect(result.takenEdgeId).toBe('eOk'); // routing fields preserved
  });

  it('agent-provided provide_output fields win over the auto-captured output on collision', async () => {
    const deps = makeAgenticDeps();
    deps.terminalManager.getCleanLog = vi.fn()
      .mockReturnValueOnce('')
      .mockReturnValue('raw transcript noise');
    // Call provide_output from inside the agent run, exactly like a live loop.
    const baseRunAgent = deps.runAgent;
    deps.runAgent = vi.fn(async (opts: any) => {
      const provideTool = (opts.additionalTools ?? []).find(
        (t: any) => t.definition.name === 'provide_output',
      );
      await provideTool.handle({ data: { output: 'clean JSON the agent provided', titles: ['a'] } });
      return baseRunAgent(opts);
    });
    const exec = new TerminalNodeExecutor(deps);
    const result = (await exec.execute(agenticNode(), makeAgenticExec())) as Record<string, unknown>;

    expect(result.output).toBe('clean JSON the agent provided');
    expect(result.titles).toEqual(['a']);
  });

  it('redacts secrets from the auto-captured output', async () => {
    const deps = makeAgenticDeps();
    deps.terminalManager.getCleanLog = vi.fn()
      .mockReturnValueOnce('')
      .mockReturnValue('login with hunter2 done\n');
    const exec = new TerminalNodeExecutor(deps);
    const redactor = { redact: (s: string) => s.replaceAll('hunter2', '[REDACTED:PW]') };
    const result = (await exec.execute(
      agenticNode(),
      makeAgenticExec({ secrets: { PW: 'hunter2' }, redactor }),
    )) as Record<string, unknown>;

    expect(result.output).toBe('login with [REDACTED:PW] done\n');
  });

  it('exposes terminal_run + terminal_read as node-scoped additionalTools', async () => {
    const deps = makeAgenticDeps();
    const exec = new TerminalNodeExecutor(deps);
    await exec.execute(agenticNode({ terminalId: 'tests' }), makeAgenticExec());

    const toolNames = (deps.record.calls[0]!.additionalTools ?? []).map(t => t.definition.name);
    expect(toolNames).toEqual(expect.arrayContaining(['terminal_run', 'terminal_read']));
  });

  it('terminal_run wraps the command with sentinels, keeps the cwd prefix, and returns output + exit code', async () => {
    const deps = makeAgenticDeps();
    wireAgenticTokenEcho(deps, 'hello', 0);
    const exec = new TerminalNodeExecutor(deps);
    await exec.execute(agenticNode({ cwd: '/some/path' }), makeAgenticExec());

    const runTool = (deps.record.calls[0]!.additionalTools ?? []).find(t => t.definition.name === 'terminal_run');
    expect(runTool).toBeDefined();
    const result = await runTool!.handle({ command: 'ls' });

    const written = deps.sessionResolver.write.mock.calls.map((c: unknown[]) => c[1] as string).join('');
    expect(written).toContain('cd /some/path && ls');
    expect(written).toContain('__RUNHQ_BOC_');
    expect(String((result as any).output)).toContain('exit code 0');
    expect(String((result as any).output)).toContain('hello');
  });

  it('terminal_run reports still-running with partial output when the command outlives the wait', async () => {
    const deps = makeAgenticDeps();
    // Begin sentinel echoes, end sentinel never arrives (command never exits).
    deps.terminalManager.getCleanLog = vi.fn(() => {
      const writes = deps.sessionResolver.write.mock.calls.map((c: unknown[]) => c[1] as string);
      const wrapped = writes.find(w => w.includes('__RUNHQ_BOC_'));
      const tok = wrapped?.match(/__RUNHQ_BOC_([0-9a-f]+)__/)?.[1];
      return tok ? `__RUNHQ_BOC_${tok}__\nworking...` : '';
    });
    const ac = new AbortController();
    const exec = new TerminalNodeExecutor(deps);
    await exec.execute(agenticNode(), makeAgenticExec({ signal: ac.signal }));

    const runTool = (deps.record.calls[0]!.additionalTools ?? []).find(t => t.definition.name === 'terminal_run');
    const resultPromise = runTool!.handle({ command: 'sleep 999' });
    ac.abort(); // stands in for the deadline — same pollForOutput exit path
    const result = await resultPromise;
    const out = String((result as any).output);
    expect(out).toContain('still running');
    expect(out).toContain('working...');
    expect(out).toContain('terminal_read');
  });

  it('terminal_run background:true fire-and-forgets without sentinels', async () => {
    const deps = makeAgenticDeps();
    const exec = new TerminalNodeExecutor(deps);
    await exec.execute(agenticNode(), makeAgenticExec());

    const runTool = (deps.record.calls[0]!.additionalTools ?? []).find(t => t.definition.name === 'terminal_run');
    const result = await runTool!.handle({ command: 'npm run dev', background: true });
    expect(deps.sessionResolver.write).toHaveBeenCalledWith('s-1', 'npm run dev\r');
    const written = deps.sessionResolver.write.mock.calls.map((c: unknown[]) => c[1] as string).join('');
    expect(written).not.toContain('__RUNHQ_BOC_');
    expect((result as any).success).toBe(true);
  });

  it('terminal_read returns only output produced after the node started (delta)', async () => {
    let log = 'stale history';
    const deps = makeAgenticDeps();
    deps.terminalManager.getCleanLog = vi.fn(() => log);
    const exec = new TerminalNodeExecutor(deps);
    await exec.execute(agenticNode(), makeAgenticExec());

    const readTool = (deps.record.calls[0]!.additionalTools ?? []).find(t => t.definition.name === 'terminal_read');
    log = 'stale history\nsome output';
    const result = await readTool!.handle({});
    expect(result).toMatchObject({ success: true, output: '\nsome output' });

    // Nothing new since → explicit empty marker, not a re-send.
    const again = await readTool!.handle({});
    expect(again).toMatchObject({ success: true, output: '(no new output)' });
  });

  it('includes modify_workflow in toolPolicy when flags.allowAgentModification !== false', async () => {
    const engine = {
      getJobDefinition: vi.fn().mockReturnValue({ flags: { allowAgentModification: true }, nodes: [], edges: [] }),
      registerActiveLoop: vi.fn(),
      deregisterActiveLoop: vi.fn(),
      getActiveLoop: vi.fn(),
      emitWorkflowEvent: vi.fn(),
      getRunState: vi.fn(),
    };
    const deps = makeAgenticDeps({ engine, workflowService: { getJobWorkflow: vi.fn(), saveJobWorkflow: vi.fn(), validate: vi.fn() } });
    const exec = new TerminalNodeExecutor(deps);
    await exec.execute(agenticNode(), makeAgenticExec({ engine }));

    const include = (deps.record.calls[0]!.toolPolicy as { include?: readonly string[] }).include ?? [];
    expect(include).toContain('modify_workflow');
  });

  it('excludes modify_workflow from toolPolicy when flags.allowAgentModification === false', async () => {
    const engine = {
      getJobDefinition: vi.fn().mockReturnValue({ flags: { allowAgentModification: false }, nodes: [], edges: [] }),
      registerActiveLoop: vi.fn(),
      deregisterActiveLoop: vi.fn(),
      getActiveLoop: vi.fn(),
      emitWorkflowEvent: vi.fn(),
      getRunState: vi.fn(),
    };
    const deps = makeAgenticDeps({ engine, workflowService: { getJobWorkflow: vi.fn(), saveJobWorkflow: vi.fn(), validate: vi.fn() } });
    const exec = new TerminalNodeExecutor(deps);
    await exec.execute(agenticNode(), makeAgenticExec({ engine }));

    const include = (deps.record.calls[0]!.toolPolicy as { include?: readonly string[] }).include ?? [];
    expect(include).not.toContain('modify_workflow');
  });

  it('writes the initial Command to the PTY before invoking runAgent when both Command and Instructions are set', async () => {
    const deps = makeAgenticDeps();
    const exec = new TerminalNodeExecutor(deps);
    const node = agenticNode({ command: 'claude' });
    await exec.execute(node, makeAgenticExec());

    expect(deps.sessionResolver.write).toHaveBeenNthCalledWith(1, 's-1', 'claude\r');
    expect(deps.runAgent).toHaveBeenCalledTimes(1);
  });

  it('renders {{...}} placeholders in instructions before passing to AgentRun', async () => {
    const deps = makeAgenticDeps();
    const exec = new TerminalNodeExecutor(deps);
    await exec.execute(
      agenticNode({ instructions: 'Implement {{$job.taskTitle}}.' }),
      makeAgenticExec({ ctx: { $trigger: {}, $job: { taskTitle: 'Refactor login' } } }),
    );

    const stepInstructions = deps.record.calls[0]!.promptLayers?.stepInstructions ?? '';
    expect(stepInstructions).toContain('Implement Refactor login.');
    expect(stepInstructions).not.toContain('{{$job.taskTitle}}');
  });

  it('passes outgoingEdges through to AgentRun for the dynamic route() tool', async () => {
    const deps = makeAgenticDeps();
    const exec = new TerminalNodeExecutor(deps);
    const outgoing = [
      { id: 'eA', source: 'n1', target: 'n2', data: { description: 'good' } },
      { id: 'eB', source: 'n1', target: 'n3', data: { description: 'bad' } },
    ];
    await exec.execute(
      agenticNode(),
      makeAgenticExec({ getOutgoingEdges: vi.fn().mockReturnValue(outgoing) }),
    );

    const passed = deps.record.calls[0]!.outgoingEdges;
    expect(passed).toEqual(outgoing);
  });

  it('forwards chatPoster through hooks', async () => {
    const chatPoster = { post: vi.fn().mockReturnValue(true) };
    const deps = makeAgenticDeps({ chatPoster });
    const exec = new TerminalNodeExecutor(deps);
    await exec.execute(agenticNode(), makeAgenticExec());

    expect(deps.record.calls[0]!.hooks?.chatPoster).toBe(chatPoster);
  });

  it('throws when resolveAgent returns null', async () => {
    const deps = makeAgenticDeps({ resolveAgent: vi.fn(() => null) });
    const exec = new TerminalNodeExecutor(deps);
    await expect(
      exec.execute(agenticNode(), makeAgenticExec()),
    ).rejects.toThrow(/agent .* not found/);
  });
});

// ---------------------------------------------------------------------------
// Node-scoped tool builders — driven directly (small timings injectable).
// ---------------------------------------------------------------------------

function makeToolCtx(over: Partial<AgenticTerminalToolContext> = {}): AgenticTerminalToolContext & {
  sessionResolver: { resolveOrCreate: ReturnType<typeof vi.fn>; write: ReturnType<typeof vi.fn> };
} {
  return {
    sessionResolver: {
      resolveOrCreate: vi.fn().mockResolvedValue({ sessionId: 's-1', created: false }),
      write: vi.fn(),
      injectEnv: vi.fn(),
    },
    terminalManager: { getCleanLog: vi.fn().mockReturnValue('') },
    sessionId: 's-1',
    terminalId: 'terminal_1',
    cwd: undefined,
    cursor: { pos: 0 },
    pollIntervalMs: 5,
    quietMs: 30,
    ...over,
  } as any;
}

describe('agentic terminal tool builders — delta reads', () => {
  it('resets the cursor with a truncation note when the scrollback shrank (eviction)', async () => {
    const ctx = makeToolCtx({ cursor: { pos: 500 }, terminalManager: { getCleanLog: vi.fn().mockReturnValue('tail') } });
    const tool = buildTerminalReadTool(ctx);
    const result = await tool.handle({});
    expect(String((result as any).output)).toContain('truncated');
    expect(String((result as any).output)).toContain('tail');
    expect(ctx.cursor.pos).toBe(4);
  });

  it('tail-caps a huge delta and says so', async () => {
    const big = 'x'.repeat(20_000);
    const ctx = makeToolCtx({ terminalManager: { getCleanLog: vi.fn().mockReturnValue(big) } });
    const tool = buildTerminalReadTool(ctx);
    const result = await tool.handle({});
    const out = String((result as any).output);
    expect(out).toContain('truncated to the last 16000 characters');
    expect(out.length).toBeLessThan(16_200);
  });

  it('applies the redactor to tool output', async () => {
    const ctx = makeToolCtx({
      terminalManager: { getCleanLog: vi.fn().mockReturnValue('token=HUSH123 ok') },
      redact: (s: string) => s.replaceAll('HUSH123', '[redacted]'),
    });
    const tool = buildTerminalReadTool(ctx);
    const result = await tool.handle({});
    expect(String((result as any).output)).toBe('token=[redacted] ok');
  });

  it('terminal_read wait_seconds blocks until new output settles, then returns the delta', async () => {
    let log = '';
    const ctx = makeToolCtx({ terminalManager: { getCleanLog: vi.fn(() => log) } });
    const tool = buildTerminalReadTool(ctx);
    setTimeout(() => { log = 'finally done'; }, 20);
    const t0 = Date.now();
    const result = await tool.handle({ wait_seconds: 30 });
    expect(Date.now() - t0).toBeLessThan(5_000); // returned on quiescence, not the 30s deadline
    expect(result).toMatchObject({ success: true, output: 'finally done' });
  });

  it('terminal_read wait is interrupted promptly by the run abort signal', async () => {
    const ac = new AbortController();
    const ctx = makeToolCtx({
      terminalManager: { getCleanLog: vi.fn().mockReturnValue('') },
      signal: ac.signal,
    });
    const tool = buildTerminalReadTool(ctx);
    setTimeout(() => ac.abort(), 15);
    const t0 = Date.now();
    const result = await tool.handle({ wait_seconds: 60 });
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(result).toMatchObject({ success: true, output: '(no new output)' });
  });
});

describe('buildTerminalInterruptTool', () => {
  it('sends Ctrl-C (\\x03) to the session and reports recovery', async () => {
    const writes: Array<[string, string]> = [];
    const ctx: AgenticTerminalToolContext = {
      sessionResolver: {
        resolveOrCreate: vi.fn(),
        write: vi.fn((sid: string, data: string) => { writes.push([sid, data]); }),
      } as never,
      terminalManager: { getCleanLog: vi.fn(() => '$ ') } as never,
      sessionId: 's-1',
      terminalId: 'terminal_1',
      cwd: undefined,
      cursor: { pos: 0 },
    };
    const tool = buildTerminalInterruptTool(ctx);
    const r = await tool.handle({});
    expect(r.success).toBe(true);
    // Exactly one write, and it is the raw Ctrl-C byte (no trailing CR).
    expect(writes).toEqual([['s-1', '\x03']]);
    expect(r.output).toMatch(/Ctrl-C/);
  });
});
