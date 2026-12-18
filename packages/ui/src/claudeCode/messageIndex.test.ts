import { describe, it, expect } from 'vitest';
import type { ClaudeTurn } from './reducer';
import { activeMessageIndex, messageIndexOf, messageRailOf } from './messageIndex';

const user = (id: string, ...texts: string[]): ClaudeTurn => ({ id, role: 'user', blocks: texts.map((text) => ({ kind: 'text', text })) });
const assistant = (id: string, ...blocks: ClaudeTurn['blocks']): ClaudeTurn => ({ id, role: 'assistant', blocks });
const text = (t: string) => ({ kind: 'text' as const, text: t });
const tool = (id: string) => ({ kind: 'tool' as const, tool: { id, name: 'Bash', input: {} } });

describe('messageIndexOf', () => {
  it('is one entry per message the person sent, oldest first — not the model, not status lines', () => {
    const turns: ClaudeTurn[] = [
      user('u1', 'fix the bug'),
      assistant('a1', text('Looking.'), tool('t1')),
      { id: 'n1', role: 'notice', blocks: [text('[Request interrupted by user]')] },
      user('u2', 'line one', 'line two'),
    ];
    expect(messageIndexOf(turns)).toEqual([
      { turnId: 'u1', prompt: 'fix the bug', images: 0, reply: 'Looking.' },
      { turnId: 'u2', prompt: 'line one\nline two', images: 0, reply: '' },
    ]);
  });

  it("carries the start of the last thing the coder said in reply — past tool calls and status lines", () => {
    const turns: ClaudeTurn[] = [
      user('u1', 'fix the bug'),
      assistant('a1', text('Looking.'), tool('t1')),
      assistant('a2', tool('t2'), text('Fixed it: the guard was inverted.'), tool('t3')),
      { id: 'n1', role: 'notice', blocks: [text('Background task completed')] },
      assistant('a3', tool('t4')),
      user('u2', 'thanks'),
      assistant('a4', text('x'.repeat(500))),
    ];
    const [first, second] = messageIndexOf(turns);
    expect(first.reply).toBe('Fixed it: the guard was inverted.');
    expect(second.reply.length).toBeLessThan(500);
    expect(second.reply.endsWith('…')).toBe(true);
  });

  it('keeps a message that was only a picture, counting its pictures', () => {
    const turns: ClaudeTurn[] = [
      { id: 'u1', role: 'user', blocks: [{ kind: 'image', mediaType: 'image/png', data: 'AAAA', bytes: 3 }, { kind: 'image', mediaType: 'image/png', data: null, bytes: 9 }] },
    ];
    expect(messageIndexOf(turns)).toEqual([{ turnId: 'u1', prompt: '', images: 2, reply: '' }]);
  });
});

describe('messageRailOf', () => {
  it("lists the outline's messages not read in yet above the drawn ones, each going to the turn it is or will be", () => {
    const marks = messageIndexOf([user('user-u3', 'third'), assistant('a3', text('done'))]);
    const rail = messageRailOf([
      { offset: 0, uuid: 'u1', prompt: 'first', images: 0, reply: 'one' },
      { offset: 90, uuid: null, prompt: 'second', images: 1, reply: '' },
    ], marks);
    expect(rail).toEqual([
      { key: 'outline:0', prompt: 'first', images: 0, reply: 'one', turnId: 'user-u1', offset: 0 },
      { key: 'outline:90', prompt: 'second', images: 1, reply: '', turnId: null, offset: 90 },
      { key: 'user-u3', prompt: 'third', images: 0, reply: 'done', turnId: 'user-u3', offset: null },
    ]);
  });
});

describe('activeMessageIndex', () => {
  const frame = { readingLine: 100, viewportBottom: 600, atEnd: false };

  it('is the last message whose top has passed the reading line', () => {
    expect(activeMessageIndex([-900, -200, 80, 400], frame)).toBe(2);
  });

  it('is the first message while the reader is above it', () => {
    expect(activeMessageIndex([300, 900], frame)).toBe(0);
  });

  it('at the end, is the last message on screen even below the line', () => {
    expect(activeMessageIndex([-900, 50, 450], { ...frame, atEnd: true })).toBe(2);
  });

  it('ignores marks that are not laid out, and is -1 with nothing to mark', () => {
    expect(activeMessageIndex([-10, null], frame)).toBe(0);
    expect(activeMessageIndex([], frame)).toBe(-1);
  });
});
