import { describe, it, expect, vi } from 'vitest';
import { deriveJobClaudeLaunchSpec, renderClaudeTerminalInvocation } from '../../services/claudeSessions/jobClaudeLaunchSpec.js';
import { LiveCoderNodeExecutor } from './liveCoder.js';
import { frameLiveMessage } from './liveCoderDelivery.js';
import { SandboxUnavailableError, SANDBOX_REFUSAL_MESSAGE } from '../../services/SandboxSpawnService.js';

function harness(opts: { alive: boolean; kind?: 'claude' | 'codex'; command?: string; codexSid?: string | null }) {
  const writes: string[] = [];
  const sessionResolver = {
    resolveOrCreate: vi.fn(async () => ({ sessionId: 's1', created: !opts.alive })),
    write: vi.fn((_id: string, d: string) => { writes.push(d); }),
  };
  const exec: any = {
    jobId: 'job1',
    ctx: {
      $trigger: { kind: 'chat-message', origin: 'widget', message: 'add dark mode', actor: { name: 'Dev', externalUserId: 'u1' } },
      $job: { taskId: 'task1', gitWorktreePath: '/wt' },
    },
  };
  const node: any = { type: 'live-coder', data: { kind: opts.kind ?? 'claude', terminalId: 'terminal_1', ...(opts.command !== undefined ? { command: opts.command } : {}) } };
  const executor = new LiveCoderNodeExecutor({
    sessionResolver: sessionResolver as any,
    isCoderAlive: () => opts.alive,
    resolveCoderSessionId: () => (opts.codexSid === undefined ? 'codex-sid' : opts.codexSid),
  });
  return { executor, node, exec, writes };
}

describe('LiveCoderNodeExecutor', () => {
  it('alive: keystroke-injects the framed message and reports branch=injected', async () => {
    const { executor, node, exec, writes } = harness({ alive: true });
    const out: any = await executor.execute(node, exec);
    expect(out).toMatchObject({ branch: 'injected', delivered: true, kind: 'claude' });
    expect(writes.length).toBe(2);
    expect(writes[0].startsWith('\x1b[200~') && writes[0].endsWith('\x1b[201~')).toBe(true);
    expect(writes[0]).toContain('add dark mode');
    expect(writes[0]).toContain('runhq say'); // a widget user's reply reminder baked into the frame
    expect(writes[1]).toBe('\r');
  });

  it('not-alive (default command): resumes claude by title with the message inline', async () => {
    const { executor, node, exec, writes } = harness({ alive: false });
    const out: any = await executor.execute(node, exec);
    expect(out).toMatchObject({ branch: 'resumed', delivered: true });
    expect(writes.length).toBe(1);
    // The resume is the job's launch spec rendered for the PTY — pinned session
    // id, task name, bypass mode — with the framed message as the prompt.
    const framed = frameLiveMessage('widget', { name: 'Dev', externalUserId: 'u1' }, 'add dark mode');
    const invocation = renderClaudeTerminalInvocation(
      deriveJobClaudeLaunchSpec({ taskId: 'task1', cwd: '/wt', prompt: framed }),
      { attach: 'resume', includePrompt: true },
    );
    expect(writes[0]).toBe(`cd '/wt' && ${invocation}\r`);
    expect(writes[0]).toContain('add dark mode');
    expect(writes[0]).toContain('runhq say');
  });

  it('not-alive with a CUSTOM command: resolves {{$trigger.message}} (framed) + prepends the worktree cd', async () => {
    const { executor, node, exec, writes } = harness({ alive: false, command: 'claude --resume task:{{$job.taskId}} {{$trigger.message}} --model opus' });
    await executor.execute(node, exec);
    // {{$trigger.message}} = framed (shell-quoted by resolveShellCommand); cd prepended by the engine.
    // A CUSTOM command is used verbatim — this one still resumes by name.
    expect(writes[0]).toContain("cd '/wt' && claude --resume task:task1 ");
    expect(writes[0]).toContain('add dark mode');
    expect(writes[0]).toContain('--model opus');
    expect(writes[0].endsWith('\r')).toBe(true);
  });

  it('codex custom command can reference {{$coder.sessionId}}', async () => {
    const { executor, node, exec, writes } = harness({ alive: false, kind: 'codex', codexSid: 'sid-7', command: 'codex resume {{$coder.sessionId}} {{$trigger.message}}' });
    await executor.execute(node, exec);
    expect(writes[0]).toContain('codex resume sid-7');
    expect(writes[0]).toContain('add dark mode');
  });

  it('no message on the trigger: no-op (delivered:false)', async () => {
    const { executor, node, exec } = harness({ alive: false });
    exec.ctx.$trigger = { kind: 'job-started' };
    const out: any = await executor.execute(node, exec);
    expect(out).toEqual({ delivered: false, reason: 'no_message' });
  });

  it('fails CLOSED when confinement is unavailable: reports delivered:false, posts the refusal message, marks the job needs_help, and writes nothing to the PTY', async () => {
    const sessionResolver = {
      resolveOrCreate: vi.fn(async () => { throw new SandboxUnavailableError('proj_1'); }),
      write: vi.fn(),
    };
    const exec: any = {
      jobId: 'job1',
      channelId: 'ch_1',
      ctx: {
        $trigger: { kind: 'chat-message', origin: 'widget', message: 'add dark mode', actor: { name: 'Dev', externalUserId: 'u1' } },
        $job: { taskId: 'task1', gitWorktreePath: '/wt' },
      },
    };
    const node: any = { type: 'live-coder', data: { kind: 'claude', terminalId: 'terminal_1' } };
    const post = vi.fn(() => true);
    const updateStatus = vi.fn(() => ({ id: 'job1', status: 'needs_help' }));
    const emit = vi.fn();
    const executor = new LiveCoderNodeExecutor({
      sessionResolver: sessionResolver as any,
      chatPoster: { post } as any,
      jobService: { updateStatus } as any,
      eventBus: { emit } as any,
    });

    const out: any = await executor.execute(node, exec);

    expect(out).toMatchObject({ branch: 'refused', delivered: false, reason: 'sandbox_unavailable' });
    expect(sessionResolver.write).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith(expect.objectContaining({
      jobId: 'job1',
      agentId: null,
      message: SANDBOX_REFUSAL_MESSAGE,
    }));
    expect(updateStatus).toHaveBeenCalledWith('job1', 'needs_help', expect.anything());
    expect(emit).toHaveBeenCalledWith('job:change', expect.objectContaining({ id: 'job1' }), 'updated');
  });
});

