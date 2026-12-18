import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ClaudeCodeSessionManager, type ClaudeChild } from '../ClaudeCodeSessionManager.js';
import { ClaudeSessionCatalog } from './ClaudeSessionCatalog.js';
import { projectSlug } from './transcriptPaths.js';
import type { ProcInfo, ProcSnapshot } from '../procTree.js';
import { releaseToTerminal, takeOverTerminal, TakeoverError, type TakeoverDeps, type TakeoverTerminal } from './terminalTakeover.js';
import { claudeResumeCommand } from './resumeCommand.js';

/**
 * The handoff in both directions, driven against a real transcript directory
 * and a fake process tree: the assertions are about ORDER — the old writer is
 * gone before the new one attaches — and about which conversation the new
 * writer is attached to.
 */

const SID = '0e000016-0000-4000-8000-000000000000';
const CWD = '/app/data/home/worktrees/ticket-x';

class SilentChild extends EventEmitter implements ClaudeChild {
  pid = 1;
  stdin = { write: () => true };
  stdout = { on: () => undefined };
  stderr = { on: () => undefined };
  kill() {
    setTimeout(() => this.emit('exit', 0), 1);
    return true;
  }
}

let home: string;
let manager: ClaudeCodeSessionManager;
let spawnArgs: string[][];
let procs: ProcInfo[];
let killed: Array<{ pid: number; signal: string }>;
let alive: Set<string>;
let written: Array<{ terminalId: string; data: string }>;
let terminals: Map<string, TakeoverTerminal>;

function snapshot(): ProcSnapshot {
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
    cwdOf: () => CWD,
    openFilesOf: () => [],
  };
}

function deps(): TakeoverDeps {
  return {
    claudeCodeManager: manager,
    catalog: new ClaudeSessionCatalog({ homeDir: home }),
    placementOf: () => ({ confinement: null, env: {}, callSource: 'chat' as const }),
    terminals: {
      get: (id) => terminals.get(id),
      write: (id, data) => {
        written.push({ terminalId: id, data });
        return true;
      },
    },
    snapshot,
    kill: (pid, signal) => {
      killed.push({ pid, signal });
      // The fake process dies on SIGTERM, like the real CLI; it is also
      // removed from the tree so later snapshots do not see it.
      alive.delete(`${pid}`);
      procs = procs.filter((p) => p.pid !== pid);
    },
    isAlive: (pid) => alive.has(`${pid}`),
    sleep: () => Promise.resolve(),
    termGraceMs: 50,
  };
}

function registry(pid: number, record: Record<string, unknown>): void {
  const dir = path.join(home, '.claude', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify({ pid, ...record }));
}

function transcript(sessionId: string, lines: unknown[]): void {
  const dir = path.join(home, '.claude', 'projects', projectSlug(CWD));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), lines.map((l) => JSON.stringify(l) + '\n').join(''));
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'takeover-'));
  spawnArgs = [];
  manager = new ClaudeCodeSessionManager({
    spawnFn: (_bin, args) => {
      spawnArgs.push(args);
      return new SilentChild();
    },
    defaultCwd: '/unused',
    followerFactory: () => Object.assign(new EventEmitter(), { start() {}, stop() {} }),
  });
  procs = [{ pid: 100, ppid: 1, comm: 'bash', starttime: '10', argv: ['/bin/bash'] }];
  killed = [];
  alive = new Set();
  written = [];
  terminals = new Map([
    ['terminal-1', { id: 'terminal-1', agentId: 'agent-1', cwd: CWD, ptyPid: 100, claudeHomeDir: home }],
  ]);
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function claudeRunning(status = 'idle'): void {
  procs.push({ pid: 300, ppid: 100, comm: 'claude', starttime: '77', argv: ['claude', 'task:x', '--name', 'task:x'] });
  alive.add('300');
  registry(300, { sessionId: SID, cwd: CWD, procStart: '77', name: 'task:x', status });
}

