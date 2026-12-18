import { describe, it, expect } from 'vitest';
import { toLLMMessages } from './conversationFilter.js';
import type { ChatMessage } from '@runhq/server-protocol';

function msg(role: 'user' | 'assistant' | 'system', content: string, id = `id_${role}_${content.slice(0, 6)}`): ChatMessage {
  return {
    id,
    role,
    content,
    createdAt: new Date().toISOString(),
    metadata: {},
  };
}

describe('toLLMMessages', () => {
  it('returns an empty array when given no messages', () => {
    expect(toLLMMessages([])).toEqual([]);
  });

  it('preserves user and assistant messages with role + content intact', () => {
    const out = toLLMMessages([
      msg('user', 'hello'),
      msg('assistant', 'hi there'),
    ]);
    expect(out).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi there' },
    ]);
  });

  it('drops system-role messages (workflow status events for chat-UI display only)', () => {
    const out = toLLMMessages([
      msg('user', 'make a daily blog post'),
      msg('system', 'Run started — triggered by Job started'),
      msg('system', 'agent started'),
      msg('assistant', 'Which time of day should the post run?'),
      msg('user', 'every monday at 9am'),
      msg('system', 'tool: ask_user'),
    ]);
    expect(out).toEqual([
      { role: 'user', content: 'make a daily blog post' },
      { role: 'assistant', content: 'Which time of day should the post run?' },
      { role: 'user', content: 'every monday at 9am' },
    ]);
  });

  it('preserves message order across the filter', () => {
    const out = toLLMMessages([
      msg('user', 'one', 'id1'),
      msg('system', 'status A', 'id2'),
      msg('assistant', 'two', 'id3'),
      msg('system', 'status B', 'id4'),
      msg('user', 'three', 'id5'),
    ]);
    expect(out.map(m => m.content)).toEqual(['one', 'two', 'three']);
  });

  it('drops any role outside the user/assistant whitelist defensively', () => {
    // Defensive: even if the database somehow grew a new role variant
    // (e.g. 'function' / 'tool' from a future feature), don't leak it into
    // Claude's messages array — Anthropic only accepts user/assistant.
    const weird: ChatMessage[] = [
      msg('user', 'hi'),
      { ...msg('user', 'novel'), role: 'function' as any },
      { ...msg('user', 'novel2'), role: 'tool' as any },
      msg('assistant', 'reply'),
    ];
    const out = toLLMMessages(weird);
    expect(out).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'reply' },
    ]);
  });
});
