/**
 * Which thread is a terminal's Codex on? The process tree below is the one a
 * job's coder terminal really has (probed on codex-cli 0.155): the shell runs
 * the npm launcher (`node …/bin/codex`), which runs the native binary, which
 * holds its rollout open.
 */
import { describe, it, expect } from 'vitest';
import type { ProcInfo, ProcSnapshot } from '../procTree.js';
import { codexLaunchSettingsFromArgv } from './codexTerminalTakeover.js';
import { isCodexProcess, resolveTerminalCodexSession, threadIdFromArgv, threadIdFromRolloutPath } from './terminalCodexSession.js';

const THREAD = '0e000005-0000-7000-8000-000000000000';
const OTHER = '019c2a55-1111-7222-8333-944455556666';
const ROLLOUT = `/home/u/.codex/sessions/2026/09/28/rollout-2026-09-28T12-22-52-${THREAD}.jsonl`;
const NATIVE = '/home/u/.npm-global/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex';

function snapshot(procs: ProcInfo[], fds: Record<number, string[]> = {}, cwds: Record<number, string> = {}): ProcSnapshot {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const children = (pid: number) => procs.filter((p) => p.ppid === pid).map((p) => p.pid);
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
    cwdOf: (pid) => cwds[pid] ?? null,
    openFilesOf: (pid) => fds[pid] ?? [],
  };
}

const p = (pid: number, ppid: number, comm: string, argv: string[], starttime = '9'): ProcInfo => ({ pid, ppid, comm, argv, starttime });

const jobTree = (nativeArgv: string[] = [NATIVE, '--sandbox', 'danger-full-access', '--ask-for-approval', 'never', '# Task: …']) => [
  p(100, 1, 'bash', ['bash']),
  p(200, 100, 'node', ['node', '/home/u/.npm-global/bin/codex', ...nativeArgv.slice(1)]),
  p(300, 200, 'codex', nativeArgv, '42'),
  p(400, 300, 'codex-code-mode', [NATIVE + '-code-mode-host']),
];

describe('resolveTerminalCodexSession', () => {
  it('reads the thread from the rollout the native codex holds open, below the node launcher', () => {
    const snap = snapshot(jobTree(), { 300: ['/dev/pts/3', 'socket:[1]', ROLLOUT] }, { 300: '/w/ticket-1' });
    expect(resolveTerminalCodexSession(snap, 100)).toEqual({
      pid: 300,
      procStart: '42',
      launcherPid: 200,
      threadId: THREAD,
      rolloutFile: ROLLOUT,
      cwd: '/w/ticket-1',
      source: 'rollout',
    });
  });

  it('falls back to the thread `codex resume <id>` names when no rollout is open yet', () => {
    const snap = snapshot(jobTree([NATIVE, 'resume', THREAD, '--sandbox', 'danger-full-access']));
    expect(resolveTerminalCodexSession(snap, 100)).toMatchObject({ threadId: THREAD, rolloutFile: null, source: 'argv' });
  });

  it('prefers the open rollout over argv — the TUI may have moved to a new thread (/new)', () => {
    const other = ROLLOUT.replace(THREAD, OTHER);
    const snap = snapshot(jobTree([NATIVE, 'resume', THREAD]), { 300: [other] });
    expect(resolveTerminalCodexSession(snap, 100)?.threadId).toBe(OTHER);
  });

  it('does not guess: no rollout and no id in argv, or two threads open at once, is null', () => {
    expect(resolveTerminalCodexSession(snapshot(jobTree()), 100)).toBeNull();
    const two = snapshot(jobTree(), { 300: [ROLLOUT, ROLLOUT.replace(THREAD, OTHER)] });
    expect(resolveTerminalCodexSession(two, 100)).toBeNull();
  });

  it('ignores a lookalike file outside a sessions tree', () => {
    const snap = snapshot(jobTree(), { 300: [`/w/ticket-1/rollout-x-${THREAD}.jsonl`] });
    expect(resolveTerminalCodexSession(snap, 100)).toBeNull();
  });

  it('finds nothing in a shell that runs no codex', () => {
    expect(resolveTerminalCodexSession(snapshot([p(100, 1, 'bash', ['bash']), p(200, 100, 'node', ['node', 'server.js'])]), 100)).toBeNull();
  });
});

describe('recognising the CLI', () => {
  it('knows the native binary and the node launcher, and nothing else named like them', () => {
    expect(isCodexProcess(p(1, 0, 'codex', [NATIVE]))).toBe(true);
    expect(isCodexProcess(p(1, 0, 'node', ['node', '/x/bin/codex']))).toBe(true);
    expect(isCodexProcess(p(1, 0, 'node', ['node', '/x/bin/codex.js']))).toBe(true);
    expect(isCodexProcess(p(1, 0, 'node', ['node', 'server.js']))).toBe(false);
    expect(isCodexProcess(p(1, 0, 'codex-code-mode', [NATIVE + '-code-mode-host']))).toBe(false);
  });

  it('reads thread ids from rollout names and `resume` argv only', () => {
    expect(threadIdFromRolloutPath(ROLLOUT)).toBe(THREAD);
    expect(threadIdFromRolloutPath('/x/notes.jsonl')).toBeNull();
    expect(threadIdFromArgv(['codex', 'resume', THREAD])).toBe(THREAD);
    expect(threadIdFromArgv(['codex', 'resume', 'not-a-uuid'])).toBeNull();
    expect(threadIdFromArgv(['codex', THREAD])).toBeNull();
  });
});

describe('codexLaunchSettingsFromArgv', () => {
  it('reads the sandbox, model and effort a TUI was launched with; absent flags stay null', () => {
    expect(codexLaunchSettingsFromArgv([NATIVE, '--sandbox', 'danger-full-access', '--ask-for-approval', 'never'])).toEqual({ sandbox: 'danger-full-access', model: null, effort: null });
    expect(codexLaunchSettingsFromArgv([NATIVE, '-m', 'gpt-5.5', '-c', 'model_reasoning_effort="high"', '-s', 'workspace-write'])).toEqual({ sandbox: 'workspace-write', model: 'gpt-5.5', effort: 'high' });
    expect(codexLaunchSettingsFromArgv([NATIVE, '--dangerously-bypass-approvals-and-sandbox'])).toEqual({ sandbox: 'danger-full-access', model: null, effort: null });
    expect(codexLaunchSettingsFromArgv([NATIVE, '--sandbox', 'bogus'])).toEqual({ sandbox: null, model: null, effort: null });
  });
});