/**
 * `driveJobMessage` documents the contract this closes: it reopens the job
 * "optimistically because the run that follows is what drives it back to
 * `working`". Nothing did. Every automatic follow-up that speaks to a job —
 * audit-fix, resolve-conflicts, base-sync — left it reading `idle` while its
 * coder worked.
 */
describe('LiveCoderNodeExecutor — delivering to a coder puts the job back to work', () => {
  function statusHarness(opts: { alive: boolean; status?: string }) {
    const updateStatus = vi.fn((_id: string, s: string) => ({ id: 'job1', status: s }));
    const emit = vi.fn();
    const executor = new LiveCoderNodeExecutor({
      sessionResolver: {
        resolveOrCreate: vi.fn(async () => ({ sessionId: 's1', created: !opts.alive })),
        write: vi.fn(),
      } as any,
      isCoderAlive: () => opts.alive,
      resolveCoderSessionId: () => 'codex-sid',
      jobService: { get: () => ({ status: opts.status ?? 'idle' }), updateStatus } as any,
      eventBus: { emit },
    });
    const node: any = { type: 'live-coder', data: { kind: 'claude', terminalId: 'terminal_1' } };
    const exec: any = {
      jobId: 'job1',
      ctx: {
        $trigger: { kind: 'chat-message', origin: 'widget', message: 'add dark mode', actor: { name: 'Dev' } },
        $job: { taskId: 'task1', gitWorktreePath: '/wt' },
      },
    };
    return { executor, node, exec, updateStatus, emit };
  }

  it('marks the job working when the message is injected into a LIVE coder', async () => {
    const h = statusHarness({ alive: true });
    await h.executor.execute(h.node, h.exec);
    expect(h.updateStatus).toHaveBeenCalledWith('job1', 'working', { statusSummary: null });
    expect(h.emit).toHaveBeenCalledWith('job:change', { id: 'job1', status: 'working' }, 'updated');
  });

  it('marks the job working when the coder has to be RESUMED for it', async () => {
    const h = statusHarness({ alive: false, status: 'completed' });
    await h.executor.execute(h.node, h.exec);
    expect(h.updateStatus).toHaveBeenCalledWith('job1', 'working', { statusSummary: null });
  });

  it('does NOT mark it working when the delivery was refused', async () => {
    // Fail-closed: nothing was written to a PTY, so no coder is working. The
    // refusal path owns the status here and marks it needs_help.
    const updateStatus = vi.fn((_id: string, s: string) => ({ id: 'job1', status: s }));
    const executor = new LiveCoderNodeExecutor({
      sessionResolver: {
        resolveOrCreate: vi.fn(async () => { throw new SandboxUnavailableError('no sandbox'); }),
        write: vi.fn(),
      } as any,
      isCoderAlive: () => false,
      jobService: { get: () => ({ status: 'completed' }), updateStatus } as any,
      eventBus: { emit: vi.fn() },
    });
    const node: any = { type: 'live-coder', data: { kind: 'claude', terminalId: 'terminal_1' } };
    const exec: any = {
      jobId: 'job1',
      ctx: { $trigger: { kind: 'chat-message', origin: 'widget', message: 'go', actor: { name: 'Dev' } }, $job: { taskId: 'task1' } },
    };
    const out: any = await executor.execute(node, exec);
    expect(out.branch).toBe('refused');
    expect(updateStatus).toHaveBeenCalledWith('job1', 'needs_help', expect.anything());
    expect(updateStatus).not.toHaveBeenCalledWith('job1', 'working', expect.anything());
  });
});
