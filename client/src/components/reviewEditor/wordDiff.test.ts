import { describe, it, expect } from 'vitest';
import { tokenize, wordDiffLines, MAX_TOKENS, type WordSpan } from './wordDiff';

/** The changed text only, for concise assertions. */
const changedText = (spans: WordSpan[]) => spans.filter((s) => s.changed).map((s) => s.text);
/** Round-tripping the spans must always reproduce the input line exactly. */
const joined = (spans: WordSpan[]) => spans.map((s) => s.text).join('');

describe('tokenize', () => {
  it('keeps identifier and number runs whole', () => {
    expect(tokenize('const feeRate2 = 0')).toEqual(['const', ' ', 'feeRate2', ' ', '=', ' ', '0']);
  });

  it('emits punctuation one character at a time', () => {
    expect(tokenize('a(b);')).toEqual(['a', '(', 'b', ')', ';']);
  });

  it('collapses whitespace runs into one token', () => {
    expect(tokenize('  a\t b')).toEqual(['  ', 'a', '\t ', 'b']);
  });

  it('treats $ and _ as word characters', () => {
    expect(tokenize('$_x')).toEqual(['$_x']);
  });

  it('returns nothing for an empty line', () => {
    expect(tokenize('')).toEqual([]);
  });

  it('round-trips any line', () => {
    const line = '  if (rate >= 0.05) { pay(user, "x"); }';
    expect(tokenize(line).join('')).toBe(line);
  });
});

describe('wordDiffLines', () => {
  it('marks only the changed numeric token', () => {
    const d = wordDiffLines('const feeRate = 0.05;', 'const feeRate = 0.5;')!;
    expect(d).not.toBeNull();
    expect(changedText(d.old)).toEqual(['05']);
    expect(changedText(d.new)).toEqual(['5']);
  });

  it('marks only the changed identifier', () => {
    const d = wordDiffLines('const limit = 10;', 'const cap = 10;')!;
    expect(changedText(d.old)).toEqual(['limit']);
    expect(changedText(d.new)).toEqual(['cap']);
  });

  it('marks a pure insertion on the new side only', () => {
    const d = wordDiffLines('pay(user)', 'pay(user, amount)')!;
    expect(changedText(d.old)).toEqual([]);
    expect(changedText(d.new)).toEqual([', amount']);
  });

  it('marks a pure deletion on the old side only', () => {
    const d = wordDiffLines('pay(user, amount)', 'pay(user)')!;
    expect(changedText(d.old)).toEqual([', amount']);
    expect(changedText(d.new)).toEqual([]);
  });

  it('catches an inverted comparison operator', () => {
    const d = wordDiffLines('if (balance >= amount) {', 'if (balance > amount) {')!;
    expect(changedText(d.old)).toEqual(['=']);
    expect(changedText(d.new)).toEqual([]);
  });

  it('coalesces adjacent changed tokens into one span', () => {
    const d = wordDiffLines('a = foo(1);', 'a = bar(2);')!;
    expect(changedText(d.old)).toEqual(['foo', '1']);
    expect(changedText(d.new)).toEqual(['bar', '2']);
  });

  it('always round-trips to the original lines', () => {
    const oldLine = '  const rate = compute(a, b) * 0.05; // fee';
    const newLine = '  const rate = compute(a, c) * 0.06; // fee';
    const d = wordDiffLines(oldLine, newLine)!;
    expect(joined(d.old)).toBe(oldLine);
    expect(joined(d.new)).toBe(newLine);
  });

  it('returns null for identical lines', () => {
    expect(wordDiffLines('same', 'same')).toBeNull();
  });

  it('returns null when either side is empty', () => {
    expect(wordDiffLines('', 'x')).toBeNull();
    expect(wordDiffLines('x', '')).toBeNull();
  });

  it('returns null for a wholesale rewrite with nothing in common', () => {
    expect(wordDiffLines('alpha', 'beta')).toBeNull();
  });

  it('returns null when the only shared tokens are whitespace', () => {
    // Both indented by two spaces but otherwise unrelated: marking every token
    // changed says nothing the row tint doesn't already say.
    expect(wordDiffLines('  alpha', '  beta')).toBeNull();
  });

  it('returns null above the token cap instead of running a huge LCS', () => {
    const long = Array.from({ length: MAX_TOKENS + 1 }, (_, i) => `t${i}`).join(' ');
    expect(wordDiffLines(long, `${long} x`)).toBeNull();
  });

  it('still diffs a line right at the token cap', () => {
    // MAX_TOKENS/2 words separated by whitespace lands under the cap.
    const words = Array.from({ length: 40 }, (_, i) => `t${i}`);
    const oldLine = words.join(' ');
    const newLine = [...words.slice(0, 39), 'zzz'].join(' ');
    const d = wordDiffLines(oldLine, newLine)!;
    expect(changedText(d.old)).toEqual(['t39']);
    expect(changedText(d.new)).toEqual(['zzz']);
  });

  it('marks a changed string literal without dragging in the quotes', () => {
    const d = wordDiffLines('log("USD")', 'log("EUR")')!;
    expect(changedText(d.old)).toEqual(['USD']);
    expect(changedText(d.new)).toEqual(['EUR']);
  });
});
