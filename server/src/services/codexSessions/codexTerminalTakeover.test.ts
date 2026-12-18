/**
 * terminal → Formatted view for a Codex thread: one writer at a time. The TUI
 * is stopped (and gone) before a chat resumes its thread, the mirrors that
 * watched it are retired, and the chat carries on as the job's coder.
 */
import { describe, it, expect } from 'vitest';
import type { ProcInfo, ProcSnapshot } from '../procTree.js';
import { TakeoverError } from '../claudeSessions/terminalTakeover.js';
import { takeOverTerminalCodex, type CodexTakeoverDeps } from './codexTerminalTakeover.js';

const THREAD = '0e000005-0000-7000-8000-000000000000';
const ROLLOUT = `/h/.codex/sessions/2026/09/28/rollout-2026-09-28T12-22-52-${THREAD}.jsonl`;

const p = (pid: number, ppid: number, comm: string, argv: string[], starttime = '9'): ProcInfo => ({ pid, ppid, comm, argv, starttime });

function snapshot(procs: ProcInfo[], fds: Record<number, string[]> = {}, shellCwd: string | null = null): ProcSnapshot {
  const byPid = new Map(procs.map((x) => [x.pid, x]));
  const children = (pid: number) => procs.filter((x) => x.ppid === pid).map((x) => x.pid);
  return {
    infoOf: (pid) => byPid.get(pid),
    childrenOf: children,
    descendantsOf(pid) {
      const out: ProcInfo[] = [];
      const queue = children(pid);
      while (queue.length) {
        const next = queue.shift()!;
        const info = byPid.get(next);
        if (info) out.push(info);
        queue.push(...children(next));
      }
      return out;
    },
    cwdOf: (pid) => (pid === 300 ? '/w/ticket-1' : pid === 100 ? shellCwd : null),
    openFilesOf: (pid) => fds[pid] ?? [],
  };
}

const codexTree = () => [
  p(100, 1, 'bash', ['bash']),
  p(200, 100, 'node', ['node', '/h/bin/codex', '--sandbox', 'danger-full-access', '-m', 'gpt-5.5']),
  p(300, 200, 'codex', ['/h/vendor/codex', '--sandbox', 'danger-full-access', '-m', 'gpt-5.5'], '42'),
];

function harness(opts: { procs?: ProcInfo[]; fds?: Record<number, string[]>; mirrors?: string[]; threadOnDisk?: boolean; threadCwd?: string | null; job?: { threadId: string | null } | null; terminalCwd?: string; shellCwd?: string } = {}) {
  const log: string[] = [];
  const alive = new Set([300]);
  const created: Array<Record<string, unknown>> = [];
  const pinned: string[] = [];
  const deps: CodexTakeoverDeps = {
    codexChatManager: {
      createSession: (agentId, options) => { log.push('create'); created.push({ agentId, ...options }); return 'codex-9'; },
      getSession: () => undefined,
      mirrorsOf: () => opts.mirrors ?? [],
      close: async (id) => { log.push(`close:${id}`); },
      locateThread: () => (opts.threadOnDisk === false ? null : { file: ROLLOUT, cwd: opts.threadCwd === undefined ? '/w/ticket-1' : opts.threadCwd }),
      liveInstanceFor: () => undefined,
    },
    terminals: { get: (id) => (id === 'term-1' ? { id, agentId: 'agent_1', cwd: opts.terminalCwd ?? '/w/ticket-1', ptyPid: 100, claudeHomeDir: '/h' } : undefined) },
    placementOf: () => ({ confinement: null, env: {}, callSource: 'chat' as const }),
    jobOf: () => (opts.job === null ? null : { jobId: 'job_1', threadId: opts.job?.threadId ?? THREAD, pin: (id) => { pinned.push(id); } }),
    snapshot: () => snapshot(opts.procs ?? codexTree(), opts.fds ?? { 300: [ROLLOUT] }, opts.shellCwd ?? null),
    kill: (pid, sig) => { log.push(`kill:${pid}:${sig}`); alive.delete(pid); },
    isAlive: (pid) => alive.has(pid),
    sleep: async () => undefined,
  };
  return { deps, log, created, pinned };
}

