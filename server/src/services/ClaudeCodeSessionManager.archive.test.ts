import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeCodeSessionManager, type ClaudeChild, type ClaudeStreamEvent } from './ClaudeCodeSessionManager.js';

/** A `claude` that streams what it is told to and takes no input. */
class FakeChild extends EventEmitter implements ClaudeChild {
  pid = 4242;
  stdoutEmitter = new EventEmitter();
  stdin = { write: () => true };
  get stdout() {
    return { on: (e: 'data', cb: (c: Buffer | string) => void) => this.stdoutEmitter.on(e, cb) };
  }
  get stderr() {
    return { on: () => undefined };
  }
  kill(): boolean {
    return true;
  }
  emitEvent(evt: object) {
    this.stdoutEmitter.emit('data', Buffer.from(JSON.stringify(evt) + '\n', 'utf8'));
  }
}

const SESSION = '11111111-2222-4333-8444-000000000001';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * `turns` exchanges as the CLI both streams and files them: the same message,
 * under the same uuid, on stdout and in the transcript.
 */
function exchanges(turns: number): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (let t = 0; t < turns; t++) {
    const id = (n: number) => `00000000-0000-4000-8000-${(t * 10 + n).toString(16).padStart(12, '0')}`;
    out.push({ type: 'user', uuid: id(0), isReplay: true, message: { role: 'user', content: `prompt ${t}` } });
    out.push({ type: 'assistant', uuid: id(1), message: { id: `m${t}`, role: 'assistant', content: [{ type: 'text', text: `reply ${t} ${'x'.repeat(1500)}` }] } });
  }
  return out;
}

function setup(opts: { locate: boolean }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-archive-'));
  dirs.push(dir);
  const file = path.join(dir, `${SESSION}.jsonl`);
  const child = new FakeChild();
  const mgr = new ClaudeCodeSessionManager({
    spawnFn: () => child,
    defaultCwd: '/work',
    // Holds a handful of messages: a long run trims its oldest.
    maxEventLogBytes: 12_000,
    newSessionId: () => SESSION,
    transcripts: opts.locate ? { locate: (id) => (id === SESSION ? file : null) } : undefined,
  });
  const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/work' });
  return { mgr, id, child, file };
}

/** The ring as a reader holding all of it sees it: its conversation events. */
function held(mgr: ClaudeCodeSessionManager, id: string): ClaudeStreamEvent[] {
  return mgr.getReplay(id)!.events.filter((e) => e.type === 'user' || e.type === 'assistant');
}

