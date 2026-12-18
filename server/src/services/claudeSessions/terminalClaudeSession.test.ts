import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ProcInfo, ProcSnapshot } from '../procTree.js';
import { readClaudeProcessRecord } from './claudeProcessRegistry.js';
import {
  findClaudeUnderShell,
  isClaudeProcess,
  resolveTerminalClaudeSession,
  sessionIdFromArgv,
} from './terminalClaudeSession.js';

/**
 * Identifying a terminal's conversation exactly — the one input a handoff
 * cannot afford to guess. The process tree is a hand-built snapshot; the CLI's
 * registry is a real file in a temp HOME, in the shape the CLI writes it.
 */

const SID = '0e000016-0000-4000-8000-000000000000';
const OTHER = 'bbbbbbbb-1111-2222-3333-444444444444';

let home: string;

function snapshot(procs: ProcInfo[], cwds: Record<number, string> = {}): ProcSnapshot {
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
    openFilesOf: () => [],
  };
}

function registry(pid: number, record: Record<string, unknown>): void {
  const dir = path.join(home, '.claude', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify({ pid, ...record }));
}

const shell: ProcInfo = { pid: 100, ppid: 1, comm: 'bash', starttime: '10', argv: ['/bin/bash', '--login', '-i'] };

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-registry-'));
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe('isClaudeProcess', () => {
  it('matches the CLI by argv[0], not by a mention of the word', () => {
    expect(isClaudeProcess({ pid: 1, ppid: 0, comm: 'claude', starttime: '1', argv: ['claude', 'task:x', '--name', 'task:x'] })).toBe(true);
    expect(isClaudeProcess({ pid: 1, ppid: 0, comm: 'node', starttime: '1', argv: ['node', '/usr/local/bin/claude', '--resume', SID] })).toBe(true);
    expect(isClaudeProcess({ pid: 1, ppid: 0, comm: 'grep', starttime: '1', argv: ['grep', 'claude', 'log.txt'] })).toBe(false);
    expect(isClaudeProcess({ pid: 1, ppid: 0, comm: 'bash', starttime: '1', argv: ['bash', '-c', 'claude --help'] })).toBe(false);
  });
});

describe('sessionIdFromArgv', () => {
  it('reads --session-id, --resume and -r when they carry a uuid', () => {
    expect(sessionIdFromArgv(['claude', '--session-id', SID])).toBe(SID);
    expect(sessionIdFromArgv(['claude', '--resume', SID, '-p', 'hi'])).toBe(SID);
    expect(sessionIdFromArgv(['claude', '-r', SID])).toBe(SID);
  });

  it('does not mistake a session NAME for an id', () => {
    // `claude --resume task:<jobId>` resumes by name; the id is only in the registry.
    expect(sessionIdFromArgv(['claude', '--resume', 'task:ee1ece1e', '--dangerously-skip-permissions'])).toBeNull();
    expect(sessionIdFromArgv(['claude', '--name', 'task:ee1ece1e'])).toBeNull();
  });
});

describe('readClaudeProcessRecord', () => {
  it('parses the CLI record shape', () => {
    registry(4250, { sessionId: SID, cwd: '/w/x', procStart: '832316', name: 'task:x', status: 'idle', startedAt: 5 });
    expect(readClaudeProcessRecord(4250, home)).toEqual({
      pid: 4250, sessionId: SID, cwd: '/w/x', name: 'task:x', status: 'idle', procStart: '832316', startedAt: 5,
    });
  });

  it('returns null for a missing, malformed, or id-less record', () => {
    expect(readClaudeProcessRecord(1, home)).toBeNull();
    registry(2, { sessionId: 'not-a-uuid' });
    expect(readClaudeProcessRecord(2, home)).toBeNull();
    fs.writeFileSync(path.join(home, '.claude', 'sessions', '3.json'), '{ broken');
    expect(readClaudeProcessRecord(3, home)).toBeNull();
  });
});