describe('takeOverTerminal', () => {
  it('stops the TUI, then resumes ITS conversation in a process bound to the terminal, with history', async () => {
    claudeRunning();
    transcript(SID, [
      { type: 'user', cwd: CWD, uuid: 'u1', message: { role: 'user', content: 'fix the bug' } },
      { type: 'assistant', cwd: CWD, uuid: 'a1', message: { role: 'assistant', id: 'm1', stop_reason: 'end_turn', content: [{ type: 'text', text: 'on it' }] } },
    ]);

    const result = await takeOverTerminal(deps(), { agentId: 'agent-1', terminalId: 'terminal-1' });

    expect(killed).toEqual([{ pid: 300, signal: 'SIGTERM' }]);
    expect(result).toMatchObject({ claudeSessionId: SID, cwd: CWD, resumed: true, stoppedTerminalClaude: true });
    expect(spawnArgs[0]).toEqual(expect.arrayContaining(['--resume', SID]));
    const replay = manager.getReplay(result.instanceId)!;
    expect(replay.terminalId).toBe('terminal-1');
    // `runhq:settings` trails the history marker: the spawned process reports
    // its model and permission mode once `initialize` answers, so the chips can
    // paint from the replay alone.
    expect(replay.events.map((e) => e.type)).toEqual([
      'runhq:session',
      'user',
      'assistant',
      'runhq:history',
      'runhq:settings',
    ]);
    expect(manager.liveInstanceFor(CWD, SID)).toBe(result.instanceId);
  });

  it('pins the same id onto a new process when the TUI never wrote a transcript', async () => {
    claudeRunning();
    const result = await takeOverTerminal(deps(), { agentId: 'agent-1', terminalId: 'terminal-1' });
    expect(result).toMatchObject({ claudeSessionId: SID, resumed: false });
    expect(spawnArgs[0]).toEqual(expect.arrayContaining(['--session-id', SID]));
    expect(spawnArgs[0]).not.toContain('--resume');
  });

  it('does not attach until the TUI is actually gone, escalating to SIGKILL if it lingers', async () => {
    claudeRunning();
    const d = deps();
    let termCount = 0;
    d.kill = (pid, signal) => {
      killed.push({ pid, signal });
      if (signal === 'SIGTERM') {
        termCount++;
        return; // ignores it
      }
      alive.delete(`${pid}`);
      procs = procs.filter((p) => p.pid !== pid);
    };
    const result = await takeOverTerminal(d, { agentId: 'agent-1', terminalId: 'terminal-1' });
    expect(termCount).toBe(1);
    expect(killed.map((k) => k.signal)).toEqual(['SIGTERM', 'SIGKILL']);
    expect(spawnArgs).toHaveLength(1);
    expect(result.stoppedTerminalClaude).toBe(true);
  });

  it('retires any mirror of the conversation, since the process now owns it', async () => {
    claudeRunning();
    const mirrorId = manager.createMirror('agent-1', {
      cwd: CWD, claudeSessionId: SID, terminalId: 'terminal-1', transcriptFile: '/f', seedEvents: [], seedTrimmed: false, inFlight: false, seedOffset: 0,
    });
    await takeOverTerminal(deps(), { agentId: 'agent-1', terminalId: 'terminal-1' });
    expect(manager.getSession(mirrorId)).toBeUndefined();
  });

  it('attaches the named conversation when the terminal sits at a prompt', async () => {
    transcript(SID, [{ type: 'user', cwd: CWD, uuid: 'u1', message: { role: 'user', content: 'earlier' } }]);
    const result = await takeOverTerminal(deps(), { agentId: 'agent-1', terminalId: 'terminal-1', claudeSessionId: SID });
    expect(killed).toEqual([]);
    expect(result).toMatchObject({ claudeSessionId: SID, resumed: true, stoppedTerminalClaude: false });
  });

  it("resumes at the prompt where the shell now is, not where the PTY was spawned — a job's coder cd's into its worktree", async () => {
    // The job's coder terminal was spawned in the shared checkout; its
    // kickoff cd'd into the worktree, where the conversation was written.
    terminals.set('terminal-1', { ...terminals.get('terminal-1')!, cwd: '/app/data/home/shared-checkout' });
    transcript(SID, [{ type: 'user', cwd: CWD, uuid: 'u1', message: { role: 'user', content: 'the earlier turn' } }]);

    const result = await takeOverTerminal(deps(), { agentId: 'agent-1', terminalId: 'terminal-1', claudeSessionId: SID });

    expect(result).toMatchObject({ claudeSessionId: SID, resumed: true, cwd: CWD });
    expect(spawnArgs[0]).toEqual(expect.arrayContaining(['--resume', SID]));
    expect(spawnArgs[0]).not.toContain('--session-id');
    expect(JSON.stringify(manager.getReplay(result.instanceId)?.events)).toContain('the earlier turn');
  });

  it('refuses to kill a claude it cannot identify', async () => {
    procs.push({ pid: 300, ppid: 100, comm: 'claude', starttime: '77', argv: ['claude'] });
    alive.add('300');
    await expect(takeOverTerminal(deps(), { agentId: 'agent-1', terminalId: 'terminal-1' })).rejects.toMatchObject({ code: 'CLAUDE_UNIDENTIFIED' });
    expect(killed).toEqual([]);
  });

  it('refuses when nothing runs and no conversation was named', async () => {
    await expect(takeOverTerminal(deps(), { agentId: 'agent-1', terminalId: 'terminal-1' })).rejects.toMatchObject({ code: 'NO_CONVERSATION' });
  });

  it('will not act on another channel\'s terminal', async () => {
    claudeRunning();
    await expect(takeOverTerminal(deps(), { agentId: 'agent-2', terminalId: 'terminal-1' })).rejects.toBeInstanceOf(TakeoverError);
    expect(killed).toEqual([]);
  });
});