describe('ClaudeCodeSessionManager.getArchive', () => {
  it('reads what the ring trimmed from the transcript, back to the start, before the oldest message it holds', () => {
    const { mgr, id, child, file } = setup({ locate: true });
    const all = exchanges(20);
    for (const record of all) child.emitEvent(record);
    fs.writeFileSync(file, all.map((r) => JSON.stringify({ ...r, sessionId: SESSION })).join('\n') + '\n');

    const ring = held(mgr, id);
    expect(ring.length).toBeLessThan(all.length);
    expect(mgr.getReplay(id)!.events[0].type).toBe('runhq:trimmed');

    const pages: ClaudeStreamEvent[][] = [];
    let read = mgr.getArchive(id, { anchor: ring[0].uuid as string }, 4_000);
    while (read?.kind === 'page') {
      pages.unshift(read.page.events);
      if (read.page.earlier === null) break;
      read = mgr.getArchive(id, { before: read.page.earlier }, 4_000);
    }
    expect(read?.kind).toBe('page');
    const uuids = [...pages.flat(), ...ring].map((e) => e.uuid);
    expect(uuids).toEqual(all.map((r) => r.uuid));
  });

  /**
   * Subagents' turns as the CLI streams them: uuids of their own and the
   * Agent call they belong to — filed in each subagent's transcript, never
   * in the conversation's (verified on 2.1.312).
   */
  function subagentTurns(count: number): Array<Record<string, unknown>> {
    return Array.from({ length: count }, (_, n) => ({
      type: 'assistant',
      uuid: `00000000-0000-4000-9000-${n.toString(16).padStart(12, '0')}`,
      parent_tool_use_id: 'toolu_agent',
      message: { id: `s${n}`, role: 'assistant', content: [{ type: 'text', text: `sub ${n} ${'y'.repeat(1500)}` }] },
    }));
  }

  it("anchored on the main thread's oldest held message, reads back past the subagents' turns that open the ring", () => {
    const { mgr, id, child, file } = setup({ locate: true });
    const main = exchanges(20);
    main.slice(0, 38).forEach((r) => child.emitEvent(r));
    subagentTurns(6).forEach((r) => child.emitEvent(r));
    main.slice(38).forEach((r) => child.emitEvent(r));
    fs.writeFileSync(file, main.map((r) => JSON.stringify({ ...r, sessionId: SESSION })).join('\n') + '\n');

    const ring = held(mgr, id);
    expect(ring[0].parent_tool_use_id).toBe('toolu_agent');
    // The ring's oldest message is a subagent's: the transcript does not hold it.
    expect(mgr.getArchive(id, { anchor: ring[0].uuid as string }, 4_000)).toEqual({ kind: 'unavailable' });

    const oldestMain = ring.find((e) => !e.parent_tool_use_id)!;
    const read = mgr.getArchive(id, { anchor: oldestMain.uuid as string }, 1_000_000);
    expect(read?.kind).toBe('page');
    if (read?.kind !== 'page') return;
    expect(read.page.earlier).toBeNull();
    expect([...read.page.events, ...ring.filter((e) => !e.parent_tool_use_id)].map((e) => e.uuid)).toEqual(main.map((r) => r.uuid));
  });

  it("names on its trim marker the last main-thread message the ring dropped, and reads through it when it holds none", () => {
    const { mgr, id, child, file } = setup({ locate: true });
    const main = exchanges(6);
    main.forEach((r) => child.emitEvent(r));
    // Enough subagent work to push every main-thread message out of the ring,
    // over several trims.
    subagentTurns(30).forEach((r) => child.emitEvent(r));
    fs.writeFileSync(file, main.map((r) => JSON.stringify({ ...r, sessionId: SESSION })).join('\n') + '\n');

    const replay = mgr.getReplay(id)!.events;
    expect(held(mgr, id).every((e) => e.parent_tool_use_id === 'toolu_agent')).toBe(true);
    expect(replay[0]).toEqual({ type: 'runhq:trimmed', filedThrough: main[main.length - 1].uuid });

    const read = mgr.getArchive(id, { through: replay[0].filedThrough as string }, 1_000_000);
    expect(read?.kind).toBe('page');
    if (read?.kind !== 'page') return;
    expect(read.page.events.map((e) => e.uuid)).toEqual(main.map((r) => r.uuid));
  });

  it('has nothing to read without a transcript, or for an anchor the transcript does not hold', () => {
    const bare = setup({ locate: false });
    bare.child.emitEvent(exchanges(1)[0]);
    expect(bare.mgr.getArchive(bare.id, { anchor: exchanges(1)[0].uuid as string }, 4_000)).toEqual({ kind: 'unavailable' });

    // Located, but not written yet.
    const unwritten = setup({ locate: true });
    expect(unwritten.mgr.getArchive(unwritten.id, { anchor: exchanges(1)[0].uuid as string }, 4_000)).toEqual({ kind: 'unavailable' });

    const { mgr, id, file } = setup({ locate: true });
    fs.writeFileSync(file, JSON.stringify(exchanges(1)[0]) + '\n');
    expect(mgr.getArchive(id, { anchor: '00000000-0000-4000-8000-ffffffffffff' }, 4_000)).toEqual({ kind: 'unavailable' });
    expect(mgr.getArchive('claude-nope', { before: 0 }, 4_000)).toBeUndefined();
  });
});
