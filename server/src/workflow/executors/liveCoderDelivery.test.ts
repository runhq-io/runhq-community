import { describe, it, expect, vi, beforeEach } from 'vitest';
import { JOB_NOTE_CODEX_FLAG } from '../../services/coder/jobNote.js';
import { jobClaudeSessionId } from '../../services/claudeSessions/jobSession.js';
import {
  frameLiveMessage,
  liveMessageOriginOf,
  injectIntoLiveCoder,
  deliverLiveMessage,
  defaultResumeCommand,
  refuseUnconfinedLiveCoder,
  PASTE_START,
  PASTE_END,
} from './liveCoderDelivery.js';
import { SandboxUnavailableError, SANDBOX_REFUSAL_MESSAGE } from '../../services/SandboxSpawnService.js';
import { __resetCoderPtyOwnership } from '../coderPtyOwnership.js';
import {
  deriveJobClaudeLaunchSpec,
  renderClaudeTerminalInvocation,
} from '../../services/claudeSessions/jobClaudeLaunchSpec.js';

// A PTY a coder was just launched into counts as OWNED even before its process appears (the
// launch/fork race). That record is module-level, and these tests all reuse the session id
// 's1' — so one case's `resumed` branch would make the next see an occupied terminal.
beforeEach(() => __resetCoderPtyOwnership());

describe('frameLiveMessage', () => {
  it('a widget user is labelled as one and told to answer with runhq say', () => {
    const f = frameLiveMessage('widget', { name: 'Sam' }, 'hi');
    expect(f).toContain('widget user Sam');
    expect(f).toContain('runhq say');
    expect(f.endsWith('] hi')).toBe(true);
  });
  it('a teammate is named, with no runhq say detour — they read the reply where they wrote', () => {
    const f = frameLiveMessage('member', { name: 'Dev' }, 'hi');
    expect(f).toBe('[Message from Dev] hi');
  });
  it('a RunHQ follow-up (resolve conflicts, audit fix, base sync) reaches the coder as written', () => {
    const instruction = 'Resolve the merge conflicts with main, then push.';
    expect(frameLiveMessage('runhq', { name: 'RunHQ' }, instruction)).toBe(instruction);
  });
  it('falls back to externalUserId then "staff"', () => {
    expect(frameLiveMessage('member', { externalUserId: 'u1' }, 'x')).toBe('[Message from u1] x');
    expect(frameLiveMessage('member', undefined, 'x')).toBe('[Message from staff] x');
  });
});

describe('liveMessageOriginOf', () => {
  it('reads the origin the fire recorded', () => {
    expect(liveMessageOriginOf({ kind: 'chat-message', origin: 'runhq' })).toBe('runhq');
    expect(liveMessageOriginOf({ kind: 'chat-message', origin: 'widget' })).toBe('widget');
  });
  it('a run saved before origins existed is read by its trigger kind', () => {
    expect(liveMessageOriginOf({ kind: 'widget-message' })).toBe('widget');
    expect(liveMessageOriginOf({ kind: 'chat-message' })).toBe('member');
  });
});

describe('injectIntoLiveCoder', () => {
  // Both TUIs drop the Enter on a raw `text\r` (verified live); both need
  // bracketed paste + a separate Enter to actually submit.
  for (const kind of ['claude', 'codex'] as const) {
    it(`${kind}: bracketed paste then a separate Enter`, () => {
      const w: string[] = [];
      injectIntoLiveCoder((d) => w.push(d), kind, '[message from Dev] hi');
      expect(w).toEqual([`${PASTE_START}[message from Dev] hi${PASTE_END}`, '\r']);
    });
  }
});

