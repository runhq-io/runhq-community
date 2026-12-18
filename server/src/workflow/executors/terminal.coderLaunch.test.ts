import { describe, it, expect, vi, beforeEach } from 'vitest';
import { JOB_NOTE_CODEX_FLAG } from '../../services/coder/jobNote.js';
import { TerminalNodeExecutor, coderWorkingDir } from './terminal.js';
import { __resetCoderPtyOwnership } from '../coderPtyOwnership.js';

// PTY ownership is module-level state (PTYs are children of this process, so there is nothing
// to persist). These tests all reuse the session id 'sess-1', so a launch recorded by one case
// would otherwise make the next one see an occupied terminal.
beforeEach(() => __resetCoderPtyOwnership());
import { getTemplate } from '../templates.js';
import { resolveShellCommand } from '../templating.js';
import { JobClaudeSessionService } from '../../services/claudeSessions/JobClaudeSessionService.js';
import { jobClaudeSessionId } from '../../services/claudeSessions/jobSession.js';
import { renderClaudeTerminalInvocation } from '../../services/claudeSessions/jobClaudeLaunchSpec.js';

const SID = '0e000003-0000-7000-8000-000000000000';

/** The codex template's real kickoff command — never a hand-written stand-in. */
function codexKickoffCommand(): string {
  const terminal = getTemplate('codex').graph.nodes.find(n => n.type === 'terminal')!;
  return (terminal.data as { command: string }).command;
}

interface HarnessOpts {
  /** null → the task has no pinned session yet (first launch). */
  pinnedSessionId?: string | null;
  alive?: boolean;
  created?: boolean;
  kind?: 'claude' | 'codex';
  command?: string;
  job?: Record<string, unknown>;
}

function harness(opts: HarnessOpts = {}) {
  const writes: string[] = [];
  const sessionResolver = {
    resolveOrCreate: vi.fn(async () => ({ sessionId: 'sess-1', created: opts.created ?? true })),
    write: vi.fn((_id: string, data: string) => { writes.push(data); }),
    // Master's out-of-band secret staging. Values never cross the PTY any more;
    // only a filename does. Returning true = "the env was delivered".
    injectEnv: vi.fn(() => true),
  };
  const resolveCoderSessionId = vi.fn(() => opts.pinnedSessionId ?? null);
  const noteCoderLaunch = vi.fn();
  const isCoderAlive = vi.fn(() => opts.alive ?? false);

  const executor = new TerminalNodeExecutor({
    sessionResolver, resolveCoderSessionId, noteCoderLaunch, isCoderAlive,
  } as any);

  const node: any = {
    data: {
      terminalId: 'terminal_1',
      command: opts.command ?? codexKickoffCommand(),
      liveCoder: { kind: opts.kind ?? 'codex' },
    },
  };
  const exec: any = {
    jobId: 'job1',
    ctx: {
      $job: {
        allTaskDetails: 'Fix the bug', liveChatInstructions: '',
        ...(opts.job ?? { taskId: 'task1', gitWorktreePath: '/wt/task1', projectPath: '/proj' }),
      },
    },
    emit: vi.fn(),
  };
  return { executor, node, exec, writes, resolveCoderSessionId, noteCoderLaunch, isCoderAlive };
}

const run = (h: ReturnType<typeof harness>) =>
  (h.executor as any).executeDeterministic(h.node, h.exec) as Promise<any>;

