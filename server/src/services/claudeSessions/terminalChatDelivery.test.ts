import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ClaudeCodeSessionManager, type ClaudeChild } from '../ClaudeCodeSessionManager.js';
import { ClaudeSessionCatalog } from './ClaudeSessionCatalog.js';
import { projectSlug, transcriptPath } from './transcriptPaths.js';
import type { ProcInfo, ProcSnapshot } from '../procTree.js';
import type { TakeoverTerminal } from './terminalTakeover.js';
import { PASTE_END, PASTE_START } from '../../workflow/executors/liveCoderDelivery.js';
import {
  interruptTerminalConversation,
  planTerminalDelivery,
  sendToTerminalConversation,
  TerminalDeliveryError,
  type TerminalDeliveryDeps,
} from './terminalChatDelivery.js';

/**
 * Typing into a conversation a terminal owns.
 *
 * The assertions are about what reaches the PTY and what is NOT done to it:
 * a message goes in as a bracketed paste plus Enter (which the CLI queues when
 * it is mid-turn — verified live on 2.1.267), and no signal is ever sent to a
 * coder that is working. The one case that moves a process is a terminal with
 * no coder left in it, where there is nothing to stop.
 */

const SID = '0e000016-0000-4000-8000-000000000000';
const OTHER_SID = 'bbbbbbbb-1111-2222-3333-444444444444';
const CWD = '/app/data/home/worktrees/ticket-x';

class SilentChild extends EventEmitter implements ClaudeChild {
  pid = 1;
  stdin = { write: (data: string) => { stdinWrites.push(data); return true; } };
  stdout = { on: () => undefined };
  stderr = { on: () => undefined };
  kill() {
    setTimeout(() => this.emit('exit', 0), 1);
    return true;
  }
}

let home: string;
let manager: ClaudeCodeSessionManager;
let procs: ProcInfo[];
let killed: Array<{ pid: number; signal: string }>;
let alive: Set<string>;
let written: Array<{ terminalId: string; data: string }>;
let stdinWrites: string[];
let terminals: Map<string, TakeoverTerminal>;
let announced: Array<{ kind: 'created' | 'closed'; id: string }>;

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

function deps(): TerminalDeliveryDeps {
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
      alive.delete(`${pid}`);
      procs = procs.filter((p) => p.pid !== pid);
    },
    isAlive: (pid) => alive.has(`${pid}`),
    sleep: () => Promise.resolve(),
    termGraceMs: 50,
    announce: {
      instanceCreated: (_agentId, instance) => announced.push({ kind: 'created', id: instance.instanceId }),
      instanceClosed: (_agentId, instanceId) => announced.push({ kind: 'closed', id: instanceId }),
    },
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

/** A mirror of the conversation, bound to the terminal — what the chat opens on. */
function mirror(sessionId = SID): string {
  return manager.createMirror('agent-1', {
    cwd: CWD,
    claudeSessionId: sessionId,
    terminalId: 'terminal-1',
    transcriptFile: transcriptPath(CWD, sessionId, home),
    seedEvents: [],
    seedTrimmed: false,
    inFlight: false,
    seedOffset: 0,
  });
}