describe('releaseToTerminal', () => {
  it('closes the process, then types the resume into the terminal it came from', async () => {
    const instanceId = manager.createSession('agent-1', { callSource: 'chat', cwd: CWD, sessionId: SID, terminalId: 'terminal-1' });
    const closeSpy = vi.spyOn(manager, 'close');
    const order: string[] = [];
    closeSpy.mockImplementation(async (id: string) => {
      order.push('close');
      return ClaudeCodeSessionManager.prototype.close.call(manager, id, 'test');
    });
    const d = deps();
    d.terminals.write = (id, data) => {
      order.push('write');
      written.push({ terminalId: id, data });
      return true;
    };

    const result = await releaseToTerminal(d, { agentId: 'agent-1', instanceId });
    expect(order).toEqual(['close', 'write']);
    expect(written).toEqual([{ terminalId: 'terminal-1', data: `claude --resume ${SID}\r` }]);
    expect(result).toEqual({ claudeSessionId: SID, terminalId: 'terminal-1', resumeCommand: `claude --resume ${SID}` });
    expect(manager.getSession(instanceId)).toBeUndefined();
    expect(manager.liveInstanceFor(CWD, SID)).toBeUndefined();
  });

  it('hands the mode record over with the conversation — the terminal claude records its own from here', async () => {
    const instanceId = manager.createSession('agent-1', { callSource: 'chat', cwd: CWD, sessionId: SID, terminalId: 'terminal-1', permissionMode: 'plan' });
    const forget = vi.spyOn(manager, 'forgetPermissionMode');

    const result = await releaseToTerminal(deps(), { agentId: 'agent-1', instanceId });

    expect(result.resumeCommand).toBe(`claude --resume ${SID} --permission-mode plan`);
    expect(forget).toHaveBeenCalledWith(SID);
  });

  it('leaves the chat alone when the terminal is busy — a resume typed into vim is not a handoff', async () => {
    const instanceId = manager.createSession('agent-1', { callSource: 'chat', cwd: CWD, sessionId: SID, terminalId: 'terminal-1' });
    procs.push({ pid: 400, ppid: 100, comm: 'vim', starttime: '5', argv: ['vim'] });
    await expect(releaseToTerminal(deps(), { agentId: 'agent-1', instanceId })).rejects.toMatchObject({ code: 'TERMINAL_BUSY' });
    expect(manager.getSession(instanceId)).toBeDefined();
    expect(written).toEqual([]);
  });

  it('still releases the conversation when its terminal is gone, and says so', async () => {
    const instanceId = manager.createSession('agent-1', { callSource: 'chat', cwd: CWD, sessionId: SID, terminalId: 'terminal-gone' });
    const result = await releaseToTerminal(deps(), { agentId: 'agent-1', instanceId });
    expect(result.terminalId).toBeNull();
    expect(result.resumeCommand).toBe(`claude --resume ${SID}`);
    expect(manager.getSession(instanceId)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Settings survive the hand-off in both directions
// ---------------------------------------------------------------------------

describe('settings round-trip: terminal → chat → terminal', () => {
  /** A child that acknowledges control requests, so live setting changes settle. */
  class AnsweringChild extends EventEmitter implements ClaudeChild {
    pid = 1;
    private out = new EventEmitter();
    /** What `get_settings` reports as the running effort — the CLI's own default when no flag was passed. */
    appliedEffort: string | null = 'high';
    stdin = {
      write: (chunk: string) => {
        const msg = JSON.parse(chunk) as { type: string; request_id?: string; request?: { subtype?: string } };
        if (msg.type === 'control_request' && msg.request_id) {
          const response = msg.request?.subtype === 'get_settings' ? { applied: { effort: this.appliedEffort } } : undefined;
          const reply = JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } }) + '\n';
          setTimeout(() => this.out.emit('data', Buffer.from(reply)), 0);
        }
        return true;
      },
    };
    stdout = { on: (_e: 'data', cb: (c: Buffer | string) => void) => this.out.on('data', cb) };
    stderr = { on: () => undefined };
    kill() {
      setTimeout(() => this.emit('exit', 0), 1);
      return true;
    }
  }

  it('inherits bypass + Sonnet from the terminal, then hands plan + Haiku back to it', async () => {
    manager = new ClaudeCodeSessionManager({
      spawnFn: (_bin, args) => { spawnArgs.push(args); return new AnsweringChild(); },
      defaultCwd: '/unused',
      followerFactory: () => Object.assign(new EventEmitter(), { start() {}, stop() {} }),
    });
    // The coder was launched the way the job template launches it, on Sonnet.
    procs.push({ pid: 300, ppid: 100, comm: 'claude', starttime: '77', argv: ['claude', 'task:x', '--name', 'task:x', '--dangerously-skip-permissions', '--model', 'sonnet'] });
    alive.add('300');
    registry(300, { sessionId: SID, cwd: CWD, procStart: '77', name: 'task:x', status: 'idle' });
    transcript(SID, [
      { type: 'permission-mode', permissionMode: 'bypassPermissions', cwd: CWD },
      { type: 'user', cwd: CWD, uuid: 'u1', message: { role: 'user', content: 'go' } },
      { type: 'assistant', cwd: CWD, uuid: 'a1', message: { role: 'assistant', id: 'm1', model: 'claude-sonnet-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'on it' }] } },
    ]);

    const taken = await takeOverTerminal(deps(), { agentId: 'agent-1', terminalId: 'terminal-1' });
    // The chat process runs under the same permissions, on the same model —
    // and says so from its first event, before any turn.
    expect(spawnArgs[0]).toEqual(expect.arrayContaining(['--permission-mode', 'bypassPermissions', '--model', 'sonnet']));
    expect(manager.getSettings(taken.instanceId)).toMatchObject({ permissionMode: 'bypassPermissions', model: 'sonnet' });
    expect(manager.getReplay(taken.instanceId)!.events.find((e) => e.type === 'runhq:settings')).toMatchObject({ permissionMode: 'bypassPermissions', model: 'sonnet' });

    // The user changes both in the chat.
    await manager.setPermissionMode(taken.instanceId, 'plan');
    await manager.setModel(taken.instanceId, 'haiku');

    // Handing back types a resume that carries them.
    const released = await releaseToTerminal(deps(), { agentId: 'agent-1', instanceId: taken.instanceId });
    expect(released.resumeCommand).toBe(`claude --resume ${SID} --model haiku --permission-mode plan`);
    expect(written).toEqual([{ terminalId: 'terminal-1', data: `claude --resume ${SID} --model haiku --permission-mode plan\r` }]);
  });

  it('hands back the effort the chat was LAUNCHED with, never the default the CLI reports', async () => {
    manager = new ClaudeCodeSessionManager({
      spawnFn: (_bin, args) => { spawnArgs.push(args); return new AnsweringChild(); },
      defaultCwd: '/unused',
      followerFactory: () => Object.assign(new EventEmitter(), { start() {}, stop() {} }),
    });
    // No --effort on the terminal's coder: the chat is spawned without one
    // too, and the CLI reports the level it settled on by itself.
    claudeRunning();
    transcript(SID, [{ type: 'assistant', cwd: CWD, uuid: 'a1', message: { role: 'assistant', id: 'm1', model: 'claude-sonnet-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'hi' }] } }]);
    const taken = await takeOverTerminal(deps(), { agentId: 'agent-1', terminalId: 'terminal-1' });
    expect(spawnArgs[0]).not.toContain('--effort');
    await new Promise((r) => setTimeout(r, 20));
    // Shown as the running level…
    expect(manager.getSettings(taken.instanceId)!.effort).toBe('high');
    // …but a default is not a choice: pinning it on the resume would hold the
    // conversation at today's default past a later change of settings.json.
    const released = await releaseToTerminal(deps(), { agentId: 'agent-1', instanceId: taken.instanceId });
    expect(released.resumeCommand).toBe(`claude --resume ${SID} --model claude-sonnet-5`);
  });

  it('carries a launch --effort through the chat and back to the terminal', async () => {
    manager = new ClaudeCodeSessionManager({
      spawnFn: (_bin, args) => { spawnArgs.push(args); return new AnsweringChild(); },
      defaultCwd: '/unused',
      followerFactory: () => Object.assign(new EventEmitter(), { start() {}, stop() {} }),
    });
    procs.push({ pid: 300, ppid: 100, comm: 'claude', starttime: '77', argv: ['claude', 'task:x', '--name', 'task:x', '--effort', 'xhigh'] });
    alive.add('300');
    registry(300, { sessionId: SID, cwd: CWD, procStart: '77', name: 'task:x', status: 'idle' });
    transcript(SID, []);
    const taken = await takeOverTerminal(deps(), { agentId: 'agent-1', terminalId: 'terminal-1' });
    expect(spawnArgs[0]).toEqual(expect.arrayContaining(['--effort', 'xhigh']));
    expect(manager.getSession(taken.instanceId)!.launchEffort).toBe('xhigh');
    const released = await releaseToTerminal(deps(), { agentId: 'agent-1', instanceId: taken.instanceId });
    expect(released.resumeCommand).toBe(`claude --resume ${SID} --effort xhigh`);
  });

  it("uses the transcript's current mode over the launch flag, and the conversation's model when argv has none", async () => {
    // Launched with bypass, but the TUI was switched to `auto` (shift+tab) —
    // the transcript's latest record is the truth; the model was never a
    // flag, so the transcript's latest assistant model is what the chat shows.
    claudeRunning();
    transcript(SID, [
      { type: 'permission-mode', permissionMode: 'bypassPermissions', cwd: CWD },
      { type: 'permission-mode', permissionMode: 'auto', cwd: CWD },
      { type: 'assistant', cwd: CWD, uuid: 'a1', message: { role: 'assistant', id: 'm1', model: 'claude-sonnet-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'hi' }] } },
    ]);
    const taken = await takeOverTerminal(deps(), { agentId: 'agent-1', terminalId: 'terminal-1' });
    expect(spawnArgs[0]).toEqual(expect.arrayContaining(['--permission-mode', 'auto']));
    // A resume restores only a live-set model, so the conversation's model is passed explicitly.
    expect(spawnArgs[0]).toEqual(expect.arrayContaining(['--model', 'claude-sonnet-5']));
    expect(manager.getSettings(taken.instanceId)).toMatchObject({ permissionMode: 'auto', model: 'claude-sonnet-5' });
  });

  it('spells bypass on the way back the way the coder does, and drops `default` and unknowns', () => {
    expect(claudeResumeCommand(SID, { permissionMode: 'bypassPermissions', effort: 'low' })).toBe(`claude --resume ${SID} --dangerously-skip-permissions --effort low`);
    expect(claudeResumeCommand(SID, { permissionMode: 'default', model: 'claude-sonnet-5' })).toBe(`claude --resume ${SID} --model claude-sonnet-5`);
    expect(claudeResumeCommand(SID, { permissionMode: 'made-up', model: 'x; rm -rf /', effort: 'huge' })).toBe(`claude --resume ${SID}`);
  });
});

// ---------------------------------------------------------------------------
// A confined terminal: the PTY is bwrap, the shell its descendant
// ---------------------------------------------------------------------------

describe('a confined terminal (bwrap → bwrap init → bash)', () => {
  beforeEach(() => {
    procs = [
      { pid: 100, ppid: 1, comm: 'bwrap', starttime: '10', argv: ['bwrap'] },
      { pid: 101, ppid: 100, comm: 'bwrap', starttime: '10', argv: ['bwrap'] },
      { pid: 102, ppid: 101, comm: 'bash', starttime: '11', argv: ['/bin/bash'] },
    ];
  });

  it('hands the chat back to a confined terminal sitting at its prompt — bwrap and the shell are not "busy"', async () => {
    const instanceId = manager.createSession('agent-1', { callSource: 'chat', cwd: CWD, sessionId: SID, terminalId: 'terminal-1' });
    const result = await releaseToTerminal(deps(), { agentId: 'agent-1', instanceId });
    expect(result.terminalId).toBe('terminal-1');
    expect(written).toEqual([{ terminalId: 'terminal-1', data: `claude --resume ${SID}\r` }]);
  });

  it('still refuses when the confined shell is running something', async () => {
    const instanceId = manager.createSession('agent-1', { callSource: 'chat', cwd: CWD, sessionId: SID, terminalId: 'terminal-1' });
    procs.push({ pid: 400, ppid: 102, comm: 'vim', starttime: '5', argv: ['vim'] });
    await expect(releaseToTerminal(deps(), { agentId: 'agent-1', instanceId })).rejects.toMatchObject({ code: 'TERMINAL_BUSY' });
    expect(written).toEqual([]);
  });

  it("takes a confined terminal's conversation into a chat in the same sandbox, read from that coder HOME", async () => {
    // The confined coder filed it in its coder HOME, under the sandbox's name for the directory.
    const coderHome = fs.mkdtempSync(path.join(os.tmpdir(), 'takeover-coder-home-'));
    const sandboxCwd = '/root/worktrees/ticket-x';
    const dir = path.join(coderHome, '.claude', 'projects', '-root-worktrees-ticket-x');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${SID}.jsonl`), JSON.stringify({ type: 'user', uuid: 'u1', sessionId: SID, cwd: sandboxCwd, message: { role: 'user', content: 'hi from the sandbox' } }) + '\n');
    const wrap = vi.fn((s: { command: string; args: string[]; cwd: string }) => ({ command: 'bwrap', args: ['--', s.command, ...s.args], cwd: s.cwd }));
    const confinement = { homeDir: coderHome, confinesAgent: true, scratchDir: coderHome, asSeen: () => sandboxCwd, wrap, adopt: <T,>(child: T) => child };
    terminals.set('terminal-1', { ...terminals.get('terminal-1')!, jobId: 'job-confined' });
    const asked: unknown[] = [];

    const result = await takeOverTerminal(
      { ...deps(), placementOf: (terminal) => { asked.push(terminal.jobId); return { confinement, env: {}, callSource: 'job' as const }; } },
      { agentId: 'agent-1', terminalId: 'terminal-1', claudeSessionId: SID },
    );

    // Decided by THE TERMINAL's job, not the channel's first.
    expect(asked).toEqual(['job-confined']);
    expect(result.resumed).toBe(true);
    expect(wrap).toHaveBeenCalledWith(expect.objectContaining({ command: 'claude', args: expect.arrayContaining(['--resume', SID]) }));
    expect(JSON.stringify(manager.getReplay(result.instanceId)?.events)).toContain('hi from the sandbox');
    fs.rmSync(coderHome, { recursive: true, force: true });
  });

  // The terminal's shell had the job's env, so its `claude` could run
  // `runhq ready-for-review`. The chat that continues the conversation is the
  // same job's coder: without the env, the CLI said "This terminal is not
  // linked to a RunHQ job" for the rest of the job.
  it("runs the chat with the env of the terminal's job — `runhq` keeps resolving the job", async () => {
    const spawnEnvs: NodeJS.ProcessEnv[] = [];
    manager = new ClaudeCodeSessionManager({
      spawnFn: (_bin, args, options) => { spawnArgs.push(args); spawnEnvs.push(options.env); return new SilentChild(); },
      defaultCwd: '/unused',
      followerFactory: () => Object.assign(new EventEmitter(), { start() {}, stop() {} }),
    });
    transcript(SID, [{ type: 'user', cwd: CWD, uuid: 'u1', message: { role: 'user', content: 'go' } }]);
    terminals.set('terminal-1', { ...terminals.get('terminal-1')!, jobId: 'job-7' });

    await takeOverTerminal(
      { ...deps(), placementOf: (terminal) => ({ confinement: null, env: { RUNHQ_JOB_ID: terminal.jobId!, RUNHQ_READY_TOKEN: 'tok' }, callSource: 'job' as const }) },
      { agentId: 'agent-1', terminalId: 'terminal-1', claudeSessionId: SID },
    );

    expect(spawnEnvs).toHaveLength(1);
    expect(spawnEnvs[0]).toMatchObject({ RUNHQ_JOB_ID: 'job-7', RUNHQ_READY_TOKEN: 'tok' });
  });

  it('refuses — and stops nothing — when the terminal’s coder may not have a chat', async () => {
    claudeRunning();
    await expect(
      takeOverTerminal({ ...deps(), placementOf: () => ({ unavailable: 'no sandbox' }) }, { agentId: 'agent-1', terminalId: 'terminal-1' }),
    ).rejects.toMatchObject({ code: 'CLAUDE_CHAT_UNAVAILABLE' });
    expect(killed).toEqual([]);
    expect(spawnArgs).toEqual([]);
  });
});