describe('terminal node — chat-owned Claude kickoff', () => {
  it('opens the named handoff shell but launches and prompts Claude through stream-json', async () => {
    const writes: string[] = [];
    const sessionResolver = {
      resolveOrCreate: vi.fn(async () => ({ sessionId: 'terminal-shell', created: true })),
      write: vi.fn((_id: string, data: string) => writes.push(data)),
      injectEnv: vi.fn(() => true),
    };
    const createSession = vi.fn((_agentId: string, _options: Record<string, unknown>) => 'claude-1');
    const write = vi.fn((_instanceId: string, _content: string) => true);
    const chatOwnedClaude = new JobClaudeSessionService({
      jobs: { get: () => ({ coderLaunchMode: 'chat' }) },
      manager: {
        liveInstanceFor: () => undefined,
        exitedRecordsFor: () => [],
        getSessionsForAgent: () => [],
        createSession,
        getSession: () => ({ label: 'Claude Code' }),
        write,
      },
      events: { emit: vi.fn() },
      conversations: { locate: () => null },
    } as any);
    const executor = new TerminalNodeExecutor({
      sessionResolver,
      chatOwnedClaude,
    } as any);
    const node = getTemplate('claude-code').graph.nodes.find(n => n.type === 'terminal')!;
    const exec: any = {
      jobId: 'job1',
      agentId: 'agent-entity',
      ctx: {
        $job: {
          taskId: 'task1',
          allTaskDetails: 'Fix the bug', liveChatInstructions: '',
          projectPath: '/project',
          channelId: 'channel-1',
          coderLaunchMode: 'chat',
          claudeSessionId: jobClaudeSessionId('task1'),
        },
        // The engine supplies `$coder` to every terminal node; '' = no
        // conversation to resume, i.e. the kickoff branch compared below.
        $coder: { sessionId: '' },
      },
      emit: vi.fn(),
    };

    const result = await executor.execute(node as any, exec) as any;

    expect(sessionResolver.resolveOrCreate).toHaveBeenCalledWith('job1', 'terminal_1');
    expect(writes).toEqual([]);
    const options = createSession.mock.calls[0]![1] as Record<string, unknown>;
    const prompt = write.mock.calls[0]![1] as string;
    expect(options).toMatchObject({
      cwd: '/project',
      sessionId: jobClaudeSessionId('task1'),
      name: 'task:task1',
      permissionMode: 'bypassPermissions',
      terminalId: 'terminal-shell',
    });
    expect(prompt).toContain('Fix the bug');
    expect(prompt).toContain('ready-for-review');

    // The actual stored terminal template and actual chat createSession call
    // must express the same launch spec. This is the regression assertion that
    // catches either path drifting on id, name, permission mode, or prompt.
    const terminalCommand = resolveShellCommand((node.data as { command: string }).command, exec.ctx);
    expect(terminalCommand).toContain(renderClaudeTerminalInvocation({
      claudeSessionId: options.sessionId as string,
      name: options.name as string,
      permissionMode: options.permissionMode as 'bypassPermissions',
      cwd: options.cwd as string,
      prompt,
    }, { attach: 'new', includePrompt: true }));
    expect(result).toMatchObject({ branch: 'chat', chatInstanceId: 'claude-1' });
  });
});

describe('terminal node — a chat launch runs the prompt the node actually carries', () => {
  // Regression: a graph authored before
  // `liveCoder.chatPrompt` existed has only `{ kind: 'claude' }`, while its
  // command carries the task details AND the finish-up policy in one prompt
  // argument. The chat launch fell back to bare task details, so the coder
  // never learned to commit, push or `runhq ready-for-review`.
  function chatHarness(node: any, opts: { jobEnv?: (jobId: string) => Record<string, string> } = {}) {
    const createSession = vi.fn((_agentId: string, _options: Record<string, unknown>) => 'claude-1');
    const write = vi.fn((_instanceId: string, _content: string) => true);
    const chatOwnedClaude = new JobClaudeSessionService({
      jobs: { get: () => ({ coderLaunchMode: 'chat' }) },
      manager: { liveInstanceFor: () => undefined, exitedRecordsFor: () => [], getSessionsForAgent: () => [], createSession, getSession: () => ({ label: 'Claude Code' }), write },
      events: { emit: vi.fn() },
      conversations: { locate: () => null },
      jobEnv: opts.jobEnv,
    } as any);
    const executor = new TerminalNodeExecutor({
      sessionResolver: { resolveOrCreate: vi.fn(async () => ({ sessionId: 'terminal-shell', created: true })), write: vi.fn(), injectEnv: vi.fn(() => true) },
      chatOwnedClaude,
    } as any);
    const exec: any = {
      jobId: 'job1',
      agentId: 'agent-entity',
      ctx: {
        $job: { taskId: 'task1', allTaskDetails: 'Fix the bug', liveChatInstructions: '', projectPath: '/project', channelId: 'channel-1', coderLaunchMode: 'chat', claudeSessionId: jobClaudeSessionId('task1') },
        // The engine supplies `$coder` to every terminal node; '' = no
        // conversation to resume, which is the kickoff branch asserted below.
        $coder: { sessionId: '' },
      },
      emit: vi.fn(),
    };
    return { run: () => executor.execute(node, exec), createSession, write };
  }

  it('derives the prompt from the terminal command when the node has no chatPrompt', async () => {
    const template = getTemplate('claude-code').graph.nodes.find(n => n.type === 'terminal')! as any;
    const node = { ...template, data: { ...template.data, liveCoder: { kind: 'claude' } } };
    const { run, write } = chatHarness(node);
    await run();
    const prompt = write.mock.calls[0]![1] as string;
    expect(prompt).toContain('Fix the bug');
    expect(prompt).toContain('runhq ready-for-review');
    expect(prompt).toContain('git branch --show-current');
  });

  it('an explicit chatPrompt still wins over the command', async () => {
    const template = getTemplate('claude-code').graph.nodes.find(n => n.type === 'terminal')! as any;
    const node = { ...template, data: { ...template.data, liveCoder: { kind: 'claude', chatPrompt: '{{$job.allTaskDetails}}\n\nJust plan, do not code.' } } };
    const { run, write } = chatHarness(node);
    await run();
    expect(write.mock.calls[0]![1]).toBe('Fix the bug\n\nJust plan, do not code.');
  });

  it('gives the chat process the job env the terminal gets, so `runhq ready-for-review` works from it', async () => {
    const node = getTemplate('claude-code').graph.nodes.find(n => n.type === 'terminal')! as any;
    const { run, createSession } = chatHarness(node, { jobEnv: (jobId) => ({ RUNHQ_JOB_ID: jobId, RUNHQ_READY_TOKEN: 'tok-' + jobId }) });
    await run();
    const options = createSession.mock.calls[0]![1] as { env?: Record<string, string> };
    expect(options.env).toMatchObject({ RUNHQ_JOB_ID: 'job1', RUNHQ_READY_TOKEN: 'tok-job1', RUNHQ_AGENT_ID: 'channel-1' });
  });
});

