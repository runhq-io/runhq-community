import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import { ClaudeCodeSessionManager, type ClaudeChild, type ClaudeStreamEvent } from './ClaudeCodeSessionManager.js';

class FakeChild extends EventEmitter implements ClaudeChild {
  pid = 4242;
  stdoutEmitter = new EventEmitter();
  stderrEmitter = new EventEmitter();
  stdin = { write: () => true };
  get stdout() {
    return { on: (e: 'data', cb: (c: Buffer | string) => void) => this.stdoutEmitter.on(e, cb) };
  }
  get stderr() {
    return { on: (e: 'data', cb: (c: Buffer | string) => void) => this.stderrEmitter.on(e, cb) };
  }
  kill(): boolean {
    return true;
  }
  emitEvent(evt: object) {
    this.stdoutEmitter.emit('data', Buffer.from(JSON.stringify(evt) + '\n', 'utf8'));
  }
}

function makeManager(opts: { maxEventLogBytes?: number } = {}) {
  const child = new FakeChild();
  const mgr = new ClaudeCodeSessionManager({
    spawnFn: vi.fn(() => child as ClaudeChild),
    defaultCwd: '/work',
    maxEventLogBytes: opts.maxEventLogBytes,
    newSessionId: () => '11111111-2222-3333-4444-000000000000',
    newMessageId: () => 'msg-0',
  });
  const live: ClaudeStreamEvent[] = [];
  mgr.on('event', (_id, e) => live.push(e));
  const id = mgr.createSession('agent-1', { callSource: 'chat' });
  return { mgr, child, id, live };
}

/** Stream events only — the manager also files synthetic `runhq:*` lifecycle events. */
function replayed(mgr: ClaudeCodeSessionManager, id: string): string[] {
  return mgr
    .getReplay(id)!
    .events.filter((e) => !e.type.startsWith('runhq:'))
    .map((e) => (e.type === 'system' ? `system:${e.subtype}` : e.type));
}

// Verbatim shapes from claude 2.1.268 with --include-partial-messages: one
// streamed reply is a message_start, a content_block_start, N deltas (text,
// thinking, tool input JSON, signature), a thinking_tokens counter per
// thinking delta, then the whole message as an `assistant` event.
const partials = (text: string): object[] => [
  { type: 'stream_event', event: { type: 'message_start', message: { id: 'm1', role: 'assistant', content: [] } } },
  { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } },
  { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } } },
  { type: 'system', subtype: 'thinking_tokens', estimated_tokens: 50, estimated_tokens_delta: 50 },
  { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } } },
  { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
  { type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } },
  ...[...text].map((ch) => ({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: ch } } })),
  { type: 'stream_event', event: { type: 'content_block_stop', index: 1 } },
  { type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9 } } },
  { type: 'stream_event', event: { type: 'message_stop' } },
];
const assistant = (text: string): object => ({
  type: 'assistant',
  message: { id: 'm1', role: 'assistant', model: 'claude-opus-5', stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: 'hmm', signature: 'sig' }, { type: 'text', text }] },
});

describe('ClaudeCodeSessionManager replay bounds', () => {
  it("drops the CLI's raw tool_use_result sidecar — the message already carries the result, bounded", () => {
    const { mgr, child, id, live } = makeManager();
    // Verbatim shape from claude 2.1.268: a screenshot tool's result, with the
    // picture both in the message (which the image bound elides) and again,
    // whole, beside it.
    const png = 'iVBORw0KGgo' + 'A'.repeat(200_000);
    child.emitEvent({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }] }] },
      uuid: 'u1',
      tool_use_result: { type: 'image', file: { base64: png, type: 'image/png' } },
    });
    const replay = mgr.getReplay(id)!.events.find((e) => e.type === 'user')!;
    expect(replay).not.toHaveProperty('tool_use_result');
    expect(JSON.stringify(replay).length).toBeLessThan(1_000);
    expect(live.find((e) => e.type === 'user')).not.toHaveProperty('tool_use_result');
    // The result itself still pairs with its call.
    expect((replay.message as { content: { tool_use_id: string }[] }).content[0].tool_use_id).toBe('toolu_1');
  });
});

