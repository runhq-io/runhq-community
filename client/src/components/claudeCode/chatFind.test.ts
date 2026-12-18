// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { collectChatText, findInChat, findTextMatches, matchAtOrAfter } from './chatFind';
import { DEFAULT_TERMINAL_SEARCH_OPTIONS as PLAIN } from '../terminalSearch';

function mount(html: string): HTMLElement {
  document.body.innerHTML = `<div id="root">${html}</div>`;
  return document.getElementById('root')!;
}

describe('chatFind — the text a reader sees', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('joins inline formatting into one line and breaks between blocks', () => {
    const root = mount('<p>the <strong>bold</strong> word</p><p>next para</p><ul><li>one</li><li>two</li></ul>');
    expect(collectChatText(root).text).toBe('the bold word\nnext para\none\ntwo');
  });

  it('skips what is marked not to be searched and form fields', () => {
    const root = mount('<p>keep</p><div data-find-skip>chrome</div><textarea>draft</textarea><p>also</p>');
    expect(collectChatText(root).text).toBe('keep\nalso');
  });

  it('finds a phrase across formatting as one range, but not across paragraphs', () => {
    const root = mount('<p>the <strong>bold</strong> word</p><p>word next</p>');
    const ranges = findInChat(root, 'bold word', PLAIN);
    expect(ranges.map((r) => r.toString())).toEqual(['bold word']);
    expect(findInChat(root, 'word word', PLAIN)).toEqual([]);
  });
});

describe('chatFind — the query', () => {
  const at = (text: string, query: string, o = {}) =>
    findTextMatches(text, query, { ...PLAIN, ...o }).map((m) => text.slice(m.start, m.end));

  it('is case-insensitive unless asked', () => {
    expect(at('Deploy deploy DEPLOY', 'deploy')).toEqual(['Deploy', 'deploy', 'DEPLOY']);
    expect(at('Deploy deploy DEPLOY', 'deploy', { caseSensitive: true })).toEqual(['deploy']);
  });

  it('treats the query literally unless regex is on', () => {
    expect(at('a.b axb', 'a.b')).toEqual(['a.b']);
    expect(at('a.b axb', 'a.b', { regex: true })).toEqual(['a.b', 'axb']);
  });

  it('runs a regex case-insensitively when asked (no xterm limitation here)', () => {
    expect(at('Foo foo', 'f\\w+', { regex: true })).toEqual(['Foo', 'foo']);
  });

  it('matches whole words in any script', () => {
    expect(at('cat concat cat_x café cat', 'cat', { wholeWord: true })).toEqual(['cat', 'cat']);
    expect(at('été étés', 'été', { wholeWord: true })).toEqual(['été']);
  });

  it('keeps a whole-word regex that only compiles without the u flag', () => {
    expect(at('a-b a-bc', 'a\\-b', { regex: true, wholeWord: true })).toEqual(['a-b']);
  });

  it('matches nothing for an empty query, a broken regex, or empty matches', () => {
    expect(at('abc', '')).toEqual([]);
    expect(at('abc', '(', { regex: true })).toEqual([]);
    expect(at('abc', 'x*', { regex: true })).toEqual([]);
  });
});

describe('chatFind — staying on a match', () => {
  it('stands on the first match at or after the anchor', () => {
    const root = mount('<p>one two one two one</p>');
    const ranges = findInChat(root, 'one', PLAIN);
    expect(ranges).toHaveLength(3);
    const two = findInChat(root, 'two', PLAIN);
    expect(matchAtOrAfter(ranges, two[0])).toBe(1);
    expect(matchAtOrAfter(ranges, ranges[2])).toBe(2);
    expect(matchAtOrAfter(ranges, null)).toBe(0);
    expect(matchAtOrAfter([], null)).toBe(-1);
  });
});
