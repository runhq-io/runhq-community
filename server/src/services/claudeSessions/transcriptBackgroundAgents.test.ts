/**
 * openBackgroundAgents() against transcript files laid out the way the CLI
 * writes them. The record shapes are copied from the transcript of
 * job_ExampleJob000022's round 2 (claude 2.1.287), trimmed to the fields read.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openBackgroundAgents, terminalClaudeOpenAgents } from './transcriptBackgroundAgents.js';
import { transcriptPath } from './transcriptPaths.js';

const T0 = Date.parse('2026-10-01T23:30:00.000Z');
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();

/** The Agent tool's result for a background launch. */
const launch = (agentId: string, minutes: number) => ({
  type: 'user',
  timestamp: at(minutes),
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${agentId}`, content: [{ type: 'text', text: `Async agent launched successfully.\nagentId: ${agentId}` }] }] },
  toolUseResult: { isAsync: true, status: 'async_launched', agentId, description: 'work' },
});

/** The notification the CLI injects when that agent stops. */
const notification = (agentId: string, minutes: number, status = 'completed') => ({
  type: 'user',
  timestamp: at(minutes),
  message: { role: 'user', content: `<task-notification>\n<task-id>${agentId}</task-id>\n<tool-use-id>toolu_${agentId}</tool-use-id>\n<status>${status}</status>\n<summary>Agent "work" finished</summary>\n</task-notification>` },
});

const assistant = (minutes: number, text = 'ok') => ({
  type: 'assistant',
  timestamp: at(minutes),
  message: { role: 'assistant', content: [{ type: 'text', text }] },
});

let dir: string;
let file: string;
const write = (records: unknown[], trailing = '\n') => fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + trailing);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-agents-'));
  file = path.join(dir, 'session.jsonl');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('openBackgroundAgents', () => {
  it('the reported window: two agents launched, the coder idle, neither finished yet', () => {
    write([assistant(0), launch('a0000000000000001', 3), launch('a0000000000000002', 4), assistant(4.5, 'Both halves are running.')]);

    expect(openBackgroundAgents(file, T0).sort()).toEqual(['a0000000000000001', 'a0000000000000002']);
  });

  it('an agent stops counting at its notification, whatever its status', () => {
    write([launch('a1', 3), launch('a2', 4), launch('a3', 5), notification('a1', 14), notification('a3', 15, 'killed')]);

    expect(openBackgroundAgents(file, T0)).toEqual(['a2']);
  });

  it('a notification delivered as text blocks counts too', () => {
    const blocks = { ...notification('a1', 14), message: { role: 'user', content: [{ type: 'text', text: notification('a1', 14).message.content }] } };
    write([launch('a1', 3), blocks]);

    expect(openBackgroundAgents(file, T0)).toEqual([]);
  });

  // An agent that finishes while the coder is mid-turn is queued, not
  // delivered as a message: the record is a queue-operation and then an
  // attachment. Seen on job_ExampleJob000022's own transcript.
  it('a notification queued while the coder was mid-turn counts (queue-operation enqueue)', () => {
    write([launch('a1', 3), { type: 'queue-operation', operation: 'enqueue', timestamp: at(14), content: notification('a1', 14).message.content }]);

    expect(openBackgroundAgents(file, T0)).toEqual([]);
  });

  it('a notification delivered as a queued_command attachment counts', () => {
    write([launch('a1', 3), { type: 'attachment', timestamp: at(14), attachment: { type: 'queued_command', prompt: notification('a1', 14).message.content } }]);

    expect(openBackgroundAgents(file, T0)).toEqual([]);
  });

  it('a record that only MENTIONS a notification does not end the agent', () => {
    const text = notification('a1', 14).message.content;
    write([
      launch('a1', 3),
      { type: 'assistant', timestamp: at(5), message: { role: 'assistant', content: [{ type: 'text', text: `Waiting for ${text}` }] } },
      { type: 'attachment', timestamp: at(6), attachment: { type: 'prompt_snapshot', prompt: text } },
      { type: 'user', timestamp: at(7), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_r', content: [{ type: 'text', text }] }] } },
    ]);

    expect(openBackgroundAgents(file, T0)).toEqual(['a1']);
  });

  it('ignores agents launched before this process started (they died with the old one)', () => {
    write([launch('old', -60), assistant(-59), launch('new', 3)]);

    expect(openBackgroundAgents(file, T0)).toEqual(['new']);
  });

  it('a backgrounded shell command is not an agent', () => {
    const bash = {
      type: 'user',
      timestamp: at(3),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_b', content: 'Command running in background with ID: b1' }] },
      toolUseResult: { backgroundTaskId: 'b1', stdout: '', stderr: '' },
    };
    write([bash]);

    expect(openBackgroundAgents(file, T0)).toEqual([]);
  });

  it('reads backwards across chunk boundaries without losing or splitting a record', () => {
    // Far more than one 256 KB step of records after the launch, each long
    // enough that boundaries land mid-line.
    const filler = Array.from({ length: 2_000 }, (_, i) => assistant(5 + i / 1000, 'x'.repeat(300 + (i % 37))));
    write([assistant(-1), launch('early', 1), ...filler, launch('late', 8)]);

    expect(openBackgroundAgents(file, T0).sort()).toEqual(['early', 'late']);
  });

  it('tolerates a record still being written at the end of the file', () => {
    write([launch('a1', 3)], '\n{"type":"user","timestamp":"2026-10-01T23:45');

    expect(openBackgroundAgents(file, T0)).toEqual(['a1']);
  });

  it('a missing transcript says nothing', () => {
    expect(openBackgroundAgents(path.join(dir, 'missing.jsonl'), T0)).toEqual([]);
  });
});

/**
 * The terminal's `claude`, wired through the CLI's registry the way the
 * mid-turn guard asks: the registry record names when THIS process started,
 * and only a record matching the live process (pid + /proc start) is believed.
 */
describe('terminalClaudeOpenAgents', () => {
  const SID = '0e0000ff-0000-5000-8000-000000000000';
  const CWD = '/app/data/home/worktrees/ticket-e0000007';
  const claude = { pid: 4541, procStart: '9060879', claudeSessionId: SID, cwd: CWD };
  let home: string;

  const registry = (record: Record<string, unknown>) => {
    fs.mkdirSync(path.join(home, '.claude', 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'sessions', '4541.json'), JSON.stringify({ pid: 4541, sessionId: SID, cwd: CWD, status: 'idle', ...record }));
  };
  const transcript = (records: unknown[]) => {
    const file = transcriptPath(CWD, SID, home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  };

  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-agents-home-')); });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it('reads the agents this process launched from its transcript', () => {
    registry({ procStart: '9060879', startedAt: T0 });
    transcript([launch('old', -10), launch('a1', 3)]);

    expect(terminalClaudeOpenAgents(claude, home)).toEqual(['a1']);
  });

  it('believes no registry record written by a different process on a recycled pid', () => {
    registry({ procStart: '1234', startedAt: T0 });
    transcript([launch('a1', 3)]);

    expect(terminalClaudeOpenAgents(claude, home)).toEqual([]);
  });

  it('says nothing without a process start to bound the read (an older CLI, no record)', () => {
    transcript([launch('a1', 3)]);
    expect(terminalClaudeOpenAgents(claude, home)).toEqual([]);

    registry({ procStart: '9060879' });
    expect(terminalClaudeOpenAgents(claude, home)).toEqual([]);
  });

  it('says nothing when the process cwd is unknown', () => {
    registry({ procStart: '9060879', startedAt: T0 });
    transcript([launch('a1', 3)]);

    expect(terminalClaudeOpenAgents({ ...claude, cwd: null }, home)).toEqual([]);
  });
});