describe('ClaudeCodeSessionManager replay compaction', () => {
  it('replays the partial stream while the message is still being streamed', () => {
    const { mgr, child, id } = makeManager();
    child.emitEvent({ type: 'system', subtype: 'init', session_id: 'cs-1', model: 'opus' });
    for (const e of partials('hi')) child.emitEvent(e);
    // A viewer connecting mid-reply must see the text so far — the deltas are
    // the only account of it until the message lands.
    expect(replayed(mgr, id)).toEqual(['system:init', ...partials('hi').map((e) => ((e as { type: string }).type === 'system' ? 'system:thinking_tokens' : 'stream_event'))]);
  });

  it('drops the partial stream once the message it previewed lands, and keeps everything else', () => {
    const { mgr, child, id, live } = makeManager();
    child.emitEvent({ type: 'system', subtype: 'init', session_id: 'cs-1', model: 'opus' });
    child.emitEvent({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hello?' }] }, uuid: 'u1' });
    child.emitEvent({ type: 'system', subtype: 'status', status: 'requesting' });
    for (const e of partials('hi')) child.emitEvent(e);
    child.emitEvent(assistant('hi'));

    expect(replayed(mgr, id)).toEqual(['system:init', 'user', 'system:status', 'assistant']);
    // What is EMITTED stays faithful: every live viewer saw every delta.
    expect(live.filter((e) => e.type === 'stream_event')).toHaveLength(partials('hi').length - 1);
  });

  it('a reply the CLI emits as several messages keeps each one and only its own preview is dropped', () => {
    const { mgr, child, id } = makeManager();
    for (const e of partials('one')) child.emitEvent(e);
    child.emitEvent(assistant('one'));
    for (const e of partials('two')) child.emitEvent(e);
    child.emitEvent({ ...assistant('two'), message: { ...(assistant('two') as { message: object }).message, id: 'm2' } });
    for (const e of partials('thr')) child.emitEvent(e);
    expect(replayed(mgr, id)).toEqual(['assistant', 'assistant', ...partials('thr').map((e) => ((e as { type: string }).type === 'system' ? 'system:thinking_tokens' : 'stream_event'))]);
  });

  it('a turn that ends without its message (result, exit) drops the orphaned preview too', () => {
    const { mgr, child, id } = makeManager();
    for (const e of partials('cut')) child.emitEvent(e);
    child.emitEvent({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'interrupted' });
    expect(replayed(mgr, id)).toEqual(['result']);
    for (const e of partials('gone')) child.emitEvent(e);
    child.emit('exit', 1, null);
    expect(replayed(mgr, id)).toEqual(['result']);
  });

  it('charges the byte budget for the compacted log, so streamed replies do not evict history', () => {
    // A budget that holds the conversation plus ONE reply's preview, not two:
    // before, every reply's deltas stayed in the ring, so the third reply
    // pushed the first exchange out while the ring held nothing but previews.
    const streamed = (text: string, id: string): object[] => [
      ...partials(text),
      { ...assistant(text), message: { ...(assistant(text) as { message: object }).message, id } },
    ];
    // Each buffered event also carries its `runhqSeq`/`runhqAt` stamp.
    const previewBytes = partials('a'.repeat(40)).reduce((n, e) => n + JSON.stringify(e).length + 48, 0);
    const { mgr, child, id } = makeManager({ maxEventLogBytes: previewBytes + 2_000 });
    child.emitEvent({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'the first thing I asked' }] }, uuid: 'u1' });
    for (const e of streamed('a'.repeat(40), 'm1')) child.emitEvent(e);
    for (const e of streamed('b'.repeat(40), 'm2')) child.emitEvent(e);
    for (const e of streamed('c'.repeat(40), 'm3')) child.emitEvent(e);
    const replay = mgr.getReplay(id)!;
    expect(replay.events.some((e) => e.type === 'runhq:trimmed')).toBe(false);
    expect(replayed(mgr, id)).toEqual(['user', 'assistant', 'assistant', 'assistant']);
    expect(JSON.stringify(replay.events)).toContain('the first thing I asked');
  });
});
