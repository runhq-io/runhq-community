import { describe, it, expect, vi } from 'vitest';
import { deriveJobClaudeLaunchSpec, renderClaudeTerminalInvocation } from '../../services/claudeSessions/jobClaudeLaunchSpec.js';
import { TerminalNodeExecutor } from './terminal.js';
import { frameLiveMessage } from './liveCoderDelivery.js';
import { SandboxUnavailableError, SANDBOX_REFUSAL_MESSAGE } from '../../services/SandboxSpawnService.js';

function harness(opts: { alive: boolean; kind?: 'claude' | 'codex'; created?: boolean; sessionId?: string | null }) {
  const writes: Array<[string, string]> = [];
  const sessionResolver = {
    resolveOrCreate: vi.fn(async () => ({ sessionId: 'sess-1', created: opts.created ?? !opts.alive })),
    write: vi.fn((id: string, data: string) => { writes.push([id, data]); }),
  };
  const exec: any = {
    jobId: 'job1',
    ctx: { $trigger: { kind: 'widget-message', message: 'fix the header', actor: { name: 'Sam', externalUserId: 'app:1' }, conversationId: 'conv1' }, $job: { taskId: 'task1', gitWorktreePath: '/sessions/job1' } },
    emit: vi.fn(),
  };
  const liveCoder = opts.kind ? { kind: opts.kind } : undefined;
  const node: any = { data: { terminalId: 'terminal_1', command: 'claude ...', ...(liveCoder ? { liveCoder } : {}) } };
  const resolveCoderSessionId = vi.fn(() => (opts.sessionId === undefined ? 'codex-sess-uuid' : opts.sessionId));
  const executor = new TerminalNodeExecutor({ sessionResolver, isCoderAlive: () => opts.alive, resolveCoderSessionId } as any);
  return { executor, node, exec, writes };
}

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

/**
 * What a not-alive claude resume must write: the job's launch spec (pinned
 * session id, task name, bypass mode) rendered for the PTY, with the framed
 * widget message as the prompt, in the job's worktree.
 */
function expectedClaudeResume(): string {
  const framed = frameLiveMessage('widget', { name: 'Sam', externalUserId: 'app:1' }, 'fix the header');
  const invocation = renderClaudeTerminalInvocation(
    deriveJobClaudeLaunchSpec({ taskId: 'task1', cwd: '/sessions/job1', prompt: framed }),
    { attach: 'resume', includePrompt: true },
  );
  return `cd '/sessions/job1' && ${invocation}\r`;
}

