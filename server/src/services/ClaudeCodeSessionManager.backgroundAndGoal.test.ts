/**
 * Background tasks' output and stop (`get_task_output`, `stop_task`), and a
 * running `/goal` followed in the transcript — the shapes claude 2.1.337 uses,
 * driven through the manager with a fake process and a real transcript file.
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ClaudeCodeSessionManager, type ClaudeChild, type ClaudeStreamEvent } from './ClaudeCodeSessionManager.js';

class FakeChild extends EventEmitter implements ClaudeChild {
  pid = 4242;
  writes: string[] = [];
  stdoutEmitter = new EventEmitter();
  /** Answers to control requests, in order: a payload, or an error string. */
  answers: Array<(request: Record<string, unknown>) => Record<string, unknown> | string> = [];
  stdin = {
    write: (chunk: string) => {
      this.writes.push(chunk);
      const msg = JSON.parse(chunk) as { type: string; request_id?: string; request?: Record<string, unknown> };
      if (msg.type === 'control_request' && msg.request && msg.request.subtype !== 'initialize' && msg.request.subtype !== 'get_settings') {
        const answer = this.answers.shift();
        if (answer) {
          const out = answer(msg.request);
          queueMicrotask(() => this.emitEvent(typeof out === 'string'
            ? { type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: out } }
            : { type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: out } }));
        }
      }
      return true;
    },
  };
  get stdout() { return { on: (e: 'data', cb: (c: Buffer | string) => void) => this.stdoutEmitter.on(e, cb) }; }
  get stderr() { return { on: () => undefined }; }
  kill(): boolean { return true; }
  emitEvent(evt: object) { this.stdoutEmitter.emit('data', Buffer.from(JSON.stringify(evt) + '\n', 'utf8')); }
}

const SID = '11111111-2222-3333-4444-000000000001';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeManager(transcript: string | null = null) {
  const child = new FakeChild();
  const mgr = new ClaudeCodeSessionManager({
    spawnFn: vi.fn(() => child as ClaudeChild),
    defaultCwd: '/work',
    newSessionId: () => SID,
    controlTimeoutMs: 2000,
    transcripts: { locate: () => transcript },
  } as ConstructorParameters<typeof ClaudeCodeSessionManager>[0]);
  const events: ClaudeStreamEvent[] = [];
  mgr.on('event', (_id: string, e: ClaudeStreamEvent) => events.push(e));
  return { mgr, child, events };
}

describe('ClaudeCodeSessionManager — background task output and stop', () => {
  it('reads a task’s output tail with get_task_output', async () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });
    child.answers.push((request) => {
      expect(request).toEqual({ subtype: 'get_task_output', task_id: 'b7x' });
      return { output: '\u001b[32mline 1\u001b[0m ok\n', total_bytes: 9000, truncated: true };
    });
    await expect(mgr.taskOutput(id, 'b7x')).resolves.toEqual({ output: '\u001b[32mline 1\u001b[0m ok\n', totalBytes: 9000, truncated: true });
  });

  it('passes on the CLI’s refusal', async () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });
    child.answers.push(() => 'not a shell or Monitor task');
    await expect(mgr.taskOutput(id, 'agent-1')).rejects.toThrow(/not a shell or Monitor task/);
  });

  it('stops a task with stop_task', async () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });
    child.answers.push((request) => {
      expect(request).toEqual({ subtype: 'stop_task', task_id: 'b7x' });
      return {};
    });
    await expect(mgr.stopTask(id, 'b7x')).resolves.toBeUndefined();
  });
});

describe('ClaudeCodeSessionManager — following a /goal', () => {
  function transcriptFile(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-'));
    dirs.push(dir);
    const file = path.join(dir, `${SID}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ type: 'user', message: { role: 'user', content: 'earlier' } }) + '\n');
    return file;
  }
  const status = (attachment: object, at = '2026-12-07T13:27:05.000Z') =>
    JSON.stringify({ type: 'attachment', timestamp: at, attachment: { type: 'goal_status', ...attachment } }) + '\n';
  const goalOutput = (text: string, args: string) => ({
    type: 'assistant',
    local_command_run: { command: 'goal', args },
    message: { id: `m-${args}`, model: '<synthetic>', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] },
  });
  const goalEvents = (events: ClaudeStreamEvent[]) => events.filter((e) => e.type === 'runhq:goal_status').map((e) => e.goal);

  it('forwards the goal’s records once the CLI says a goal was set, and stops at the end', async () => {
    const file = transcriptFile();
    const { mgr, child, events } = makeManager(file);
    mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });
    // The CLI files the set, then prints it.
    fs.appendFileSync(file, status({ met: false, sentinel: true, condition: 'tests pass' }));
    child.emitEvent(goalOutput('Goal set: tests pass', 'tests pass'));
    await vi.waitFor(() => expect(goalEvents(events)).toHaveLength(1));
    // Checked inside the same turn — nothing on stdout says so.
    fs.appendFileSync(file, JSON.stringify({ type: 'api-request-blob', blob: 'x'.repeat(5000) }) + '\n');
    fs.appendFileSync(file, status({ met: false, condition: 'tests pass', reason: '2 failing' }));
    fs.appendFileSync(file, status({ met: true, condition: 'tests pass', reason: 'all green', iterations: 1 }));
    await vi.waitFor(() => expect(goalEvents(events)).toHaveLength(3), { timeout: 4000 });
    expect(goalEvents(events)).toEqual([
      { met: false, sentinel: true, condition: 'tests pass' },
      { met: false, condition: 'tests pass', reason: '2 failing' },
      { met: true, condition: 'tests pass', reason: 'all green', iterations: 1 },
    ]);
    // Met: the tail is closed, so a later record (no /goal printed) is not read.
    fs.appendFileSync(file, status({ met: false, sentinel: true, condition: 'other' }));
    await new Promise((r) => setTimeout(r, 1800));
    expect(goalEvents(events)).toHaveLength(3);
  });

  it('follows at once when the history it resumed left a goal running', async () => {
    const file = transcriptFile();
    const { mgr, events } = makeManager(file);
    mgr.createSession('agent-1', {
      callSource: 'chat',
      cwd: '/proj',
      resumeSessionId: SID,
      seedEvents: [{ type: 'runhq:goal_status', goal: { met: false, sentinel: true, condition: 'ship it' }, at: 1 }],
    } as Parameters<ClaudeCodeSessionManager['createSession']>[1]);
    fs.appendFileSync(file, status({ met: false, condition: 'ship it', reason: 'not yet' }));
    await vi.waitFor(() => expect(goalEvents(events).slice(1)).toEqual([{ met: false, condition: 'ship it', reason: 'not yet' }]), { timeout: 4000 });
  });
});