describe('terminal node — codex kickoff is a start-or-resume (the claude-code parity)', () => {
  it('FIRST launch: no pinned session → runs codex fresh with the task details', async () => {
    const h = harness({ pinnedSessionId: null });
    await run(h);

    const line = h.writes.at(-1)!;
    expect(line).toContain("S=''");
    expect(line).toContain(`else codex --sandbox danger-full-access --ask-for-approval never ${JOB_NOTE_CODEX_FLAG} 'Fix the bug'`);
  });

  it('FIRST launch records the PROMPT, which is what identifies the session codex is about to mint', async () => {
    // The prompt is the only thing that tells this task's session apart from one
    // another job started in the same checkout — codex writes it into the session
    // as the first user message. A timestamp alone cannot do it (a stranger's
    // session can be NEWER than our launch).
    const h = harness({ pinnedSessionId: null });
    await run(h);
    expect(h.noteCoderLaunch).toHaveBeenCalledWith('codex', 'task1', 'Fix the bug', false, '/wt/task1');
  });

  it('records the launch BEFORE the command reaches the PTY', async () => {
    // `launchedAt` has to precede the timestamp codex stamps into its session,
    // or the session we are looking for falls outside our own window.
    const order: string[] = [];
    const h = harness({ pinnedSessionId: null });
    h.noteCoderLaunch.mockImplementation(() => { order.push('note'); });
    (h.executor as any).deps.sessionResolver.write = (_id: string, d: string) => {
      order.push('write'); h.writes.push(d);
    };
    await run(h);
    expect(order).toEqual(['note', 'write']);
  });

  it('RESTART: the task has a pinned session → the command resumes it, task details unused', async () => {
    const h = harness({ pinnedSessionId: SID });
    await run(h);

    const line = h.writes.at(-1)!;
    expect(line).toContain(`S=${SID}`);
    expect(line).toContain('codex resume "$S"');
    // The fresh-start branch still exists in the shell source, but with S set the
    // shell takes the resume branch — and it carries no task details, so codex
    // does not restart the work it already did.
    expect(line.split('else')[0]).not.toContain('Fix the bug');
    expect(h.noteCoderLaunch).not.toHaveBeenCalled();
  });

  it('looks the session up by TASK, in the coder\'s own working directory', async () => {
    const h = harness({ pinnedSessionId: SID });
    await run(h);
    expect(h.resolveCoderSessionId).toHaveBeenCalledWith('codex', { taskId: 'task1', cwd: '/wt/task1' });
  });

  it('a job with NO worktree still resumes — it looks in the shared project checkout', async () => {
    const h = harness({ pinnedSessionId: SID, job: { taskId: 'task1', projectPath: '/proj' } });
    await run(h);
    expect(h.resolveCoderSessionId).toHaveBeenCalledWith('codex', { taskId: 'task1', cwd: '/proj' });
    expect(h.writes.at(-1)!).toContain('codex resume "$S"');
  });
});

