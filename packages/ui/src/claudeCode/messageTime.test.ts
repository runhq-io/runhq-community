import { describe, it, expect } from 'vitest';
import { reduceClaudeEvents, eventTime, type ClaudeStreamEvent } from './reducer';
import { messageTime, messageCopyText, formatMessageTime, groupReplies } from './present';

const T0 = Date.parse('2026-12-14T10:00:00Z');

describe('when a message was said', () => {
  it('reads the transcript\'s own timestamp before the server\'s replay stamp', () => {
    // A past replayed into a live session is stamped runhqAt as it is read.
    expect(eventTime({ type: 'user', timestamp: '2026-12-14T10:00:00.000Z', runhqAt: T0 + 3_600_000 })).toBe(T0);
    expect(eventTime({ type: 'assistant', runhqAt: T0 })).toBe(T0);
    expect(eventTime({ type: 'assistant', timestamp: 'not a date', runhqAt: T0 })).toBe(T0);
    expect(eventTime({ type: 'assistant' })).toBeUndefined();
  });

  it('stamps person and reply turns; a reply\'s blocks keep the time it began', () => {
    const s = reduceClaudeEvents([
      { type: 'user', uuid: 'u1', timestamp: '2026-12-14T10:00:00Z', message: { content: [{ type: 'text', text: 'hi' }] } },
      { type: 'assistant', runhqAt: T0 + 1000, message: { id: 'm1', content: [{ type: 'text', text: 'Hello' }] } },
      { type: 'assistant', runhqAt: T0 + 5000, message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } },
    ]);
    expect(s.turns.map((t) => [t.role, t.at])).toEqual([['user', T0], ['assistant', T0 + 1000]]);
  });

  it('a message sent from here keeps its send time when the CLI takes it up', () => {
    const s = reduceClaudeEvents([
      { type: 'user', uuid: 'u0', message: { content: [{ type: 'text', text: 'first' }] } },
      { type: 'runhq:queued', uuid: 'u1', timestamp: '2026-12-14T10:00:00Z', message: { content: [{ type: 'text', text: 'second' }] } },
      // Taken up mid-turn, a minute later.
      { type: 'user', uuid: 'u1', runhqAt: T0 + 60_000, message: { content: [{ type: 'text', text: 'second' }] } },
    ] as ClaudeStreamEvent[]);
    expect(s.turns.find((t) => t.uuid === 'u1')?.at).toBe(T0);
  });

  it('a reply is timed by its last step, and copies its words only', () => {
    const s = reduceClaudeEvents([
      { type: 'user', uuid: 'u1', runhqAt: T0, message: { content: [{ type: 'text', text: 'fix it' }] } },
      { type: 'assistant', runhqAt: T0 + 1000, message: { id: 'm1', content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } },
      { type: 'assistant', runhqAt: T0 + 9000, message: { id: 'm2', content: [{ type: 'text', text: '**Done.**\n' }] } },
    ]);
    const [person, reply] = groupReplies(s.turns);
    expect(messageTime(person)).toBe(T0);
    expect(messageCopyText(person)).toBe('fix it');
    expect(messageTime(reply)).toBe(T0 + 9000);
    expect(messageCopyText(reply)).toBe('Looking.\n\n**Done.**');
  });

  it('formats the time of day today, the day before today, the year before this year', () => {
    const now = new Date(2026, 11, 14, 18, 0).getTime();
    const today = formatMessageTime(new Date(2026, 11, 14, 9, 5).getTime(), now);
    const earlier = formatMessageTime(new Date(2026, 11, 12, 9, 5).getTime(), now);
    const lastYear = formatMessageTime(new Date(2025, 11, 12, 9, 5).getTime(), now);
    expect(today).toMatch(/9:05/);
    expect(today).not.toMatch(/Dec|12/);
    expect(earlier).toMatch(/Dec/);
    expect(earlier).not.toMatch(/2026/);
    expect(lastYear).toMatch(/2025/);
  });
});
