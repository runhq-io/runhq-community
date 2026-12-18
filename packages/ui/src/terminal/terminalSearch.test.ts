import { describe, it, expect } from 'vitest';
import {
  TERMINAL_SEARCH_HIGHLIGHT_LIMIT,
  describeMatches,
  terminalMatchStatus,
  effectiveSearchOptions,
  isCaseSensitivityForced,
  isFindShortcut,
  isValidSearchQuery,
  DEFAULT_TERMINAL_SEARCH_OPTIONS,
  type FindShortcutEvent,
} from './terminalSearch';

function keyEvent(overrides: Partial<FindShortcutEvent> = {}): FindShortcutEvent {
  return {
    type: 'keydown',
    key: 'f',
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    ...overrides,
  };
}

describe('isFindShortcut', () => {
  it('claims Cmd+F on a Mac — the chord that today opens the browser find bar', () => {
    expect(isFindShortcut(keyEvent({ metaKey: true }), true)).toBe(true);
  });

  it('leaves Cmd+F alone off a Mac, where it is not a chord anyone presses', () => {
    expect(isFindShortcut(keyEvent({ metaKey: true }), false)).toBe(false);
  });

  it('accepts Ctrl+Shift+F on every platform', () => {
    // key is upper case whenever shift is held.
    expect(isFindShortcut(keyEvent({ ctrlKey: true, shiftKey: true, key: 'F' }), false)).toBe(true);
    expect(isFindShortcut(keyEvent({ ctrlKey: true, shiftKey: true, key: 'F' }), true)).toBe(true);
  });

  it('leaves bare Ctrl+F to the shell — it is already the forward-char byte', () => {
    expect(isFindShortcut(keyEvent({ ctrlKey: true }), false)).toBe(false);
    expect(isFindShortcut(keyEvent({ ctrlKey: true }), true)).toBe(false);
  });

  it('leaves Cmd+Shift+F alone so the chord stays free', () => {
    expect(isFindShortcut(keyEvent({ metaKey: true, shiftKey: true, key: 'F' }), true)).toBe(false);
  });

  it('ignores anything with Alt held', () => {
    expect(isFindShortcut(keyEvent({ metaKey: true, altKey: true }), true)).toBe(false);
    expect(isFindShortcut(keyEvent({ ctrlKey: true, shiftKey: true, altKey: true }), false)).toBe(false);
  });

  it('ignores other keys', () => {
    expect(isFindShortcut(keyEvent({ metaKey: true, key: 'g' }), true)).toBe(false);
  });

  it('only fires on keydown — xterm hands the same handler keypress and keyup', () => {
    expect(isFindShortcut(keyEvent({ metaKey: true, type: 'keypress' }), true)).toBe(false);
    expect(isFindShortcut(keyEvent({ metaKey: true, type: 'keyup' }), true)).toBe(false);
  });
});

describe('isValidSearchQuery', () => {
  it('accepts anything at all as a literal', () => {
    expect(isValidSearchQuery('([unbalanced', DEFAULT_TERMINAL_SEARCH_OPTIONS)).toBe(true);
  });

  it('rejects a pattern that will not compile once regex mode is on', () => {
    const options = { ...DEFAULT_TERMINAL_SEARCH_OPTIONS, regex: true };
    expect(isValidSearchQuery('([unbalanced', options)).toBe(false);
    expect(isValidSearchQuery('err(or)?', options)).toBe(true);
  });
});

describe('describeMatches', () => {
  const at = (resultIndex: number, resultCount: number) => ({ resultIndex, resultCount });

  it('says nothing before anything has been typed', () => {
    expect(describeMatches('', at(-1, 0))).toBe('');
  });

  it('reports position within the total', () => {
    expect(describeMatches('err', at(0, 17))).toBe('1 of 17');
    expect(describeMatches('err', at(16, 17))).toBe('17 of 17');
  });

  it('reports a miss', () => {
    expect(describeMatches('nope', at(-1, 0))).toBe('No results');
  });

  it('drops the position when the addon cannot identify the active match', () => {
    // resultIndex is -1 both before a match is selected and when the active one
    // falls outside the decorated set. Neither can honestly claim a position.
    expect(describeMatches('err', at(-1, 17))).toBe('17 results');
  });

  it('says 1000+ once the highlight limit truncates the count', () => {
    expect(describeMatches('e', at(3, TERMINAL_SEARCH_HIGHLIGHT_LIMIT))).toBe('4 of 1000+');
    expect(describeMatches('e', at(-1, TERMINAL_SEARCH_HIGHLIGHT_LIMIT))).toBe('1000+ results');
  });
});

describe('effectiveSearchOptions', () => {
  it('passes a literal search through untouched', () => {
    const options = { caseSensitive: false, wholeWord: true, regex: false };
    expect(effectiveSearchOptions(options)).toEqual(options);
    expect(isCaseSensitivityForced(options)).toBe(false);
  });

  it('forces case sensitivity on for a regex search', () => {
    // The addon lowercases the TERM when caseSensitive is false, and in regex
    // mode the term is the pattern: `\S+` would be compiled as `\s+` and match
    // whitespace — the inverse of what was asked. Sending caseSensitive keeps
    // the pattern intact.
    const options = { caseSensitive: false, wholeWord: false, regex: true };
    expect(isCaseSensitivityForced(options)).toBe(true);
    expect(effectiveSearchOptions(options)).toEqual({
      caseSensitive: true,
      wholeWord: false,
      regex: true,
    });
  });

  it('does not mutate the caller\'s options', () => {
    const options = { caseSensitive: false, wholeWord: false, regex: true };
    effectiveSearchOptions(options);
    // The toggle the user actually set survives, so turning regex back off
    // restores their choice rather than silently leaving Match case on.
    expect(options.caseSensitive).toBe(false);
  });
});

describe('terminalMatchStatus', () => {
  it('says nothing without a query, then none / count / position', () => {
    expect(terminalMatchStatus('', { resultIndex: -1, resultCount: 0 })).toEqual({ kind: 'idle' });
    expect(terminalMatchStatus('x', { resultIndex: -1, resultCount: 0 })).toEqual({ kind: 'none' });
    expect(terminalMatchStatus('x', { resultIndex: -1, resultCount: 3 })).toEqual({ kind: 'count', total: '3' });
    expect(terminalMatchStatus('x', { resultIndex: 1, resultCount: 1000 })).toEqual({ kind: 'position', index: 2, total: '1000+' });
  });
});