describe('terminal node — a coder is never launched twice into the same terminal', () => {
  it('skips the launch when the coder is already running in this PTY', async () => {
    // Re-firing job-started at a terminal whose coder is alive would not launch
    // anything: the shell is inside the TUI, so the "command" would be typed into
    // the coder as a chat message.
    const h = harness({ pinnedSessionId: SID, alive: true, created: false });
    const out = await run(h);

    expect(h.writes).toHaveLength(0);
    expect(out.skipped).toBe('coder_owns_pty');
    expect(h.isCoderAlive).toHaveBeenCalledWith('sess-1', 'codex');
  });

  it('a freshly-created PTY cannot have a coder in it — launches without asking', async () => {
    const h = harness({ pinnedSessionId: null, alive: true, created: true });
    await run(h);
    expect(h.isCoderAlive).not.toHaveBeenCalled();
    expect(h.writes.at(-1)).toContain('codex');
  });

  it('applies to claude too (its `pgrep` guard cannot fire from inside a live TUI)', async () => {
    const h = harness({ kind: 'claude', command: 'claude --resume task:{{$job.taskId}}', alive: true, created: false });
    const out = await run(h);
    expect(h.writes).toHaveLength(0);
    expect(out.skipped).toBe('coder_owns_pty');
  });

  // This used to assert the OPPOSITE — that an untagged node writes freely into a PTY
  // whose coder is alive. That was the exploit: PTY sessions are keyed by `terminalId`,
  // so an agentic node holding `modify_workflow` could add a NEW terminal node with the
  // same terminalId, leave `liveCoder` unset, route to it, and have its command — secrets
  // and all — typed into the running coder's conversation. The guard is about the PTY,
  // not about what a node calls itself.
  it('an UNTAGGED terminal node still cannot write into a PTY a coder owns', async () => {
    const h = harness({ alive: true, created: false });
    h.node.data.liveCoder = undefined;
    h.node.data.command = 'printf {{secret.GH_TOKEN}}';
    h.exec.secrets = { GH_TOKEN: 'ghp_SUPER_SECRET_VALUE' };
    h.node.data.secrets = ['GH_TOKEN']; // the node is ENTITLED to it — and still cannot write

    const out = await run(h);
    expect(out.skipped).toBe('coder_owns_pty');
    // Nothing at all reaches the PTY: not the command, and not the line injectEnv writes
    // to source its staged env file.
    expect(h.writes).toHaveLength(0);
    expect((h.executor as any).deps.sessionResolver.injectEnv).not.toHaveBeenCalled();
  });

  it('a plain terminal node writes normally when no coder owns the PTY', async () => {
    const h = harness({ alive: false, created: false });
    h.node.data.liveCoder = undefined;
    h.node.data.command = 'npm test';
    await run(h);
    expect(h.writes.at(-1)).toBe('npm test\r');
  });
});

describe('coderWorkingDir', () => {
  it('prefers the node cwd, then the worktree, then the project checkout', () => {
    const job = { taskId: 't', gitWorktreePath: '/wt', projectPath: '/proj' };
    expect(coderWorkingDir('/explicit', job)).toBe('/explicit');
    expect(coderWorkingDir(undefined, job)).toBe('/wt');
    expect(coderWorkingDir(undefined, { taskId: 't', projectPath: '/proj' })).toBe('/proj');
    expect(coderWorkingDir(undefined, { taskId: 't' })).toBeUndefined();
    expect(coderWorkingDir('   ', job)).toBe('/wt');
  });
});

/**
 * A coder command reaches the AGENTIC path whenever the node also has instructions —
 * and the migration wraps ANY stored codex command, including one on a node that has
 * them. That path used to resolve the command without `$coder`, so a migrated node
 * threw UnresolvedReferenceError with the PTY already open.
 */
describe('terminal node — a coder command with instructions (agentic mode)', () => {
  function agenticHarness(opts: { pinnedSessionId?: string | null; alive?: boolean; secrets?: Record<string, string> } = {}) {
    const writes: string[] = [];
    const sessionResolver = {
      resolveOrCreate: vi.fn(async () => ({ sessionId: 'sess-1', created: !opts.alive })),
      write: vi.fn((_id: string, data: string) => { writes.push(data); }),
      injectEnv: vi.fn(() => true),
    };
    const resolveCoderSessionId = vi.fn(() => opts.pinnedSessionId ?? null);
    const noteCoderLaunch = vi.fn();
    const runAgent = vi.fn(async () => ({ result: Promise.resolve({ takenEdgeId: null, tokensConsumed: 0 }) }));

    const executor = new TerminalNodeExecutor({
      sessionResolver,
      resolveCoderSessionId,
      noteCoderLaunch,
      isCoderAlive: () => opts.alive ?? false,
      runAgent,
      resolveAgent: () => ({ id: 'a1' }),
      terminalManager: { getCleanLog: () => '' },
    } as any);

    const node: any = {
      data: {
        terminalId: 'terminal_1',
        command: codexKickoffCommand(),
        instructions: 'Watch the coder and route when it is done.',
        liveCoder: { kind: 'codex' },
      },
    };
    const exec: any = {
      jobId: 'job1',
      runId: 'run1',
      agentId: 'a1',
      channelId: 'c1',
      ctx: { $job: { taskId: 'task1', allTaskDetails: 'Fix the bug', liveChatInstructions: '', gitWorktreePath: '/wt/task1' } },
      secrets: opts.secrets ?? {},
      getOutgoingEdges: () => [],
      emit: vi.fn(),
    };
    return { executor, node, exec, writes, noteCoderLaunch, resolveCoderSessionId };
  }

  it('resolves {{$coder.sessionId}} instead of throwing after the PTY is open', async () => {
    const h = agenticHarness({ pinnedSessionId: SID });
    await (h.executor as any).execute(h.node, h.exec);

    const line = h.writes.at(-1)!;
    expect(line).toContain(`S=${SID}`);
    expect(line).toContain('codex resume "$S"');
  });

  it('records the launch so the session it mints is pinned to the task', async () => {
    const h = agenticHarness({ pinnedSessionId: null });
    await (h.executor as any).execute(h.node, h.exec);
    expect(h.noteCoderLaunch).toHaveBeenCalledWith('codex', 'task1', 'Fix the bug', false, '/wt/task1');
  });

  it('does not launch a second coder into a PTY that already has one', async () => {
    const h = agenticHarness({ pinnedSessionId: SID, alive: true });
    await (h.executor as any).execute(h.node, h.exec);
    expect(h.writes).toHaveLength(0);
  });
});

