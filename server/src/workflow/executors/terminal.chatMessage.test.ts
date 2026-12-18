import { describe, it, expect, vi } from 'vitest';
import { deriveJobClaudeLaunchSpec, renderClaudeTerminalInvocation } from '../../services/claudeSessions/jobClaudeLaunchSpec.js';
import { TerminalNodeExecutor } from './terminal.js';
import { frameLiveMessage } from './liveCoderDelivery.js';

function harness(opts: { alive: boolean; kind?: 'claude' | 'codex'; actorName?: string | null }) {
  const writes: Array<[string, string]> = [];
  const sessionResolver = {
    resolveOrCreate: vi.fn(async () => ({ sessionId: 'sess-1', created: !opts.alive })),
    write: vi.fn((id: string, data: string) => { writes.push([id, data]); }),
  };
  const exec: any = {
    jobId: 'job1',
    ctx: {
      $trigger: { kind: 'chat-message', origin: 'member', message: 'add dark mode', actor: { name: opts.actorName === undefined ? 'Dev' : opts.actorName, externalUserId: 'member:1' }, conversationId: 'conv1' },
      $job: { taskId: 'task1', gitWorktreePath: '/sessions/job1' },
    },
    emit: vi.fn(),
  };
  const liveCoder = opts.kind ? { kind: opts.kind } : undefined;
  const node: any = { data: { terminalId: 'terminal_1', command: 'claude ...', ...(liveCoder ? { liveCoder } : {}) } };
  const resolveCoderSessionId = vi.fn(() => 'codex-sess-uuid');
  const executor = new TerminalNodeExecutor({ sessionResolver, isCoderAlive: () => opts.alive, resolveCoderSessionId } as any);
  return { executor, node, exec, writes };
}

describe('terminal node — chat-message delivery (broad live-chat trigger)', () => {
  it('delivers into a LIVE claude session with a generic frame (no "widget user")', async () => {
    const { executor, node, exec, writes } = harness({ alive: true, kind: 'claude' });
    const out = await executor.execute(node, exec);
    expect(writes.some(([, d]) => d.includes('add dark mode'))).toBe(true);
    expect(writes.some(([, d]) => d.includes('widget user'))).toBe(false);
    // A teammate reads the coder's reply where they wrote: no `runhq say` detour.
    expect(writes.some(([, d]) => d.includes('runhq say'))).toBe(false);
    expect((out as any).command).toBe('chat-message');
    expect((out as any).delivered).toBe(true);
  });

  it('not-alive claude: resumes WITH the message inline so it is submitted on launch (no dropped Enter)', async () => {
    const { executor, node, exec, writes } = harness({ alive: false, kind: 'claude' });
    await executor.execute(node, exec);
    // Single resume command carrying the prompt inline — not a separate typed line.
    // It is the job's launch spec (pinned session id, task name, bypass mode)
    // rendered for the PTY with the framed message as the prompt.
    const framed = frameLiveMessage('member', { name: 'Dev', externalUserId: 'member:1' }, 'add dark mode');
    const invocation = renderClaudeTerminalInvocation(
      deriveJobClaudeLaunchSpec({ taskId: 'task1', cwd: '/sessions/job1', prompt: framed }),
      { attach: 'resume', includePrompt: true },
    );
    expect(writes.some(([, d]) => d === `cd '/sessions/job1' && ${invocation}\r`)).toBe(true);
    expect(writes.some(([, d]) => d === 'add dark mode\r')).toBe(false);
  });

  it('falls back to the externalUserId when the actor has no name', async () => {
    const { executor, node, exec, writes } = harness({ alive: true, kind: 'claude', actorName: null });
    await executor.execute(node, exec);
    expect(writes.some(([, d]) => d.includes('add dark mode'))).toBe(true);
  });

  it('codex alive: bracketed-paste with the generic frame', async () => {
    const { executor, node, exec, writes } = harness({ alive: true, kind: 'codex' });
    await executor.execute(node, exec);
    expect(writes.some(([, d]) => (d.startsWith('\x1b[200~') && d.includes('add dark mode') && d.endsWith('\x1b[201~')))).toBe(true);
  });
});
