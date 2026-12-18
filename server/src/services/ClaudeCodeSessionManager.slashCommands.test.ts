/**
 * The composer's `/` and `@` menus read the CLI through the session manager:
 * the command list from the `initialize` answer (replaced by
 * `commands_changed`, less the TUI-only names `system/init` gives), and `@`
 * paths from the `file_suggestions` control request. Shapes as claude 2.1.337
 * sends them.
 */
import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import { ClaudeCodeSessionManager, type ClaudeChild, type ClaudeStreamEvent } from './ClaudeCodeSessionManager.js';

class FakeChild extends EventEmitter implements ClaudeChild {
  pid = 4242;
  writes: string[] = [];
  stdoutEmitter = new EventEmitter();
  /** Answers each control request; the default is an empty success. */
  answer: (request: Record<string, unknown>) => Record<string, unknown> = () => ({});
  stdin = {
    write: (chunk: string) => {
      this.writes.push(chunk);
      const msg = JSON.parse(chunk) as { type: string; request_id?: string; request?: Record<string, unknown> };
      if (msg.type === 'control_request' && msg.request_id && msg.request) {
        const response = this.answer(msg.request);
        setTimeout(() => this.emitEvent({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } }), 0);
      }
      return true;
    },
  };
  get stdout() { return { on: (e: 'data', cb: (c: Buffer | string) => void) => this.stdoutEmitter.on(e, cb) }; }
  get stderr() { return { on: () => undefined }; }
  kill(): boolean { return true; }
  emitEvent(evt: object) { this.stdoutEmitter.emit('data', Buffer.from(JSON.stringify(evt) + '\n', 'utf8')); }
}

const COMMANDS = [
  { name: 'compact', description: 'Free up context by summarizing the conversation so far', argumentHint: '<optional custom summarization instructions>', builtin: true },
  { name: 'doctor', description: 'long', menuDescription: 'Health-check your setup', argumentHint: '', builtin: true },
  { name: 'codex-review', description: 'Run a review loop (project)', argumentHint: '', descriptionEnding: ' (project)' },
];

function makeManager(children: FakeChild[]) {
  const queue = [...children];
  const mgr = new ClaudeCodeSessionManager({
    spawnFn: vi.fn(() => queue.shift()! as ClaudeChild),
    defaultCwd: '/work',
  });
  const events: ClaudeStreamEvent[] = [];
  mgr.on('event', (_id: string, e: ClaudeStreamEvent) => events.push(e));
  return { mgr, events };
}

async function until(test: () => boolean, ms = 1000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!test()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('ClaudeCodeSessionManager — the composer menus', () => {
  it("lists the commands from the CLI's initialize answer, then drops the TUI-only ones once init names them", async () => {
    const child = new FakeChild();
    child.answer = (r) => (r.subtype === 'initialize' ? { commands: COMMANDS, models: [] } : {});
    const { mgr } = makeManager([child]);
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w' });
    await until(() => (mgr.slashCommands(id) ?? []).length > 0);
    expect(mgr.slashCommands(id)!.map((c) => c.name)).toEqual(['compact', 'doctor', 'codex-review']);
    expect(mgr.slashCommands(id)![2]).toMatchObject({ description: 'Run a review loop', source: 'project' });

    child.emitEvent({ type: 'system', subtype: 'init', session_id: mgr.getSession(id)!.claudeSessionId, slash_commands: ['compact', 'doctor', 'codex-review'], terminal_slash_commands: ['doctor'] });
    expect(mgr.slashCommands(id)!.map((c) => c.name)).toEqual(['compact', 'codex-review']);
  });

  it('knows the TUI-only names in a later conversation before its own first turn: they are the CLI\'s', async () => {
    const first = new FakeChild();
    const second = new FakeChild();
    for (const c of [first, second]) c.answer = (r) => (r.subtype === 'initialize' ? { commands: COMMANDS, models: [] } : {});
    const { mgr } = makeManager([first, second]);
    const a = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w' });
    first.emitEvent({ type: 'system', subtype: 'init', session_id: mgr.getSession(a)!.claudeSessionId, terminal_slash_commands: ['doctor'] });
    const b = mgr.createSession('agent-2', { callSource: 'chat', cwd: '/w2' });
    await until(() => (mgr.slashCommands(b) ?? []).length > 0);
    expect(mgr.slashCommands(b)!.map((c) => c.name)).not.toContain('doctor');
  });

  it('replaces the list when the CLI says it changed, without replaying the list to viewers', async () => {
    const child = new FakeChild();
    child.answer = (r) => (r.subtype === 'initialize' ? { commands: COMMANDS, models: [] } : {});
    const { mgr, events } = makeManager([child]);
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w' });
    await until(() => (mgr.slashCommands(id) ?? []).length > 0);
    child.emitEvent({ type: 'system', subtype: 'commands_changed', commands: [...COMMANDS, { name: 'deploy-docs', description: 'Found in docs/', argumentHint: '' }], uuid: 'u1', session_id: 's' });
    expect(mgr.slashCommands(id)!.map((c) => c.name)).toContain('deploy-docs');
    expect(events.some((e) => e.subtype === 'commands_changed')).toBe(false);
    expect(mgr.getReplay(id)!.events.some((e) => e.subtype === 'commands_changed')).toBe(false);
  });

  it("asks the CLI's file index for @ paths, and says nothing of an unknown session", async () => {
    const child = new FakeChild();
    const asked: unknown[] = [];
    child.answer = (r) => {
      if (r.subtype !== 'file_suggestions') return {};
      asked.push(r.query);
      return { suggestions: [{ path: 'client/src/hooks/' }, { path: 'client/src/hooks/usePromptHistory.ts' }], cwd: '/w' };
    };
    const { mgr } = makeManager([child]);
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w' });
    expect(await mgr.fileSuggestions(id, 'usePromptHist')).toEqual(['client/src/hooks/', 'client/src/hooks/usePromptHistory.ts']);
    expect(asked).toEqual(['usePromptHist']);
    expect(mgr.slashCommands('nope')).toBeUndefined();
    await expect(mgr.fileSuggestions('nope', 'x')).rejects.toThrow();
  });
});