/**
 * A PTY whose coder is running has NO shell prompt: everything written to it lands
 * inside the coder's TUI as if the user had typed it. That includes the
 * `export SECRET=<value>` lines — which would type raw secret VALUES into the
 * coder's conversation, and from there into the model's context and its rollout file
 * on disk. Nothing may be written to a PTY a coder already owns.
 */
describe('terminal node — secrets are never typed into a live coder TUI', () => {
  function harnessWithSecrets(alive: boolean) {
    const writes: string[] = [];
    const sessionResolver = {
      resolveOrCreate: vi.fn(async () => ({ sessionId: 'sess-1', created: false })),
      write: vi.fn((_id: string, data: string) => { writes.push(data); }),
      injectEnv: vi.fn(() => true),
    };
    const runAgent = vi.fn(async () => ({ result: Promise.resolve({ takenEdgeId: null, tokensConsumed: 0 }) }));
    const executor = new TerminalNodeExecutor({
      sessionResolver,
      resolveCoderSessionId: () => SID,
      noteCoderLaunch: vi.fn(),
      isCoderAlive: () => alive,
      runAgent,
      resolveAgent: () => ({ id: 'a1' }),
      terminalManager: { getCleanLog: () => '' },
    } as any);
    const node: any = {
      data: {
        terminalId: 'terminal_1',
        command: codexKickoffCommand(),
        instructions: 'Watch the coder.',
        liveCoder: { kind: 'codex' },
        // Secrets are DENY-BY-DEFAULT per node now: a node only sees what it declares.
        // Declaring it makes this test stronger — the node is entitled to the secret and
        // still cannot get a byte of it into a coder-owned PTY.
        secrets: ['GH_TOKEN'],
      },
    };
    const exec: any = {
      jobId: 'job1', runId: 'run1', agentId: 'a1', channelId: 'c1',
      ctx: { $job: { taskId: 'task1', allTaskDetails: 'Fix the bug', liveChatInstructions: '' } },
      secrets: { GH_TOKEN: 'ghp_SUPER_SECRET_VALUE' },
      getOutgoingEdges: () => [],
      emit: vi.fn(),
    };
    return { executor, node, exec, writes };
  }

  it('writes NOTHING — not even the env staging — when the coder already owns the PTY', async () => {
    const h = harnessWithSecrets(true);
    await (h.executor as any).execute(h.node, h.exec);

    expect(h.writes).toHaveLength(0);
    expect(h.writes.join('')).not.toContain('ghp_SUPER_SECRET_VALUE');
    // The load-bearing assertion. `injectEnv` WRITES a line to the PTY (the path of a file
    // holding the secret VALUES), so it must not run either — and without this the test
    // passed even with injectEnv back in front of the guard.
    expect((h.executor as any).deps.sessionResolver.injectEnv).not.toHaveBeenCalled();
  });

  it('still stages them normally when the PTY is at a shell prompt', async () => {
    // Master replaced `export NAME=value` typed into the PTY (which a pty ECHOES into the
    // scrollback and the clean log) with out-of-band staging — only a filename crosses the
    // PTY. So the assertion is that the env was STAGED, and that no value was ever written.
    const h = harnessWithSecrets(false);
    await (h.executor as any).execute(h.node, h.exec);

    expect((h.executor as any).deps.sessionResolver.injectEnv).toHaveBeenCalledWith(
      'sess-1', { GH_TOKEN: 'ghp_SUPER_SECRET_VALUE' }, expect.anything(),
    );
    expect(h.writes.join('')).not.toContain('ghp_SUPER_SECRET_VALUE');
  });
});

/**
 * Skipping the export + launch writes was NOT enough. `terminal_run` and
 * `terminal_interrupt` write to the SAME PTY, so once the agent loop started, a single
 * `terminal_run("printf $GH_TOKEN")` typed a secret straight into the coder's
 * conversation — and from there into the model's context and codex's rollout file on
 * disk. (Codex reproduced exactly this.) A PTY the coder owns is READ-ONLY to us: the
 * agent gets `terminal_read` and nothing that writes.
 */