describe('defaultResumeCommand', () => {
  it("claude resumes by the job's pre-assigned session id, named, with the message inline", () => {
    const spec = deriveJobClaudeLaunchSpec({ taskId: 't1', cwd: '/wt', prompt: '[message from Dev] hi' });
    expect(defaultResumeCommand('claude', {
      taskId: 't1', framed: spec.prompt, cwd: spec.cwd, cdPrefix: "cd '/wt' && ",
      coderSessionId: jobClaudeSessionId('t1'),
    }))
      .toBe(`cd '/wt' && ${renderClaudeTerminalInvocation(spec, { attach: 'resume', includePrompt: true })}`);
    expect(spec.claudeSessionId).toBe(jobClaudeSessionId('t1'));
    expect(spec.name).toBe('task:t1');
    expect(spec.permissionMode).toBe('bypassPermissions');
  });
  it('claude with no conversation to resume STARTS one on the message', () => {
    // `claude --resume <id>` at an id the CLI does not hold exits 1 with "No
    // conversation found with session ID: <id>" and delivers nothing — so a job
    // whose conversation was never written (a coder that died before its first
    // model turn) could never be messaged or restarted again.
    const spec = deriveJobClaudeLaunchSpec({ taskId: 't1', cwd: '/wt', prompt: '[message from Dev] hi' });
    expect(defaultResumeCommand('claude', {
      taskId: 't1', framed: spec.prompt, cwd: spec.cwd, cdPrefix: '', coderSessionId: null,
    }))
      .toBe(renderClaudeTerminalInvocation(spec, { attach: 'new', includePrompt: true }));
  });
  it('codex with a prior session resumes that session id inline, still non-interactive', () => {
    // The flags matter on resume too: a resumed session that comes back up on an
    // approval prompt is a coder nobody is watching the terminal to unblock.
    expect(defaultResumeCommand('codex', { taskId: 't1', framed: 'hi', cdPrefix: '', coderSessionId: 'sid-9' }))
      .toBe(`codex resume 'sid-9' --sandbox danger-full-access --ask-for-approval never ${JOB_NOTE_CODEX_FLAG} 'hi'`);
  });
  it('codex with no prior session starts fresh with the message inline', () => {
    expect(defaultResumeCommand('codex', { taskId: 't1', framed: 'hi', cdPrefix: '', coderSessionId: null }))
      .toBe(`codex --sandbox danger-full-access --ask-for-approval never ${JOB_NOTE_CODEX_FLAG} 'hi'`);
  });
});

function makeDeps(opts: { alive: boolean; created?: boolean }) {
  const writes: string[] = [];
  const sessionResolver = {
    resolveOrCreate: vi.fn(async () => ({ sessionId: 's1', created: opts.created ?? !opts.alive })),
    write: vi.fn((_id: string, d: string) => { writes.push(d); }),
  };
  return { deps: { sessionResolver, isCoderAlive: () => opts.alive }, writes, sessionResolver };
}

