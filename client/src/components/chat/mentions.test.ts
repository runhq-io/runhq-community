import { describe, it, expect } from 'vitest';
import {
  applyMentionPick,
  encodeMentions,
  filterMentionCandidates,
  mentionQueryAt,
  mentionsUser,
  splitMentions,
} from './mentions';

const members = [
  { id: 'u1', username: 'ada', name: 'Ada Lovelace' },
  { id: 'u2', username: 'bob.smith', name: 'Bob' },
  { id: 'u3', username: null, name: 'No Handle' },
];

describe('encodeMentions', () => {
  it('turns a typed @username into the id token, keeping the rest of the text', () => {
    expect(encodeMentions('hey @ada, look at this', members)).toBe('hey <@u1>, look at this');
    expect(encodeMentions('@ada @bob.smith', members)).toBe('<@u1> <@u2>');
  });

  it('is case-insensitive on the username and keeps trailing punctuation out of it', () => {
    expect(encodeMentions('thanks @Ada.', members)).toBe('thanks <@u1>.');
    expect(encodeMentions('cc @bob.smith-', members)).toBe('cc <@u2>-');
  });

  it('leaves unknown names, emails and existing tokens alone', () => {
    expect(encodeMentions('ping @nobody', members)).toBe('ping @nobody');
    expect(encodeMentions('mail ada@example.com', members)).toBe('mail ada@example.com');
    expect(encodeMentions('already <@u1> here', members)).toBe('already <@u1> here');
  });

  it('never resolves a display name from text (names are not unique)', () => {
    expect(encodeMentions('@Bob', members)).toBe('@Bob');
  });
});

describe('splitMentions / mentionsUser', () => {
  it('cuts content into text and mention segments in order', () => {
    expect(splitMentions('hi <@u1> and <@u2>!')).toEqual([
      { kind: 'text', text: 'hi ' },
      { kind: 'mention', userId: 'u1' },
      { kind: 'text', text: ' and ' },
      { kind: 'mention', userId: 'u2' },
      { kind: 'text', text: '!' },
    ]);
    expect(splitMentions('plain')).toEqual([{ kind: 'text', text: 'plain' }]);
  });

  it('knows whether the viewer is mentioned', () => {
    expect(mentionsUser('<@u1> hello', 'u1')).toBe(true);
    expect(mentionsUser('<@u1> hello', 'u2')).toBe(false);
    expect(mentionsUser('<@u1> hello', null)).toBe(false);
  });
});

describe('mentionQueryAt', () => {
  it('finds the @query the caret is inside', () => {
    expect(mentionQueryAt('hello @ad', 9)).toEqual({ query: 'ad', start: 6, end: 9 });
    expect(mentionQueryAt('@', 1)).toEqual({ query: '', start: 0, end: 1 });
  });

  it('ignores an @ inside a word (emails) and a query the caret has left', () => {
    expect(mentionQueryAt('ada@example', 11)).toBeNull();
    expect(mentionQueryAt('hi @ada thanks', 14)).toBeNull();
  });
});

describe('filterMentionCandidates', () => {
  it('lists everyone with a handle or name for an empty query, username prefix matches first', () => {
    expect(filterMentionCandidates(members, '').map((m) => m.id)).toEqual(['u1', 'u2', 'u3']);
    expect(filterMentionCandidates(members, 'b').map((m) => m.id)).toEqual(['u2']);
    expect(filterMentionCandidates(members, 'no').map((m) => m.id)).toEqual(['u3']);
  });
});

describe('applyMentionPick', () => {
  it('replaces the query with @username and a space, placing the caret after it', () => {
    const query = mentionQueryAt('hi @ad', 6)!;
    expect(applyMentionPick('hi @ad', query, members[0])).toEqual({ value: 'hi @ada ', caret: 8 });
  });

  it('keeps text after the caret', () => {
    const query = mentionQueryAt('hi @a tail', 5)!;
    expect(applyMentionPick('hi @a tail', query, members[0]).value).toBe('hi @ada  tail');
  });
});