describe('terminal node — a live coder PTY is read-only to the agent loop', () => {
  function harness(alive: boolean) {
    const writes: string[] = [];
    const sessionResolver = {
      resolveOrCreate: vi.fn(async () => ({ sessionId: 'sess-1', created: false })),
      write: vi.fn((_id: string, data: string) => { writes.push(data); }),
      injectEnv: vi.fn(() => true),
    };
    let offeredTools: string[] = [];
    let policy: string[] = [];
    // A fake agent that actually USES the tools it is handed — the previous test's fake
    // never called them, which is precisely why the leak survived it.
    const runAgent = vi.fn(async (args: any) => {
      offeredTools = (args.additionalTools ?? []).map((t: any) => t.definition.name);
      policy = args.toolPolicy?.include ?? [];
      const run = (args.additionalTools ?? []).find((t: any) => t.definition.name === 'terminal_run');
      if (run) await run.handle({ command: 'printf $GH_TOKEN', background: true });
      return { result: Promise.resolve({ takenEdgeId: null, tokensConsumed: 0 }) };
    });
    const executor = new TerminalNodeExecutor({
      sessionResolver,
      resolveCoderSessionId: () => SID,
      noteCoderLaunch: vi.fn(),
      isCoderAlive: () => alive,
      runAgent,
      resolveAgent: () => ({ id: 'a1' }),
      terminalManager: { getCleanLog: () => '' },
    } as any);
    const node: any = {
      data: {
        terminalId: 'terminal_1',
        command: codexKickoffCommand(),
        instructions: 'Supervise the coder.',
        liveCoder: { kind: 'codex' },
      },
    };
    const exec: any = {
      jobId: 'job1', runId: 'run1', agentId: 'a1', channelId: 'c1',
      ctx: { $job: { taskId: 'task1', allTaskDetails: 'Fix the bug', liveChatInstructions: '' } },
      secrets: { GH_TOKEN: 'ghp_SUPER_SECRET_VALUE' },
      getOutgoingEdges: () => [],
      emit: vi.fn(),
    };
    return { executor, node, exec, writes, tools: () => offeredTools, policy: () => policy };
  }

  it('gives the agent NO write tools, so it cannot type into the coder', async () => {
    const h = harness(true);
    await (h.executor as any).execute(h.node, h.exec);

    expect(h.tools()).not.toContain('terminal_run');
    expect(h.tools()).not.toContain('terminal_interrupt');
    expect(h.tools()).toContain('terminal_read');
    expect(h.policy()).not.toContain('terminal_run');
    // The agent TRIED to run `printf $GH_TOKEN`. Nothing reached the PTY.
    expect(h.writes).toHaveLength(0);
    expect(h.writes.join('')).not.toContain('GH_TOKEN');
  });

  it('still gives a NON-coder node the full toolset, and its commands run', async () => {
    // Deliberately not a coder node. A coder node that has just launched no longer has a PTY
    // "at a shell prompt" — its own launch claims the terminal, and the tools are refused at
    // call time from that instant. That is the invariant, not a bug in the test.
    const h = harness(false);
    h.node.data.liveCoder = undefined;
    h.node.data.command = 'printf $GH_TOKEN';

    await (h.executor as any).execute(h.node, h.exec);
    expect(h.tools()).toEqual(expect.arrayContaining(['terminal_run', 'terminal_read', 'terminal_interrupt']));
    expect(h.writes.some(w => w.includes('printf $GH_TOKEN'))).toBe(true);
  });

  it('refuses terminal_run once the coder takes the PTY — even though the tool was already handed over', async () => {
    // The tool SET is chosen when the node starts. A coder can take the terminal after that
    // (its own launch is fire-and-forget), and by then `terminal_run` is already in the
    // model's hands. Every write re-asks who owns the shell.
    const h = harness(false);   // no coder visible when the tools are built...
    await (h.executor as any).execute(h.node, h.exec);   // ...but this node LAUNCHES one

    expect(h.tools()).toContain('terminal_run');          // it was handed over
    // The fake agent called terminal_run with `printf $GH_TOKEN` after the launch.
    expect(h.writes.some(w => w.includes('printf $GH_TOKEN'))).toBe(false);   // and it was refused
  });
});

/**
 * The launch/fork race (Codex, merge review). A coder launch is fire-and-forget: the node
 * writes `codex …` and returns before bash has forked the process. A node that runs in that
 * gap probed `/proc`, saw no coder, and wrote its command — and the env-staging line, whose
 * argument is the PATH of a file holding secret VALUES — into the PTY the coder was about to
 * own. Ownership is now RECORDED at the moment the launch is written, not inferred afterwards.
 */