describe('deliverLiveMessage', () => {
  it('routes to the live chat owner before resolving or writing a PTY', async () => {
    const { deps, writes, sessionResolver } = makeDeps({ alive: true });
    const chatOwnedClaude = {
      deliverToLiveOwner: vi.fn(() => 'claude-7'),
      resumeAndDeliver: vi.fn(async () => null),
    };
    const res = await deliverLiveMessage(
      { ...deps, chatOwnedClaude } as any,
      {
        jobId: 'j', terminalId: 't1', kind: 'claude', framed: 'hi', resumeCommand: 'NO',
        agentId: 'channel-1', taskId: 'task-1', cwd: '/work', claudeSessionId: jobClaudeSessionId('task-1'),
      },
    );
    expect(res).toEqual({ sessionId: 'claude-7', branch: 'chat' });
    expect(chatOwnedClaude.deliverToLiveOwner).toHaveBeenCalledWith(
      '/work',
      jobClaudeSessionId('task-1'),
      'hi',
    );
    expect(sessionResolver.resolveOrCreate).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it('keeps an explicitly handed-off Terminal as the sole owner', async () => {
    const { deps, writes } = makeDeps({ alive: true, created: false });
    const chatOwnedClaude = {
      deliverToLiveOwner: vi.fn(() => null),
      resumeAndDeliver: vi.fn(async () => 'claude-should-not-start'),
    };
    const res = await deliverLiveMessage(
      { ...deps, chatOwnedClaude } as any,
      {
        jobId: 'j', terminalId: 't1', kind: 'claude', framed: 'hi', resumeCommand: 'NO',
        agentId: 'channel-1', taskId: 'task-1', cwd: '/work', claudeSessionId: jobClaudeSessionId('task-1'),
      },
    );
    expect(res.branch).toBe('injected');
    expect(chatOwnedClaude.resumeAndDeliver).not.toHaveBeenCalled();
    expect(writes).toEqual([`${PASTE_START}hi${PASTE_END}`, '\r']);
  });

  it('revives a dead chat-launched process instead of typing a resume command into its idle PTY', async () => {
    const { deps, writes } = makeDeps({ alive: false, created: false });
    const chatOwnedClaude = {
      deliverToLiveOwner: vi.fn(() => null),
      resumeAndDeliver: vi.fn(async () => 'claude-8'),
    };
    const res = await deliverLiveMessage(
      { ...deps, chatOwnedClaude } as any,
      {
        jobId: 'j', terminalId: 't1', kind: 'claude', framed: 'hi', resumeCommand: 'NO',
        agentId: 'channel-1', taskId: 'task-1', cwd: '/work', claudeSessionId: jobClaudeSessionId('task-1'),
      },
    );
    expect(res).toEqual({ sessionId: 'claude-8', branch: 'chat' });
    expect(chatOwnedClaude.resumeAndDeliver).toHaveBeenCalledWith(expect.objectContaining({
      terminalId: 's1',
      content: 'hi',
      spec: expect.objectContaining({
        claudeSessionId: jobClaudeSessionId('task-1'),
        name: 'task:task-1',
        permissionMode: 'bypassPermissions',
      }),
    }));
    expect(writes).toEqual([]);
  });

  it('alive: injects keystrokes and reports branch=injected (no command run)', async () => {
    const { deps, writes } = makeDeps({ alive: true });
    const res = await deliverLiveMessage(deps as any, { jobId: 'j', terminalId: 't1', kind: 'claude', framed: 'hi', resumeCommand: 'SHOULD-NOT-RUN' });
    expect(res.branch).toBe('injected');
    expect(writes).toEqual([`${PASTE_START}hi${PASTE_END}`, '\r']);
    expect(writes.some((w) => w.includes('SHOULD-NOT-RUN'))).toBe(false);
  });

  it('not-alive: runs the resume command and reports branch=resumed (no keystroke inject)', async () => {
    const { deps, writes } = makeDeps({ alive: false });
    const res = await deliverLiveMessage(deps as any, { jobId: 'j', terminalId: 't1', kind: 'claude', framed: 'hi', resumeCommand: 'claude --resume task:t1 hi' });
    expect(res.branch).toBe('resumed');
    expect(writes).toEqual(['claude --resume task:t1 hi\r']);
  });

  it('a freshly-created session is never alive (fast path) even if isCoderAlive would say yes', async () => {
    const { deps, writes } = makeDeps({ alive: true, created: true });
    const res = await deliverLiveMessage(deps as any, { jobId: 'j', terminalId: 't1', kind: 'claude', framed: 'hi', resumeCommand: 'RESUME' });
    expect(res.branch).toBe('resumed');
    expect(writes).toEqual(['RESUME\r']);
  });

  it('fails CLOSED: SandboxUnavailableError from resolveOrCreate reports branch=refused and writes nothing', async () => {
    const writes: string[] = [];
    const deps = {
      sessionResolver: {
        resolveOrCreate: vi.fn(async () => { throw new SandboxUnavailableError('proj_1'); }),
        write: vi.fn((_id: string, d: string) => { writes.push(d); }),
      },
      isCoderAlive: () => true,
    };
    const res = await deliverLiveMessage(deps as any, { jobId: 'j', terminalId: 't1', kind: 'claude', framed: 'hi', resumeCommand: 'RESUME' });
    expect(res).toEqual({ sessionId: '', branch: 'refused' });
    expect(writes).toEqual([]);
    expect(deps.sessionResolver.write).not.toHaveBeenCalled();
  });

  it('other errors from resolveOrCreate propagate unchanged (not swallowed)', async () => {
    const deps = {
      sessionResolver: {
        resolveOrCreate: vi.fn(async () => { throw new Error('boom'); }),
        write: vi.fn(),
      },
      isCoderAlive: () => true,
    };
    await expect(
      deliverLiveMessage(deps as any, { jobId: 'j', terminalId: 't1', kind: 'claude', framed: 'hi', resumeCommand: 'RESUME' }),
    ).rejects.toThrow('boom');
  });
});

describe('refuseUnconfinedLiveCoder', () => {
  it('posts the refusal message via chatPoster (agentId:null, jobId) and marks the job needs_help', () => {
    const post = vi.fn(() => true);
    const updateStatus = vi.fn(() => ({ id: 'job1', status: 'needs_help' }));
    const emit = vi.fn();
    const deps = { chatPoster: { post }, jobService: { updateStatus }, eventBus: { emit } };

    refuseUnconfinedLiveCoder(deps, { jobId: 'job1' });

    expect(post).toHaveBeenCalledWith(expect.objectContaining({
      jobId: 'job1',
      agentId: null,
      message: SANDBOX_REFUSAL_MESSAGE,
    }));
    expect(updateStatus).toHaveBeenCalledWith('job1', 'needs_help', expect.objectContaining({ statusSummary: expect.any(String) }));
    expect(emit).toHaveBeenCalledWith('job:change', { id: 'job1', status: 'needs_help' }, 'updated');
  });

  it('is best-effort when chatPoster/jobService are absent (headless run) — does not throw', () => {
    expect(() => refuseUnconfinedLiveCoder({}, { jobId: 'job1' })).not.toThrow();
  });

  it('does not let a chatPoster.post throw prevent the job-status update', () => {
    const updateStatus = vi.fn(() => ({ id: 'job1', status: 'needs_help' }));
    const deps = {
      chatPoster: { post: () => { throw new Error('chat down'); } },
      jobService: { updateStatus },
    };
    expect(() => refuseUnconfinedLiveCoder(deps, { jobId: 'job1' })).not.toThrow();
    expect(updateStatus).toHaveBeenCalled();
  });
});

/**
 * The PTY guard in the terminal executor asks "is ANY coder in this PTY". Delivery used to
 * ask only about the node's OWN kind — so a node tagged `claude` (or an untagged one, which
 * the legacy terminal shim defaults to `claude`) pointed at a terminal where CODEX is
 * running saw "claude is not alive", took the not-alive branch, and typed a
 * `claude --resume …` command straight into the codex TUI. A PTY with a coder in it has no
 * shell prompt; nothing may be written to it as a command, whoever is asking.
 */
describe('deliverLiveMessage — a PTY owned by the OTHER coder', () => {
  function deps(aliveKind: 'claude' | 'codex' | null) {
    const writes: string[] = [];
    return {
      writes,
      deps: {
        sessionResolver: {
          resolveOrCreate: vi.fn(async () => ({ sessionId: 's1', created: false })),
          write: vi.fn((_id: string, d: string) => { writes.push(d); }),
        },
        isCoderAlive: (_id: string, kind: 'claude' | 'codex') => kind === aliveKind,
      },
    };
  }

  it('injects into the running CODEX even though the node says claude', async () => {
    const { deps: d, writes } = deps('codex');
    const res = await deliverLiveMessage(d as any, {
      jobId: 'j1', terminalId: 'terminal_1', kind: 'claude',
      framed: '[msg] hi', resumeCommand: 'claude --resume task:t1 --dangerously-skip-permissions',
    });

    expect(res.branch).toBe('injected');
    // The resume command must NEVER have been typed into the codex TUI.
    expect(writes.join('')).not.toContain('claude --resume');
    expect(writes[0]).toContain('[msg] hi');
    expect(writes[0]!.startsWith(PASTE_START)).toBe(true);
  });

  it('injects into the running CLAUDE even though the node says codex', async () => {
    const { deps: d, writes } = deps('claude');
    const res = await deliverLiveMessage(d as any, {
      jobId: 'j1', terminalId: 'terminal_1', kind: 'codex',
      framed: '[msg] hi', resumeCommand: 'codex resume abc',
    });

    expect(res.branch).toBe('injected');
    expect(writes.join('')).not.toContain('codex resume');
  });

  it('still runs the resume command when the PTY really has no coder', async () => {
    const { deps: d, writes } = deps(null);
    const res = await deliverLiveMessage(d as any, {
      jobId: 'j1', terminalId: 'terminal_1', kind: 'codex',
      framed: '[msg] hi', resumeCommand: 'codex resume abc',
    });

    expect(res.branch).toBe('resumed');
    expect(writes[0]).toBe('codex resume abc\r');
  });
});
