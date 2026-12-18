import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ProcInfo, ProcSnapshot } from './procTree.js';
import { probeTerminalActivity, resolveShellPid, sameActivity } from './terminalStateProbe.js';

const SID = '0e000016-0000-4000-8000-000000000000';
let home: string;

function snapshot(procs: ProcInfo[]): ProcSnapshot {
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
    cwdOf: () => null,
    openFilesOf: () => [],
  };
}

function p(pid: number, ppid: number, comm: string, argv: string[] = [comm], starttime = '1'): ProcInfo {
  return { pid, ppid, comm, argv, starttime };
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tsp-'));
  fs.mkdirSync(path.join(home, '.claude', 'sessions'), { recursive: true });
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe('probeTerminalActivity', () => {
  it('reports an idle shell as not running', () => {
    const state = probeTerminalActivity(snapshot([p(100, 1, 'bash')]), { ptyPid: 100, claudeHomeDir: home });
    expect(state).toEqual({ foreground: null, claude: null, claudeUnidentified: false, codex: null, codexUnidentified: false, inputReader: null });
  });

  it('names the foreground process', () => {
    const state = probeTerminalActivity(snapshot([p(100, 1, 'bash'), p(200, 100, 'vim', ['vim', 'x'])]), { ptyPid: 100, claudeHomeDir: home });
    expect(state.foreground).toEqual({ pid: 200, name: 'vim' });
    expect(state.claude).toBeNull();
  });

  it('identifies the conversation a claude here is on', () => {
    fs.writeFileSync(path.join(home, '.claude', 'sessions', '300.json'), JSON.stringify({ pid: 300, sessionId: SID, cwd: '/w', procStart: '77', name: 'task:x', status: 'idle' }));
    const tree = snapshot([p(100, 1, 'bash'), p(300, 100, 'claude', ['claude', 'task:x', '--name', 'task:x'], '77')]);
    const state = probeTerminalActivity(tree, { ptyPid: 100, claudeHomeDir: home });
    expect(state.foreground).toEqual({ pid: 300, name: 'claude' });
    expect(state.claude).toEqual({ pid: 300, procStart: '77', claudeSessionId: SID, name: 'task:x', activity: 'idle', cwd: '/w', source: 'registry' });
    expect(state.claudeUnidentified).toBe(false);
  });

  it('says so when a claude runs here but cannot be identified', () => {
    const tree = snapshot([p(100, 1, 'bash'), p(300, 100, 'claude', ['claude'])]);
    const state = probeTerminalActivity(tree, { ptyPid: 100, claudeHomeDir: home });
    expect(state.claude).toBeNull();
    expect(state.claudeUnidentified).toBe(true);
  });

  it('looks through bwrap to the real shell in a confined terminal', () => {
    const tree = snapshot([p(100, 1, 'bwrap'), p(150, 100, 'bash'), p(300, 150, 'claude', ['claude'])]);
    expect(resolveShellPid(tree, 100)).toBe(150);
    const state = probeTerminalActivity(tree, { ptyPid: 100, claudeHomeDir: home });
    expect(state.foreground?.name).toBe('claude');
    // An idle confined shell is idle — the inner bash is the shell, not a job.
    expect(probeTerminalActivity(snapshot([p(100, 1, 'bwrap'), p(150, 100, 'bash')]), { ptyPid: 100, claudeHomeDir: home }).foreground).toBeNull();
  });
});

describe('sameActivity', () => {
  it('compares structurally, and never matches an unprobed state', () => {
    const a = { foreground: { pid: 1, name: 'claude' }, claude: null, claudeUnidentified: true, codex: null, codexUnidentified: false, inputReader: null };
    expect(sameActivity(a, { ...a })).toBe(true);
    expect(sameActivity(a, { ...a, claudeUnidentified: false })).toBe(false);
    expect(sameActivity(null, a)).toBe(false);
  });
});

describe('probeTerminalActivity — a codex TUI', () => {
  const THREAD = '0e000005-0000-7000-8000-000000000000';
  const ROLLOUT = `/h/.codex/sessions/2026/09/28/rollout-2026-09-28T12-22-52-${THREAD}.jsonl`;
  // The shell's foreground is the npm launcher, `node` — not `codex`.
  const tree = () => [p(100, 1, 'bash'), p(200, 100, 'node', ['node', '/h/.npm-global/bin/codex', '--sandbox', 'danger-full-access']), p(300, 200, 'codex', ['/h/vendor/bin/codex', '--sandbox', 'danger-full-access'])];

  it('reports the thread the codex holds open, though the foreground is its node launcher', () => {
    const snap = { ...snapshot(tree()), openFilesOf: (pid: number) => (pid === 300 ? [ROLLOUT] : []), cwdOf: (pid: number) => (pid === 300 ? '/w' : null) };
    const state = probeTerminalActivity(snap, { ptyPid: 100, claudeHomeDir: home });
    expect(state.foreground).toEqual({ pid: 200, name: 'node' });
    expect(state.codex).toEqual({ pid: 300, threadId: THREAD, cwd: '/w' });
    expect(state.codexUnidentified).toBe(false);
    expect(state.claude).toBeNull();
  });

  it('says a codex runs but its thread is unknown when it holds no rollout', () => {
    const state = probeTerminalActivity(snapshot(tree()), { ptyPid: 100, claudeHomeDir: home });
    expect(state.codex).toBeNull();
    expect(state.codexUnidentified).toBe(true);
  });

  it('counts a change of thread as a change', () => {
    const a = { foreground: null, claude: null, claudeUnidentified: false, codex: { pid: 3, threadId: THREAD, cwd: '/w' }, codexUnidentified: false, inputReader: null };
    expect(sameActivity(a, { ...a })).toBe(true);
    expect(sameActivity(a, { ...a, codex: { ...a.codex, threadId: 'x' } })).toBe(false);
    expect(sameActivity(a, { ...a, codex: null, codexUnidentified: true, inputReader: null })).toBe(false);
  });
});

