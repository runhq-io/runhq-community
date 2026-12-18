import { describe, it, expect } from 'vitest';
import { extractMentionedUserIds, mentionToken, renderMentionsAsText } from './chatMentions.js';

describe('extractMentionedUserIds', () => {
  it('returns every mentioned id in first-occurrence order', () => {
    expect(extractMentionedUserIds('hey <@u_1> and <@u-2>, see <@u_1>')).toEqual(['u_1', 'u-2']);
  });

  it('returns nothing for plain text, bare @names and malformed tokens', () => {
    expect(extractMentionedUserIds('hello @dana')).toEqual([]);
    expect(extractMentionedUserIds('<@> <@ x> <@u 1>')).toEqual([]);
    expect(extractMentionedUserIds('')).toEqual([]);
  });

  it('round-trips mentionToken', () => {
    expect(extractMentionedUserIds(`ping ${mentionToken('abc')}`)).toEqual(['abc']);
  });
});

describe('renderMentionsAsText', () => {
  it('renders known ids as @username and unknown ones as @user', () => {
    const resolve = (id: string) => (id === 'u1' ? 'dana' : undefined);
    expect(renderMentionsAsText('<@u1> meet <@u2>', resolve)).toBe('@dana meet @user');
  });
});
