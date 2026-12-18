import { describe, it, expect } from 'vitest';
import type { ClaudeTurn } from './reducer';
import {
  caretOnFirstLine,
  caretOnLastLine,
  promptHistoryAtDraft,
  promptHistoryOf,
  recallNewer,
  recallOlder,
  recallQueued,
  type PromptHistoryCursor,
} from './promptHistory';

const user = (id: string, ...texts: string[]): ClaudeTurn => ({ id, role: 'user', blocks: texts.map((text) => ({ kind: 'text', text })) });
const assistant = (id: string, text: string): ClaudeTurn => ({ id, role: 'assistant', blocks: [{ kind: 'text', text }] });

describe('promptHistoryOf', () => {
  it('is what the person said, oldest first — not Claude, not status lines', () => {
    const turns = [
      user('u1', 'fix the bug'),
      assistant('a1', 'Done.'),
      { id: 'n1', role: 'notice', blocks: [{ kind: 'text', text: '[Request interrupted by user]' }] } as ClaudeTurn,
      user('u2', 'now the tests'),
    ];
    expect(promptHistoryOf(turns)).toEqual(['fix the bug', 'now the tests']);
  });

  it('includes what is still queued behind a running turn, after the conversation', () => {
    expect(promptHistoryOf([user('u1', 'first')], [user('q1', 'also this')])).toEqual(['first', 'also this']);
  });

  it('keeps a message with a picture by its caption, and drops one with no words at all', () => {
    const turns: ClaudeTurn[] = [
      { id: 'u1', role: 'user', blocks: [{ kind: 'image', mediaType: 'image/png', data: 'AAAA', bytes: 3 }, { kind: 'text', text: 'what is this?' }] },
      { id: 'u2', role: 'user', blocks: [{ kind: 'image', mediaType: 'image/png', data: 'AAAA', bytes: 3 }] },
    ];
    expect(promptHistoryOf(turns)).toEqual(['what is this?']);
  });

  it('joins several text blocks of one message with newlines', () => {
    expect(promptHistoryOf([user('u1', 'line one', 'line two')])).toEqual(['line one\nline two']);
  });

  it('collapses the same message sent twice in a row into one entry', () => {
    const turns = [user('u1', 'again'), assistant('a1', 'ok'), user('u2', 'again'), user('u3', 'other'), user('u4', 'again')];
    expect(promptHistoryOf(turns)).toEqual(['again', 'other', 'again']);
  });
});

describe('recallOlder / recallNewer', () => {
  const history = ['one', 'two', 'three'];

  it('walks back from the newest, keeping what was being typed', () => {
    const first = recallOlder(history, promptHistoryAtDraft, 'half a thou');
    expect(first).toEqual({ cursor: { index: 2, draft: 'half a thou' }, text: 'three' });
    const second = recallOlder(history, first!.cursor, 'three');
    expect(second).toEqual({ cursor: { index: 1, draft: 'half a thou' }, text: 'two' });
  });

  it('stops at the oldest', () => {
    const cursor: PromptHistoryCursor = { index: 0, draft: '' };
    expect(recallOlder(history, cursor, 'one')).toBeNull();
  });

  it('does nothing with no history', () => {
    expect(recallOlder([], promptHistoryAtDraft, 'x')).toBeNull();
  });

  it('walks forward again and ends on the draft it started from', () => {
    const cursor: PromptHistoryCursor = { index: 1, draft: 'half a thou' };
    const next = recallNewer(history, cursor);
    expect(next).toEqual({ cursor: { index: 2, draft: 'half a thou' }, text: 'three' });
    const back = recallNewer(history, next!.cursor);
    expect(back).toEqual({ cursor: promptHistoryAtDraft, text: 'half a thou' });
  });

  it('has nowhere newer to go when not browsing', () => {
    expect(recallNewer(history, promptHistoryAtDraft)).toBeNull();
  });

  it('survives the history shrinking under the cursor (a reattach replaced the transcript)', () => {
    const cursor: PromptHistoryCursor = { index: 7, draft: 'd' };
    expect(recallOlder(['a', 'b'], cursor, 'x')).toEqual({ cursor: { index: 1, draft: 'd' }, text: 'b' });
    expect(recallNewer(['a', 'b'], cursor)).toEqual({ cursor: promptHistoryAtDraft, text: 'd' });
  });
});

describe('caret position', () => {
  it('an empty or single-line value is both first and last line', () => {
    expect(caretOnFirstLine('', 0)).toBe(true);
    expect(caretOnLastLine('', 0)).toBe(true);
    expect(caretOnFirstLine('hello', 3)).toBe(true);
    expect(caretOnLastLine('hello', 3)).toBe(true);
  });

  it('in a multi-line value, only the top line is first and only the bottom is last', () => {
    const value = 'top\nmiddle\nbottom';
    expect(caretOnFirstLine(value, 3)).toBe(true);
    expect(caretOnFirstLine(value, 4)).toBe(false);
    expect(caretOnLastLine(value, 10)).toBe(false);
    expect(caretOnLastLine(value, 11)).toBe(true);
    expect(caretOnLastLine(value, value.length)).toBe(true);
  });
});

describe('recallQueued', () => {
  const picture = { kind: 'image' as const, mediaType: 'image/png', data: 'AAAA', bytes: null };

  it('gives back the queued messages, oldest first, ahead of what is typed — the terminal\'s ↑ on a queue', () => {
    expect(recallQueued([user('q1', 'one'), user('q2', 'two')], 'and three')).toEqual({ text: 'one\ntwo\nand three', images: [] });
    expect(recallQueued([user('q1', 'one')], '')).toEqual({ text: 'one', images: [] });
  });

  it('gives back their pictures as attachments, and a picture-only message adds no empty line', () => {
    const shot: ClaudeTurn = { id: 'q1', role: 'user', blocks: [picture] };
    expect(recallQueued([shot, user('q2', 'look')], '')).toEqual({ text: 'look', images: [{ mediaType: 'image/png', data: 'AAAA' }] });
  });

  it('cannot give back a picture the replay elided — there is nothing left to send', () => {
    const elided: ClaudeTurn = { id: 'q1', role: 'user', blocks: [{ ...picture, data: null }, { kind: 'text', text: 'see' }] };
    expect(recallQueued([elided], '')).toEqual({ text: 'see', images: [] });
  });
});
