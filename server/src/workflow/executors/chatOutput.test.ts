import { describe, expect, it } from 'vitest';
import { buildChatNodeOutput, parseChatJsonOutput } from './chatOutput.js';

describe('parseChatJsonOutput', () => {
  it('parses a plain JSON object', () => {
    expect(parseChatJsonOutput('{"title":"Hello","content":"World"}')).toEqual({
      ok: true,
      value: { title: 'Hello', content: 'World' },
    });
  });

  it('parses a fenced JSON object embedded in prose', () => {
    const parsed = parseChatJsonOutput([
      'Here is the generated post:',
      '```json',
      '{"title":"Hello","content":"World"}',
      '```',
    ].join('\n'));
    expect(parsed).toEqual({
      ok: true,
      value: { title: 'Hello', content: 'World' },
    });
  });

  it('parses the legacy italic-wrapped fenced shape', () => {
    const parsed = parseChatJsonOutput('_```json\n{"title":"Hello"}\n```_');
    expect(parsed).toEqual({ ok: true, value: { title: 'Hello' } });
  });

  it('parses an old transcript-style italic fenced block after prose', () => {
    const parsed = parseChatJsonOutput([
      '_I will generate today\'s post._',
      '',
      '_```json',
      '{"title":"Hello","content":"World"}',
      '```_',
    ].join('\n'));

    expect(parsed).toEqual({
      ok: true,
      value: { title: 'Hello', content: 'World' },
    });
  });
});

describe('buildChatNodeOutput', () => {
  it('exposes parsed object fields directly and under output', () => {
    const output = buildChatNodeOutput({
      message: '{"title":"Hello","content":"World"}',
      tokensConsumed: 123,
    });

    expect(output).toEqual({
      title: 'Hello',
      content: 'World',
      output: { title: 'Hello', content: 'World' },
      message: '{"title":"Hello","content":"World"}',
      tokensConsumed: 123,
    });
  });

  it('does not let parsed JSON override reserved workflow fields', () => {
    const output = buildChatNodeOutput({
      message: '{"message":"fake","tokensConsumed":999,"title":"Hello"}',
      tokensConsumed: 123,
    });

    expect(output.message).toBe('{"message":"fake","tokensConsumed":999,"title":"Hello"}');
    expect(output.tokensConsumed).toBe(123);
    expect(output.title).toBe('Hello');
    expect(output.output).toEqual({ message: 'fake', tokensConsumed: 999, title: 'Hello' });
  });

  it('keeps plain text as message-only output', () => {
    const output = buildChatNodeOutput({ message: 'plain text', tokensConsumed: 1 });
    expect(output).toEqual({ message: 'plain text', tokensConsumed: 1 });
  });

  it('prefers the structured option over (invalid) JSON embedded in the message', () => {
    // The message contains a fenced block with an unescaped quote → JSON.parse
    // would throw; the structured option (validated provide_output input) wins.
    const output = buildChatNodeOutput({
      message: '```json\n{"title":"x","content":"broke " here"}\n```',
      tokensConsumed: 0,
      structured: { title: 'clean', content: 'ok' },
    });
    expect(output).toMatchObject({
      title: 'clean',
      content: 'ok',
      output: { title: 'clean', content: 'ok' },
    });
  });
});