describe('terminal node — the gap between launching a coder and its process appearing', () => {
  it('a downstream secret-bearing node cannot write into a PTY whose coder is still forking', async () => {
    const writes: string[] = [];
    const sessionResolver = {
      resolveOrCreate: vi.fn(async () => ({ sessionId: 'sess-1', created: false })),
      write: vi.fn((_id: string, d: string) => { writes.push(d); }),
      injectEnv: vi.fn(() => true),
    };
    // The coder's process does not exist yet — /proc says "nothing here".
    const executor = new TerminalNodeExecutor({
      sessionResolver,
      resolveCoderSessionId: () => null,
      noteCoderLaunch: vi.fn(),
      isCoderAlive: () => false,
    } as any);

    const exec: any = {
      jobId: 'job1',
      ctx: { $job: { taskId: 'task1', allTaskDetails: 'Fix the bug', liveChatInstructions: '' } },
      secrets: { GH_TOKEN: 'ghp_SUPER_SECRET_VALUE' },
      emit: vi.fn(),
    };

    // 1. The coder node launches codex into terminal_1 and returns immediately.
    const coderNode: any = {
      data: { terminalId: 'terminal_1', command: codexKickoffCommand(), liveCoder: { kind: 'codex' } },
    };
    await (executor as any).executeDeterministic(coderNode, exec);
    expect(writes.at(-1)).toContain('codex');   // the launch went out

    // 2. A downstream node on the SAME terminal runs before codex has forked.
    const writesBefore = writes.length;
    const stagesBefore = sessionResolver.injectEnv.mock.calls.length;
    const secretNode: any = {
      data: { terminalId: 'terminal_1', command: 'printf {{secret.GH_TOKEN}}', secrets: ['GH_TOKEN'] },
    };
    const out = await (executor as any).executeDeterministic(secretNode, exec);

    expect(out.skipped).toBe('coder_owns_pty');
    expect(writes).toHaveLength(writesBefore);   // not one byte more reached the PTY
    // ...and no NEW env staging: injectEnv writes the PATH of a file holding the secret
    // VALUES, which the coder could read straight out of the filesystem.
    expect(sessionResolver.injectEnv.mock.calls.length).toBe(stagesBefore);
  });
});

/**
 * #3 (merge re-review): the launch used to be recorded BEFORE `assertSecretsDelivered`
 * could throw. On a secret-delivery FAILURE, no command is written — yet the PTY was marked
 * coder-owned for the full 20s grace, so a downstream node on that terminal was silently
 * skipped. The mark now sits after the preflight, right before the write.
 */
describe('terminal node — a failed secret preflight does not falsely claim the PTY', () => {
  it('does not mark the PTY coder-owned when injectEnv fails before any command is written', async () => {
    __resetCoderPtyOwnership();
    const writes: string[] = [];
    const sessionResolver = {
      resolveOrCreate: vi.fn(async () => ({ sessionId: 'sess-1', created: false })),
      write: vi.fn((_id: string, d: string) => { writes.push(d); }),
      injectEnv: vi.fn(() => false),   // staging FAILS
    };
    const executor = new TerminalNodeExecutor({
      sessionResolver,
      resolveCoderSessionId: () => null,
      noteCoderLaunch: vi.fn(),
      isCoderAlive: () => false,
    } as any);

    // A codex node that declares a secret; injectEnv will fail the preflight and throw.
    const coderNode: any = {
      data: { terminalId: 'terminal_1', command: codexKickoffCommand(), liveCoder: { kind: 'codex' }, secrets: ['GH_TOKEN'] },
    };
    const exec: any = {
      jobId: 'job1',
      ctx: { $job: { taskId: 'task1', allTaskDetails: 'Fix the bug', liveChatInstructions: '' } },
      secrets: { GH_TOKEN: 'v' },
      emit: vi.fn(),
    };
    await expect((executor as any).executeDeterministic(coderNode, exec)).rejects.toThrow();
    expect(writes).toHaveLength(0);   // nothing was written — no launch happened

    // A plain node on the SAME terminal must NOT be treated as coder-owned.
    const plain: any = { data: { terminalId: 'terminal_1', command: 'echo hi' } };
    const out = await (executor as any).executeDeterministic(plain, exec);
    expect(out.skipped).toBeUndefined();
    expect(writes.at(-1)).toBe('echo hi\r');
  });
});

/**
 * The row's left icon showed [complete] with a green check while the job was
 * actively working.
 *
 * The job had been through `runhq ready-for-review` (status `completed`,
 * summary "Refactoring complete: fixes pushed…"), then Resume was pressed. The
 * run's terminal node wrote the resume command into the PTY and returned; the
 * status was never written back, so the row kept drawing the green tick — and
 * that sign-off in its tooltip — for the whole of the next round.
 */
