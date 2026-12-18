import { describe, it, expect } from 'vitest';
import { mergeSpans } from './mergeSpans';

const text = (spans: { text: string }[]) => spans.map((s) => s.text).join('');

describe('mergeSpans', () => {
  it('returns one plain span when there is neither syntax nor word data', () => {
    expect(mergeSpans('const a = 1;', null, null)).toEqual([
      { text: 'const a = 1;', color: null, changed: false },
    ]);
  });

  it('passes syntax spans through untouched with no word diff', () => {
    const code = [
      { text: 'const', color: '#c678dd' },
      { text: ' a = 1;', color: null },
    ];
    expect(mergeSpans('const a = 1;', code, null)).toEqual([
      { text: 'const', color: '#c678dd', changed: false },
      { text: ' a = 1;', color: null, changed: false },
    ]);
  });

  it('applies the word diff when there is no syntax data', () => {
    const words = [
      { text: 'limit = ', changed: false },
      { text: '10', changed: true },
    ];
    expect(mergeSpans('limit = 10', null, words)).toEqual([
      { text: 'limit = ', color: null, changed: false },
      { text: '10', color: null, changed: true },
    ]);
  });

  it('splits a syntax span at a word-diff boundary inside it', () => {
    // One syntax span covers the whole line; only "10" changed.
    const code = [{ text: 'limit = 10', color: '#abb2bf' }];
    const words = [
      { text: 'limit = ', changed: false },
      { text: '10', changed: true },
    ];
    expect(mergeSpans('limit = 10', code, words)).toEqual([
      { text: 'limit = ', color: '#abb2bf', changed: false },
      { text: '10', color: '#abb2bf', changed: true },
    ]);
  });

  it('splits a word-diff span at a syntax boundary inside it', () => {
    const code = [
      { text: 'ab', color: '#111111' },
      { text: 'cd', color: '#222222' },
    ];
    const words = [{ text: 'abcd', changed: true }];
    expect(mergeSpans('abcd', code, words)).toEqual([
      { text: 'ab', color: '#111111', changed: true },
      { text: 'cd', color: '#222222', changed: true },
    ]);
  });

  it('intersects boundaries that interleave', () => {
    const code = [
      { text: 'abc', color: '#111111' },
      { text: 'def', color: '#222222' },
    ];
    const words = [
      { text: 'ab', changed: false },
      { text: 'cde', changed: true },
      { text: 'f', changed: false },
    ];
    expect(mergeSpans('abcdef', code, words)).toEqual([
      { text: 'ab', color: '#111111', changed: false },
      { text: 'c', color: '#111111', changed: true },
      { text: 'de', color: '#222222', changed: true },
      { text: 'f', color: '#222222', changed: false },
    ]);
  });

  it('always reconstructs the original line', () => {
    const line = '  const rate = compute(a, b) * 0.05;';
    const code = [
      { text: '  ', color: null },
      { text: 'const', color: '#c678dd' },
      { text: ' rate = compute(a, b) * 0.05;', color: null },
    ];
    const words = [
      { text: '  const rate = compute(a, b) * 0.', changed: false },
      { text: '05', changed: true },
      { text: ';', changed: false },
    ];
    expect(text(mergeSpans(line, code, words))).toBe(line);
  });

  it('discards syntax spans that do not reconstruct the line', () => {
    // Stale/mismatched highlight data must degrade to plain, never mis-colour.
    const code = [{ text: 'wrong length', color: '#111111' }];
    expect(mergeSpans('abc', code, null)).toEqual([{ text: 'abc', color: null, changed: false }]);
  });

  it('discards word spans that do not reconstruct the line', () => {
    const words = [{ text: 'nope', changed: true }];
    expect(mergeSpans('abc', null, words)).toEqual([{ text: 'abc', color: null, changed: false }]);
  });

  it('handles an empty line', () => {
    expect(mergeSpans('', null, null)).toEqual([{ text: '', color: null, changed: false }]);
  });

  it('treats empty span lists as absent', () => {
    expect(mergeSpans('abc', [], [])).toEqual([{ text: 'abc', color: null, changed: false }]);
  });
});
