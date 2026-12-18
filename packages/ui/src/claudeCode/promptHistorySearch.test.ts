import { describe, it, expect } from 'vitest';
import { isHistorySearchKey, searchPromptHistory } from './promptHistorySearch';

const HISTORY = ['fix the login bug', 'run the tests', 'Fix the LOGOUT button', 'run the tests', 'deploy'];

describe('searchPromptHistory', () => {
  it('finds the query anywhere, ignoring case, newest first', () => {
    expect(searchPromptHistory(HISTORY, 'fix')).toEqual([
      { text: 'Fix the LOGOUT button', at: 0 },
      { text: 'fix the login bug', at: 0 },
    ]);
    expect(searchPromptHistory(HISTORY, 'log')).toEqual([
      { text: 'Fix the LOGOUT button', at: 8 },
      { text: 'fix the login bug', at: 8 },
    ]);
  });

  it('lists the whole history, newest first, with nothing typed — the same words once', () => {
    expect(searchPromptHistory(HISTORY, '').map((m) => m.text)).toEqual(['deploy', 'run the tests', 'Fix the LOGOUT button', 'fix the login bug']);
  });

  it('finds nothing for words never said', () => {
    expect(searchPromptHistory(HISTORY, 'refactor')).toEqual([]);
    expect(searchPromptHistory([], '')).toEqual([]);
  });
});

describe('isHistorySearchKey', () => {
  const key = (k: Partial<{ key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }>) =>
    isHistorySearchKey({ key: 'r', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...k });

  it('is Ctrl+R on every platform', () => {
    expect(key({ ctrlKey: true })).toBe(true);
    expect(key({ ctrlKey: true, key: 'R' })).toBe(true);
  });

  it("is never Cmd+R (the Mac's reload), Ctrl+Shift+R (hard reload / Run), or a plain r", () => {
    expect(key({ metaKey: true })).toBe(false);
    expect(key({ ctrlKey: true, metaKey: true })).toBe(false);
    expect(key({ ctrlKey: true, shiftKey: true })).toBe(false);
    expect(key({ ctrlKey: true, altKey: true })).toBe(false);
    expect(key({})).toBe(false);
  });
});
