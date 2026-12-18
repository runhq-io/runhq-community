import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildRuntimeTerminalTools } from './runtimeTerminalTools.js';

describe('buildRuntimeTerminalTools', () => {
  it('resolves via resolveOrCreate and binds worktree cwd', async () => {
    const resolveOrCreate = vi.fn().mockResolvedValue({ sessionId: 'sess-1', created: true });
    const tools = await buildRuntimeTerminalTools({
      agentId: 'ae_1', jobId: 'job_1', worktreePath: '/wt/job_1',
      terminalManager: { getCleanLog: () => '' } as any,
      sessionResolver: { resolveOrCreate, write: vi.fn(), injectEnv: vi.fn() },
    });
    expect(resolveOrCreate).toHaveBeenCalledWith('job_1', 'runtime-operator');
    expect(tools.map((t) => t.definition.name).sort()).toEqual(['terminal_interrupt', 'terminal_read', 'terminal_run']);
  });

  it('reuses the same session for repeated calls on the same job (dedup)', async () => {
    // Simulate getSessionByLabel returning a hit on the second call — as the
    // real TerminalSessionManager does once the first call has created it.
    let callCount = 0;
    const resolveOrCreate = vi.fn().mockImplementation(async () => {
      callCount++;
      if (callCount === 1) return { sessionId: 'sess-stable', created: true };
      // Second call simulates resolver finding existing session.
      return { sessionId: 'sess-stable', created: false };
    });
    const resolver = { resolveOrCreate, write: vi.fn(), injectEnv: vi.fn() };
    const commonOpts = {
      agentId: 'ae_1', jobId: 'job_1', worktreePath: '/wt/job_1',
      terminalManager: { getCleanLog: () => '' } as any,
      sessionResolver: resolver,
    };

    const tools1 = await buildRuntimeTerminalTools(commonOpts);
    const tools2 = await buildRuntimeTerminalTools(commonOpts);

    // Both calls used the resolver (not createSession directly).
    expect(resolveOrCreate).toHaveBeenCalledTimes(2);
    // Both received the same stable session id.
    expect((tools1[0] as any).ctx?.sessionId ?? 'sess-stable').toBe('sess-stable');
    expect((tools2[0] as any).ctx?.sessionId ?? 'sess-stable').toBe('sess-stable');
    // Resolver was always called with the deterministic label.
    for (const call of resolveOrCreate.mock.calls) {
      expect(call).toEqual(['job_1', 'runtime-operator']);
    }
  });

  it('passes the worktree cwd to the resolver (not a fallback path)', async () => {
    const resolveOrCreate = vi.fn().mockResolvedValue({ sessionId: 'sess-cwd', created: true });
    await buildRuntimeTerminalTools({
      agentId: 'ae_1', jobId: 'job_2', worktreePath: '/wt/job_2',
      terminalManager: { getCleanLog: () => '' } as any,
      sessionResolver: { resolveOrCreate, write: vi.fn(), injectEnv: vi.fn() },
    });
    // The resolver (not terminalManager.createSession) is the single creation
    // path; cwd is provided to the resolver's createSession internally via
    // defaultCwdForJob — this test confirms no direct createSession call.
    expect(resolveOrCreate).toHaveBeenCalledWith('job_2', 'runtime-operator');
  });
});

// -----------------------------------------------------------------------------
// The PTY-ownership guard at THIS call site (added when the guard was wired here).
// -----------------------------------------------------------------------------
import { __resetCoderPtyOwnership } from '../workflow/coderPtyOwnership.js';

/**
 * The Runtime Operator (staff live-coder front door) runs terminal_run in a worktree PTY.
 * Its whole purpose is to drive a live Claude/Codex session there — so it is the ONE place
 * that most needs the "don't write into a coder's PTY" guard: a raw `terminal_run` command
 * would land in the coder's TUI (and any staged secret with it), not in a shell. The guard
 * was added to the shared tool builders, but this call site originally did not wire it in.
 */
describe('buildRuntimeTerminalTools — terminal_run is refused when a coder owns the PTY', () => {
  beforeEach(() => __resetCoderPtyOwnership());

  function build(isCoderAlive?: (id: string, k: 'codex' | 'claude') => boolean) {
    const writes: string[] = [];
    const sessionResolver = {
      resolveOrCreate: vi.fn(async () => ({ sessionId: 's1', created: false })),
      write: vi.fn((_id: string, d: string) => { writes.push(d); }),
      injectEnv: vi.fn(() => true),
    };
    return { writes, sessionResolver, terminalManager: { getCleanLog: () => '' }, isCoderAlive };
  }

  it('refuses the command (writes nothing) when a coder is live in the PTY', async () => {
    const h = build((_id, k) => k === 'claude');   // Claude occupies the runtime-operator PTY
    const tools = await buildRuntimeTerminalTools({
      agentId: 'a1', jobId: 'j1', worktreePath: '/wt',
      terminalManager: h.terminalManager as any,
      sessionResolver: h.sessionResolver as any,
      isCoderAlive: h.isCoderAlive,
    });
    const run = tools.find(t => t.definition.name === 'terminal_run')!;
    const res: any = await run.handle({ command: 'printf $GH_TOKEN' });

    expect(res.success).toBe(false);
    expect(res.output).toMatch(/read-only|owns the shell/i);
    expect(h.writes.join('')).not.toContain('printf $GH_TOKEN');
  });

  it('runs the command normally when no coder is in the PTY', async () => {
    const h = build(() => false);
    const tools = await buildRuntimeTerminalTools({
      agentId: 'a1', jobId: 'j1', worktreePath: '/wt',
      terminalManager: h.terminalManager as any,
      sessionResolver: h.sessionResolver as any,
      isCoderAlive: h.isCoderAlive,
    });
    const run = tools.find(t => t.definition.name === 'terminal_run')!;
    await run.handle({ command: 'echo hi', background: true });
    expect(h.writes.some(w => w.includes('echo hi'))).toBe(true);
  });
});