describe('terminal node — widget-message delivery', () => {
  it('writes the framed message into a LIVE claude session', async () => {
    const { executor, node, exec, writes } = harness({ alive: true, kind: 'claude' });
    await executor.execute(node, exec);
    expect(writes.some(([, d]) => d.includes('fix the header'))).toBe(true);
    expect(writes.some(([, d]) => d.includes('claude --resume'))).toBe(false);
  });

  it('not-alive claude: resumes WITH the message inline (single command, no separate typed Enter)', async () => {
    const { executor, node, exec, writes } = harness({ alive: false, kind: 'claude' });
    await executor.execute(node, exec);
    // The resume carries the prompt inline so claude submits it on launch.
    expect(writes.some(([, d]) => d === expectedClaudeResume())).toBe(true);
    expect(writes.some(([, d]) => d.includes('--mcp-config'))).toBe(false);
    // The message is NOT also typed separately (that race dropped the Enter).
    expect(writes.some(([, d]) => d === 'fix the header\r')).toBe(false);
  });

  it('default kind (no liveCoder field) behaves as claude', async () => {
    const { executor, node, exec, writes } = harness({ alive: false });
    await executor.execute(node, exec);
    expect(writes.some(([, d]) => d === expectedClaudeResume())).toBe(true);
    expect(writes.some(([, d]) => d.includes('--mcp-config'))).toBe(false);
    expect(writes.some(([, d]) => d === 'fix the header\r')).toBe(false);
  });

  it('codex: not-alive opens an INTERACTIVE `codex resume <id>` in the worktree (TUI stays open, message inline)', async () => {
    const { executor, node, exec, writes } = harness({ alive: false, kind: 'codex' });
    await executor.execute(node, exec);
    // Interactive resume of the EXACT recorded session id (so the TUI opens and
    // stays open with full history). The prompt is inline (a fresh TUI can't
    // reliably accept blind stdin).
    expect(writes.some(([, d]) => d.includes("codex resume 'codex-sess-uuid'") && d.includes('fix the header'))).toBe(true);
    // Runs in the isolated worktree.
    expect(writes.some(([, d]) => d.includes('cd ') && d.includes('/sessions/job1') && d.includes("codex resume 'codex-sess-uuid'"))).toBe(true);
    // NOT the head-less `codex exec` form — staff want a live, persistent session.
    expect(writes.some(([, d]) => d.includes('codex exec'))).toBe(false);
    // The bare `codex resume --last <prompt>` form (mis-parses prompt as SESSION_ID) must NOT be used.
    expect(writes.some(([, d]) => d.includes('codex resume --last'))).toBe(false);
    expect(writes.some(([, d]) => d.includes('claude --resume'))).toBe(false);
  });

  it('codex: not-alive with NO prior session starts a fresh interactive codex with the message', async () => {
    const { executor, node, exec, writes } = harness({ alive: false, kind: 'codex', sessionId: null });
    await executor.execute(node, exec);
    expect(writes.some(([, d]) => d.includes('codex --sandbox danger-full-access --ask-for-approval never') && d.includes('fix the header'))).toBe(true);
    expect(writes.some(([, d]) => d.includes('codex resume'))).toBe(false);
    expect(writes.some(([, d]) => d.includes('codex exec'))).toBe(false);
  });

  it('claude: resume no longer carries --mcp-config (MCP removed)', async () => {
    const { executor, node, exec, writes } = harness({ alive: false, kind: 'claude' });
    await executor.execute(node, exec);
    expect(writes.some(([, d]) => d === expectedClaudeResume())).toBe(true);
    expect(writes.some(([, d]) => d.includes('--mcp-config'))).toBe(false);
  });

  it('codex alive: injects the message into the open TUI via BRACKETED PASTE (not a raw write)', async () => {
    const { executor, node, exec, writes } = harness({ alive: true, kind: 'codex' });
    await executor.execute(node, exec);
    // Bracketed paste keeps the SAME session open and delivers verbatim; a raw
    // `write(text + "\r")` strips spaces and doesn't submit in the codex TUI.
    expect(writes.some(([, d]) => (d.startsWith(PASTE_START) && d.includes('fix the header') && d.endsWith(PASTE_END)))).toBe(true);
    // A separate Enter submits it.
    expect(writes.some(([, d]) => d === '\r')).toBe(true);
    // No resume command (session already open) and NOT a raw framed write.
    expect(writes.some(([, d]) => d.includes('codex resume'))).toBe(false);
    expect(writes.some(([, d]) => d === 'fix the header\r')).toBe(false);
    expect(writes.some(([, d]) => d.includes('claude --resume'))).toBe(false);
  });

  it('codex: a freshly-CREATED session opens an interactive resume (not raw-typed at the bash prompt)', async () => {
    // Server restart dropped the original PTY session; resolveOrCreate makes a
    // new bare shell in the worktree (created:true) while an old codex may still
    // be alive but orphaned (isCoderAlive:true). A created session is never
    // "alive", so we must (re)open codex, not type the message at a bash prompt.
    const { executor, node, exec, writes } = harness({ alive: true, kind: 'codex', created: true });
    await executor.execute(node, exec);
    expect(writes.some(([, d]) => d.includes("codex resume 'codex-sess-uuid'") && d.includes('fix the header'))).toBe(true);
    // not written raw into the bare shell
    expect(writes.filter(([, d]) => d === 'fix the header\r')).toHaveLength(0);
  });

  it('fails CLOSED when confinement is unavailable: reports delivered:false, posts the refusal message, marks the job needs_help, writes nothing', async () => {
    const sessionResolver = {
      resolveOrCreate: vi.fn(async () => { throw new SandboxUnavailableError('proj_1'); }),
      write: vi.fn(),
    };
    const exec: any = {
      jobId: 'job1',
      ctx: { $trigger: { kind: 'widget-message', message: 'fix the header', actor: { name: 'Sam', externalUserId: 'app:1' }, conversationId: 'conv1' }, $job: { taskId: 'task1', gitWorktreePath: '/sessions/job1' } },
      emit: vi.fn(),
    };
    const node: any = { data: { terminalId: 'terminal_1', command: 'claude ...' } };
    const post = vi.fn(() => true);
    const updateStatus = vi.fn(() => ({ id: 'job1', status: 'needs_help' }));
    const emit = vi.fn();
    const executor = new TerminalNodeExecutor({
      sessionResolver: sessionResolver as any,
      chatPoster: { post } as any,
      jobService: { updateStatus } as any,
      eventBus: { emit } as any,
    } as any);

    const out: any = await executor.execute(node, exec);

    expect(out).toMatchObject({ delivered: false, reason: 'sandbox_unavailable', branch: 'refused' });
    expect(sessionResolver.write).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'job1', agentId: null, message: SANDBOX_REFUSAL_MESSAGE }));
    expect(updateStatus).toHaveBeenCalledWith('job1', 'needs_help', expect.anything());
    expect(emit).toHaveBeenCalledWith('job:change', expect.objectContaining({ id: 'job1' }), 'updated');
  });
});