function claudeRunning(sessionId = SID, status = 'idle'): void {
  procs.push({ pid: 300, ppid: 100, comm: 'claude', starttime: '77', argv: ['claude', '--name', 'task:x'] });
  alive.add('300');
  registry(300, { sessionId, cwd: CWD, procStart: '77', name: 'task:x', status });
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-delivery-'));
  stdinWrites = [];
  manager = new ClaudeCodeSessionManager({
    spawnFn: () => new SilentChild(),
    defaultCwd: '/unused',
    followerFactory: () => Object.assign(new EventEmitter(), { start() {}, stop() {} }),
  });
  procs = [{ pid: 100, ppid: 1, comm: 'bash', starttime: '10', argv: ['/bin/bash'] }];
  killed = [];
  alive = new Set();
  written = [];
  announced = [];
  terminals = new Map([
    ['terminal-1', { id: 'terminal-1', agentId: 'agent-1', cwd: CWD, ptyPid: 100, claudeHomeDir: home }],
  ]);
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe('planTerminalDelivery', () => {
  it('types into the coder that is on this conversation', () => {
    expect(planTerminalDelivery({ running: { claudeSessionId: SID }, unidentifiedClaude: false, conversation: SID })).toEqual({ action: 'inject' });
  });
  it('takes the conversation over when nothing holds it in the terminal', () => {
    expect(planTerminalDelivery({ running: null, unidentifiedClaude: false, conversation: SID })).toEqual({ action: 'adopt' });
  });
  it('refuses rather than type into a conversation that is not the one on screen', () => {
    expect(planTerminalDelivery({ running: { claudeSessionId: OTHER_SID }, unidentifiedClaude: false, conversation: SID }).action).toBe('blocked');
    expect(planTerminalDelivery({ running: null, unidentifiedClaude: true, conversation: SID }).action).toBe('blocked');
  });
});

describe('sendToTerminalConversation', () => {
  it('types the message into the running coder — bracketed paste, then Enter — and stops nothing', async () => {
    claudeRunning();
    const instanceId = mirror();

    const result = await sendToTerminalConversation(deps(), { agentId: 'agent-1', instanceId, content: 'what did you mean?' });

    expect(result).toEqual({ delivered: 'terminal' });
    expect(written).toEqual([
      { terminalId: 'terminal-1', data: `${PASTE_START}what did you mean?${PASTE_END}` },
      { terminalId: 'terminal-1', data: '\r' },
    ]);
    // The whole point of typing rather than taking over.
    expect(killed).toEqual([]);
    expect(manager.getSession(instanceId)?.kind).toBe('mirror');
  });

  it('types into a coder that is mid-turn just the same — the CLI queues it', async () => {
    claudeRunning(SID, 'working');
    const instanceId = mirror();

    await sendToTerminalConversation(deps(), { agentId: 'agent-1', instanceId, content: 'stop after this one' });

    expect(written.map((w) => w.data)).toContain('\r');
    expect(killed).toEqual([]);
  });

  it('flattens the composer blocks it can type, and refuses the ones it cannot', async () => {
    claudeRunning();
    const instanceId = mirror();

    await sendToTerminalConversation(deps(), {
      agentId: 'agent-1',
      instanceId,
      content: [{ type: 'text', text: 'look at this' }],
    });
    expect(written[0].data).toBe(`${PASTE_START}look at this${PASTE_END}`);

    // A picture cannot be typed into a PTY; the chat sends images by path
    // there, so this is unreachable from our own composer — and a silent drop
    // would be worse than saying so.
    await expect(
      sendToTerminalConversation(deps(), {
        agentId: 'agent-1',
        instanceId,
        content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'x' } }],
      }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' });
  });

  it('takes the conversation into the chat when the terminal no longer holds it, and sends there', async () => {
    transcript(SID, [
      { type: 'user', cwd: CWD, uuid: 'u1', message: { role: 'user', content: 'fix the bug' } },
      { type: 'assistant', cwd: CWD, uuid: 'a1', message: { role: 'assistant', id: 'm1', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } },
    ]);
    const instanceId = mirror();

    const result = await sendToTerminalConversation(deps(), { agentId: 'agent-1', instanceId, content: 'one more thing' });

    expect(result).toMatchObject({ delivered: 'chat' });
    const adopted = (result as { instanceId: string }).instanceId;
    expect(manager.getSession(adopted)?.kind).toBe('process');
    // Nothing was stopped: there was nothing running to stop.
    expect(killed).toEqual([]);
    // The message went to the process that now owns the conversation.
    expect(stdinWrites.join('')).toContain('one more thing');
    // The mirror is superseded, and every device is told — not just the sender.
    expect(manager.getSession(instanceId)).toBeUndefined();
    expect(announced).toEqual([{ kind: 'closed', id: instanceId }, { kind: 'created', id: adopted }]);
  });

  it("adopts a CONFINED terminal's conversation into a process in that terminal's sandbox — never a bare one", async () => {
    // The chat send on a mirror of an untrusted job's terminal: what adopts
    // the conversation must run where that terminal's coder ran.
    const wrap = vi.fn((spawn: { command: string; args: string[]; cwd: string }) => ({ command: 'bwrap', args: ['--', spawn.command, ...spawn.args], cwd: spawn.cwd }));
    const coderHome = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-coder-home-'));
    const confinement = { homeDir: coderHome, confinesAgent: true, scratchDir: coderHome, asSeen: (cwd: string) => cwd, wrap, adopt: <T,>(child: T) => child };
    terminals.set('terminal-1', { ...terminals.get('terminal-1')!, jobId: 'job-untrusted' });
    const instanceId = mirror();

    const result = await sendToTerminalConversation(
      { ...deps(), placementOf: (terminal) => (terminal.jobId === 'job-untrusted' ? { confinement, env: {}, callSource: 'job' as const } : { confinement: null, env: {}, callSource: 'chat' as const }) },
      { agentId: 'agent-1', instanceId, content: 'one more thing' },
    );

    expect(result).toMatchObject({ delivered: 'chat' });
    expect(wrap).toHaveBeenCalledWith(expect.objectContaining({ command: 'claude' }));
    fs.rmSync(coderHome, { recursive: true, force: true });
  });

  it('refuses to type into a terminal that has moved on to another conversation', async () => {
    const instanceId = mirror();
    claudeRunning(OTHER_SID);

    await expect(
      sendToTerminalConversation(deps(), { agentId: 'agent-1', instanceId, content: 'hello?' }),
    ).rejects.toBeInstanceOf(TerminalDeliveryError);
    expect(written).toEqual([]);
    expect(killed).toEqual([]);
  });

  it('will not deliver into a session that is not a mirror of somebody else, or another agent’s', async () => {
    const instanceId = mirror();
    await expect(
      sendToTerminalConversation(deps(), { agentId: 'someone-else', instanceId, content: 'hi' }),
    ).rejects.toMatchObject({ code: 'NOT_A_MIRROR' });
  });
});

describe('interruptTerminalConversation', () => {
  it('sends ESC to the running coder — the turn stops, the conversation lives', () => {
    claudeRunning(SID, 'working');
    const instanceId = mirror();

    expect(interruptTerminalConversation(deps(), { agentId: 'agent-1', instanceId })).toBe(true);
    expect(written).toEqual([{ terminalId: 'terminal-1', data: '\x1b' }]);
    expect(killed).toEqual([]);
  });

  it('does nothing when there is no coder in that terminal to stop', () => {
    const instanceId = mirror();
    expect(interruptTerminalConversation(deps(), { agentId: 'agent-1', instanceId })).toBe(false);
    expect(written).toEqual([]);
  });
});