describe('resolveTerminalClaudeSession', () => {
  const claude: ProcInfo = { pid: 4250, ppid: 100, comm: 'claude', starttime: '832316', argv: ['claude', 'task:x', '--name', 'task:x'] };

  it('finds the claude under the shell even through a sandbox wrapper', () => {
    const bwrap: ProcInfo = { pid: 200, ppid: 100, comm: 'bwrap', starttime: '11', argv: ['bwrap', '--ro-bind', '/', '/'] };
    const inner: ProcInfo = { pid: 300, ppid: 200, comm: 'bash', starttime: '12', argv: ['/bin/bash', '--login', '-i'] };
    const wrapped = { ...claude, ppid: 300 };
    expect(findClaudeUnderShell(snapshot([shell, bwrap, inner, wrapped]), 100)?.pid).toBe(4250);
  });

  it('identifies the conversation from the CLI registry for a bare `claude` with no id in argv', () => {
    registry(4250, { sessionId: SID, cwd: '/w/x', procStart: '832316', name: 'task:x', status: 'idle' });
    const found = resolveTerminalClaudeSession({ snapshot: snapshot([shell, claude]), shellPid: 100, homeDir: home });
    expect(found).toEqual({
      pid: 4250, procStart: '832316', claudeSessionId: SID, cwd: '/w/x', name: 'task:x', activity: 'idle', source: 'registry',
      launch: { model: null, permissionMode: null, effort: null },
    });
  });

  it('reports a turn in flight when the registry status is not idle', () => {
    registry(4250, { sessionId: SID, cwd: '/w/x', procStart: '832316', status: 'running' });
    expect(resolveTerminalClaudeSession({ snapshot: snapshot([shell, claude]), shellPid: 100, homeDir: home })?.activity).toBe('working');
  });

  it('distrusts a registry record left by a previous process that had this pid', () => {
    // Same pid, different start time: the file describes a dead process.
    registry(4250, { sessionId: OTHER, cwd: '/w/x', procStart: '1' });
    const found = resolveTerminalClaudeSession({ snapshot: snapshot([shell, claude]), shellPid: 100, homeDir: home });
    expect(found).toBeNull();
  });

  it('takes an id named in argv first — a documented flag beats the CLI\'s internal registry', () => {
    const pinned = { ...claude, argv: ['claude', '--resume', SID] };
    // Even with a registry record present (naming another id), argv wins.
    registry(4250, { sessionId: OTHER, cwd: '/w/x', procStart: '77' });
    const found = resolveTerminalClaudeSession({ snapshot: snapshot([shell, pinned], { 4250: '/w/x' }), shellPid: 100, homeDir: home });
    expect(found).toMatchObject({ claudeSessionId: SID, cwd: '/w/x', source: 'argv', activity: 'unknown' });
  });

  it("reads a job coder's turn state from the registry even though argv named its conversation", () => {
    // A job's coder is launched with its conversation in argv, so the
    // registry is never needed to IDENTIFY it — but it is still the only
    // place the CLI says whether a turn is running. Without it every job
    // coder read `unknown`, and a coder mid-turn after `ready-for-review`
    // looked at rest to the deploy that archived it.
    const coder = { ...claude, argv: ['claude', '--session-id', SID, '--dangerously-skip-permissions'] };
    registry(4250, { sessionId: SID, cwd: '/w/x', procStart: '832316', status: 'busy' });
    const snap = snapshot([shell, coder], { 4250: '/w/x' });
    expect(resolveTerminalClaudeSession({ snapshot: snap, shellPid: 100, homeDir: home })).toMatchObject({ source: 'argv', activity: 'working' });
    registry(4250, { sessionId: SID, cwd: '/w/x', procStart: '832316', status: 'idle' });
    expect(resolveTerminalClaudeSession({ snapshot: snap, shellPid: 100, homeDir: home })?.activity).toBe('idle');
    // A record from a previous holder of the pid says nothing about this process.
    registry(4250, { sessionId: SID, cwd: '/w/x', procStart: '1', status: 'busy' });
    expect(resolveTerminalClaudeSession({ snapshot: snap, shellPid: 100, homeDir: home })?.activity).toBe('unknown');
  });

  it("uses the job's pre-assigned session when argv and registry are silent and its transcript exists", () => {
    const dir = path.join(home, '.claude', 'projects', '-w-x');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${SID}.jsonl`), '');
    const relaunched = { ...claude, argv: ['claude', '--resume', 'task:x', '--dangerously-skip-permissions'] };
    const found = resolveTerminalClaudeSession({ snapshot: snapshot([shell, relaunched], { 4250: '/w/x' }), shellPid: 100, homeDir: home, expectedSessionId: SID });
    expect(found).toMatchObject({ claudeSessionId: SID, source: 'job-session', cwd: '/w/x' });
    // …but not when that transcript is not where this process files them.
    expect(resolveTerminalClaudeSession({ snapshot: snapshot([shell, relaunched], { 4250: '/elsewhere' }), shellPid: 100, homeDir: home, expectedSessionId: SID })).toBeNull();
  });

  it('prefers what the process itself reports over the job\'s pre-assigned id (a /clear moved on)', () => {
    const dir = path.join(home, '.claude', 'projects', '-w-x');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${SID}.jsonl`), '');
    registry(4250, { sessionId: OTHER, cwd: '/w/x', procStart: '832316', status: 'idle' });
    const found = resolveTerminalClaudeSession({ snapshot: snapshot([shell, claude], { 4250: '/w/x' }), shellPid: 100, homeDir: home, expectedSessionId: SID });
    expect(found).toMatchObject({ claudeSessionId: OTHER, source: 'registry' });
  });

  it('answers null — never a guess — when neither source knows', () => {
    expect(resolveTerminalClaudeSession({ snapshot: snapshot([shell, claude]), shellPid: 100, homeDir: home })).toBeNull();
  });

  it('answers null for a shell running something else, or nothing', () => {
    const vim: ProcInfo = { pid: 5, ppid: 100, comm: 'vim', starttime: '3', argv: ['vim', 'notes.md'] };
    expect(resolveTerminalClaudeSession({ snapshot: snapshot([shell, vim]), shellPid: 100, homeDir: home })).toBeNull();
    expect(resolveTerminalClaudeSession({ snapshot: snapshot([shell]), shellPid: 100, homeDir: home })).toBeNull();
  });
});

import { launchSettingsFromArgv } from './terminalClaudeSession.js';

describe('launchSettingsFromArgv', () => {
  it('reads model, permission mode and effort, in both flag spellings', () => {
    expect(launchSettingsFromArgv(['claude', '--model', 'sonnet', '--permission-mode', 'plan', '--effort', 'low'])).toEqual({ model: 'sonnet', permissionMode: 'plan', effort: 'low' });
    expect(launchSettingsFromArgv(['claude', '--model=haiku', '--effort=max'])).toEqual({ model: 'haiku', permissionMode: null, effort: 'max' });
  });
  it("maps the coder's --dangerously-skip-permissions to the bypass mode", () => {
    expect(launchSettingsFromArgv(['claude', 'task:x', '--name', 'task:x', '--dangerously-skip-permissions'])).toEqual({ model: null, permissionMode: 'bypassPermissions', effort: null });
  });
  it('reports nothing rather than a guess for a bare launch', () => {
    expect(launchSettingsFromArgv(['claude'])).toEqual({ model: null, permissionMode: null, effort: null });
  });
});