describe('takeOverTerminalCodex', () => {
  it('stops the terminal\'s codex, retires the mirrors, then resumes the thread in a chat bound to the job', async () => {
    const h = harness({ mirrors: ['codex-2'] });
    const result = await takeOverTerminalCodex(h.deps, { agentId: 'agent_1', terminalId: 'term-1' });

    // The native codex (not the launcher) is signalled, and gone before anything else writes.
    expect(h.log).toEqual(['kill:300:SIGTERM', 'close:codex-2', 'create']);
    expect(h.created[0]).toMatchObject({
      agentId: 'agent_1',
      cwd: '/w/ticket-1',
      terminalId: 'term-1',
      resumeThreadId: THREAD,
      jobId: 'job_1',
      // What the TUI was launched with carries over.
      sandbox: 'danger-full-access',
      model: 'gpt-5.5',
    });
    expect(h.pinned).toEqual([THREAD]);
    expect(result).toEqual({ instanceId: 'codex-9', claudeSessionId: THREAD, cwd: '/w/ticket-1', resumed: true, stoppedTerminalCoder: true, retiredMirrors: ['codex-2'] });
  });

  it("runs the chat with the env of the terminal's job, as its shell had — `runhq ready-for-review` still resolves the job", async () => {
    const h = harness();
    await takeOverTerminalCodex(
      { ...h.deps, placementOf: () => ({ confinement: null, env: { RUNHQ_JOB_ID: 'job_1', RUNHQ_READY_TOKEN: 'tok' }, callSource: 'job' as const }) },
      { agentId: 'agent_1', terminalId: 'term-1' },
    );
    expect(h.created[0]).toMatchObject({ env: { RUNHQ_JOB_ID: 'job_1', RUNHQ_READY_TOKEN: 'tok' } });
  });

  it('continues the thread the mirror named when the terminal\'s codex already exited', async () => {
    const h = harness({ procs: [p(100, 1, 'bash', ['bash'])] });
    const result = await takeOverTerminalCodex(h.deps, { agentId: 'agent_1', terminalId: 'term-1', threadId: THREAD });
    expect(h.log).toEqual(['create']);
    expect(result).toMatchObject({ claudeSessionId: THREAD, resumed: true, stoppedTerminalCoder: false });
  });

  it('continues the thread where the shell now is — a job terminal spawned in the shared checkout cd\'s into its worktree', async () => {
    const h = harness({ procs: [p(100, 1, 'bash', ['bash'])], terminalCwd: '/w/checkout', shellCwd: '/w/ticket-1' });
    const result = await takeOverTerminalCodex(h.deps, { agentId: 'agent_1', terminalId: 'term-1', threadId: THREAD });
    expect(h.created[0]).toMatchObject({ cwd: '/w/ticket-1', resumeThreadId: THREAD });
    expect(result).toMatchObject({ cwd: '/w/ticket-1', resumed: true });
  });

  it('refuses to continue a named thread that was had in another folder — another channel\'s conversation', async () => {
    const h = harness({ procs: [p(100, 1, 'bash', ['bash'])], threadCwd: '/w/someone-else' });
    await expect(takeOverTerminalCodex(h.deps, { agentId: 'agent_1', terminalId: 'term-1', threadId: THREAD })).rejects.toMatchObject({ code: 'NO_CONVERSATION', message: expect.stringMatching(/another folder/) });
    const unknownHome = harness({ procs: [p(100, 1, 'bash', ['bash'])], threadCwd: null });
    await expect(takeOverTerminalCodex(unknownHome.deps, { agentId: 'agent_1', terminalId: 'term-1', threadId: THREAD })).rejects.toMatchObject({ code: 'NO_CONVERSATION' });
    expect(h.created).toHaveLength(0);
  });

  it('does not bind a thread that is not the job\'s own to the job', async () => {
    const h = harness({ job: { threadId: '019c2a55-1111-7222-8333-944455556666' } });
    await takeOverTerminalCodex(h.deps, { agentId: 'agent_1', terminalId: 'term-1' });
    expect(h.created[0].jobId).toBeUndefined();
    expect(h.pinned).toEqual([]);
  });

  it('refuses to kill a codex whose thread it cannot identify', async () => {
    const h = harness({ fds: {} });
    await expect(takeOverTerminalCodex(h.deps, { agentId: 'agent_1', terminalId: 'term-1', threadId: THREAD })).rejects.toMatchObject({ code: 'CLAUDE_UNIDENTIFIED' });
    expect(h.log).toEqual([]);
  });

  it('refuses a terminal of another channel, and a free shell with nothing named', async () => {
    const h = harness({ procs: [p(100, 1, 'bash', ['bash'])] });
    await expect(takeOverTerminalCodex(h.deps, { agentId: 'agent_2', terminalId: 'term-1' })).rejects.toBeInstanceOf(TakeoverError);
    await expect(takeOverTerminalCodex(h.deps, { agentId: 'agent_1', terminalId: 'term-1' })).rejects.toMatchObject({ code: 'NO_CONVERSATION' });
  });

  it('says it could not stop a codex that survives SIGKILL, and opens nothing', async () => {
    const h = harness();
    h.deps.kill = (pid, sig) => { h.log.push(`kill:${pid}:${sig}`); };
    h.deps.termGraceMs = 0;
    await expect(takeOverTerminalCodex(h.deps, { agentId: 'agent_1', terminalId: 'term-1' })).rejects.toMatchObject({ code: 'STOP_FAILED', message: expect.stringContaining('codex') });
    expect(h.created).toHaveLength(0);
  });
});
