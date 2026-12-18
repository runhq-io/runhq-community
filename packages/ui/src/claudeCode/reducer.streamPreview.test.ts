import { describe, it, expect } from 'vitest';
import { reduceClaudeEvents, type ClaudeStreamEvent } from './reducer';

// The contract the server's replay compaction stands on
// (`isStreamPreviewEvent` / `endsStreamPreview` in
// server/src/services/claudeSessions/transcriptRecords.ts): the partial
// stream the CLI narrates while a reply is on its way says nothing the
// filed message does not, so a replay with the preview dropped renders the
// SAME screen as one with it. If the reducer ever starts keeping something
// from a `stream_event` past the message — a tool's input as it streamed, a
// signature — this is the test that says the server must keep it too.
const preview: ClaudeStreamEvent[] = [
  { type: 'stream_event', event: { type: 'message_start', message: { id: 'm1', role: 'assistant', content: [] } } },
  { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } },
  { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'let me see' } } },
  { type: 'system', subtype: 'thinking_tokens', estimated_tokens: 50, estimated_tokens_delta: 50 },
  { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } } },
  { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
  { type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } },
  { type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Read' } } },
  { type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'ing it' } } },
  { type: 'stream_event', event: { type: 'content_block_stop', index: 1 } },
  { type: 'stream_event', event: { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} } } },
  { type: 'stream_event', event: { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"file_path":' } } },
  { type: 'stream_event', event: { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"/a.ts"}' } } },
  { type: 'stream_event', event: { type: 'content_block_stop', index: 2 } },
  { type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } } },
  { type: 'stream_event', event: { type: 'message_stop' } },
];
const message: ClaudeStreamEvent = {
  type: 'assistant',
  message: {
    id: 'm1',
    role: 'assistant',
    model: 'claude-opus-5',
    stop_reason: 'tool_use',
    content: [
      { type: 'thinking', thinking: 'let me see', signature: 'sig' },
      { type: 'text', text: 'Reading it' },
      { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/a.ts' } },
    ],
  },
};
const before: ClaudeStreamEvent[] = [
  { type: 'system', subtype: 'init', session_id: 'cs-1', model: 'claude-opus-5', cwd: '/proj' },
  { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'read a.ts' }] }, uuid: 'u1' },
];
const after: ClaudeStreamEvent[] = [
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'export {}' }] }, uuid: 'u2' },
  { type: 'result', subtype: 'success', total_cost_usd: 0.01, is_error: false },
];

describe('stream preview is redundant once its message lands', () => {
  it('a replay without the preview renders the same screen as one with it', () => {
    const withPreview = reduceClaudeEvents([...before, ...preview, message, ...after]);
    const without = reduceClaudeEvents([...before, message, ...after]);
    expect(without).toEqual(withPreview);
    expect(without.turns.map((t) => t.role)).toEqual(['user', 'assistant']);
  });

  it('…and so does a turn that ended (result) or died (exit) before its message was filed', () => {
    for (const end of [
      { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'interrupted' },
      { type: 'runhq:exited', code: 1, signal: null, reason: 'crashed' },
    ] as ClaudeStreamEvent[]) {
      expect(reduceClaudeEvents([...before, end])).toEqual(reduceClaudeEvents([...before, ...preview, end]));
    }
  });

  it('while the message is still on its way the preview IS the reply, so a replay must keep it', () => {
    const midReply = reduceClaudeEvents([...before, ...preview.slice(0, 9)]);
    expect(midReply.turns.at(-1)).toMatchObject({ role: 'assistant', blocks: [{ kind: 'text', text: 'Reading it' }] });
    expect(midReply.thinking).toBe(true);
  });
});