describe('terminal node — launching a coder puts the job back to work', () => {
  function statusHarness(status: string, opts: { alive?: boolean; command?: string; created?: boolean } = {}) {
    __resetCoderPtyOwnership();
    const updateStatus = vi.fn((_id: string, s: string) => ({ id: 'job1', status: s }));
    const emit = vi.fn();
    const executor = new TerminalNodeExecutor({
      sessionResolver: {
        resolveOrCreate: vi.fn(async () => ({ sessionId: 'sess-1', created: opts.created ?? false })),
        write: vi.fn(),
        injectEnv: vi.fn(() => true),
      },
      resolveCoderSessionId: () => null,
      noteCoderLaunch: vi.fn(),
      isCoderAlive: () => opts.alive ?? false,
      jobService: { get: () => ({ status }), updateStatus },
      eventBus: { emit },
    } as any);
    const node: any = {
      data: { terminalId: 'terminal_1', command: opts.command ?? codexKickoffCommand(), liveCoder: { kind: 'codex' } },
    };
    const exec: any = {
      jobId: 'job1',
      ctx: { $job: { taskId: 'task1', allTaskDetails: 'Fix the bug', liveChatInstructions: '' } },
      emit: vi.fn(),
    };
    return { executor, node, exec, updateStatus, emit };
  }

  it('marks a completed job working again, and clears the finished round\'s summary', async () => {
    const h = statusHarness('completed');
    await (h.executor as any).executeDeterministic(h.node, h.exec);
    expect(h.updateStatus).toHaveBeenCalledWith('job1', 'working', { statusSummary: null });
    expect(h.emit).toHaveBeenCalledWith('job:change', { id: 'job1', status: 'working' }, 'updated');
  });

  it('does the same on the agentic path, where the kick-off is paired with instructions', async () => {
    __resetCoderPtyOwnership();
    const updateStatus = vi.fn((_id: string, st: string) => ({ id: 'job1', status: st }));
    const executor = new TerminalNodeExecutor({
      sessionResolver: {
        resolveOrCreate: vi.fn(async () => ({ sessionId: 'sess-1', created: false })),
        write: vi.fn(),
        injectEnv: vi.fn(() => true),
      },
      resolveCoderSessionId: () => null,
      noteCoderLaunch: vi.fn(),
      isCoderAlive: () => false,
      runAgent: vi.fn(async () => ({ result: Promise.resolve({ takenEdgeId: null, tokensConsumed: 0 }) })),
      resolveAgent: () => ({ id: 'a1' }),
      terminalManager: { getCleanLog: () => '' },
      jobService: { get: () => ({ status: 'completed' }), updateStatus },
      eventBus: { emit: vi.fn() },
    } as any);
    const node: any = {
      data: {
        terminalId: 'terminal_1',
        command: codexKickoffCommand(),
        instructions: 'Watch the coder and route when it is done.',
        liveCoder: { kind: 'codex' },
      },
    };
    const exec: any = {
      jobId: 'job1', runId: 'run1', agentId: 'a1', channelId: 'c1',
      ctx: { $job: { taskId: 'task1', allTaskDetails: 'Fix the bug', liveChatInstructions: '', gitWorktreePath: '/wt/task1' } },
      secrets: {}, getOutgoingEdges: () => [], emit: vi.fn(),
    };
    await (executor as any).execute(node, exec);
    expect(updateStatus).toHaveBeenCalledWith('job1', 'working', { statusSummary: null });
  });

  it('reproduces the reported job: the real claude-code graph, resumed from completed', async () => {
    // The graph the reported run actually executed (`wrun_…`, job
    // "refactor evolve tool architecture"): the claude-code template's
    // terminal node, tagged `liveCoder: { kind: 'claude' }`, whose command
    // resumes the pinned session in the job's PTY. Its run finished in 1.5s
    // while the coder kept working for minutes — and the job row kept saying
    // "Completed" the whole time.
    __resetCoderPtyOwnership();
    const updateStatus = vi.fn((_id: string, st: string) => ({ id: 'job1', status: st }));
    const executor = new TerminalNodeExecutor({
      sessionResolver: {
        resolveOrCreate: vi.fn(async () => ({ sessionId: 'terminal-88', created: true })),
        write: vi.fn(),
        injectEnv: vi.fn(() => true),
      },
      resolveCoderSessionId: () => SID,
      noteCoderLaunch: vi.fn(),
      isCoderAlive: () => false,
      jobService: {
        get: () => ({ status: 'completed' }),
        updateStatus,
      },
      eventBus: { emit: vi.fn() },
    } as any);
    const node = getTemplate('claude-code').graph.nodes.find(n => n.type === 'terminal')! as any;
    const exec: any = {
      jobId: 'job1',
      ctx: {
        $job: {
          taskId: 'e0000044-d575-4b24-bd37-e0cf312ecbb1',
          allTaskDetails: 'refactor evolve tool architecture', liveChatInstructions: '',
          gitWorktreePath: '/root/worktrees/ticket-e0000044',
          claudeSessionId: SID,
          coderLaunchMode: 'terminal',
        },
      },
      emit: vi.fn(),
    };
    await (executor as any).execute(node, exec);
    expect(updateStatus).toHaveBeenCalledWith('job1', 'working', { statusSummary: null });
  });

  it('leaves the job alone when nothing is launched — a coder already owns the PTY', async () => {
    const h = statusHarness('completed', { alive: true });
    await (h.executor as any).executeDeterministic(h.node, h.exec);
    expect(h.updateStatus).not.toHaveBeenCalled();
  });

  it('leaves the job alone for an ORDINARY command — only a coder launch is work', async () => {
    const h = statusHarness('completed', { command: 'echo hi' });
    h.node.data.liveCoder = undefined;
    await (h.executor as any).executeDeterministic(h.node, h.exec);
    expect(h.updateStatus).not.toHaveBeenCalled();
  });
});
