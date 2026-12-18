import { describe, it, expect } from 'vitest';
import { normalizeFolderNameInput, slugifyFolderName } from './slug.js';

describe('slugifyFolderName', () => {
  it('lowercases and replaces spaces with dashes', () => {
    expect(slugifyFolderName('My Project')).toBe('my-project');
  });

  it('collapses multiple spaces and dashes', () => {
    expect(slugifyFolderName('My  Project!  v2')).toBe('my-project-v2');
  });

  it('strips leading and trailing dashes/underscores', () => {
    expect(slugifyFolderName('---hello---')).toBe('hello');
    expect(slugifyFolderName('__hello__')).toBe('hello');
  });

  it('returns empty string for all-special-chars input', () => {
    expect(slugifyFolderName('!!!')).toBe('');
    expect(slugifyFolderName('...')).toBe('');
  });

  it('strips path-traversal characters', () => {
    expect(slugifyFolderName('../etc')).toBe('etc');
    expect(slugifyFolderName('foo/bar')).toBe('foobar');
    expect(slugifyFolderName('foo\\bar')).toBe('foobar');
  });

  it('strips non-ASCII characters', () => {
    expect(slugifyFolderName('한글')).toBe('');
    expect(slugifyFolderName('café')).toBe('caf');
  });

  it('caps length at 64 and never leaves a trailing dash from the cut', () => {
    const longInput = 'a'.repeat(50) + '-' + 'b'.repeat(50);
    const out = slugifyFolderName(longInput);
    expect(out.length).toBe(64);
    expect(out.endsWith('-')).toBe(false);
    expect(out.startsWith('-')).toBe(false);
  });

  it('strips trailing dash created by the 64-char cut', () => {
    // 63 'a's + '-' + 50 'b's. After slice(0,64) → 63 'a's + '-'. Trim removes the '-'.
    const input = 'a'.repeat(63) + '-' + 'b'.repeat(50);
    const out = slugifyFolderName(input);
    expect(out).toBe('a'.repeat(63));
    expect(out.endsWith('-')).toBe(false);
  });

  it('handles empty input', () => {
    expect(slugifyFolderName('')).toBe('');
    expect(slugifyFolderName('   ')).toBe('');
  });

  it('preserves underscores in the middle', () => {
    expect(slugifyFolderName('my_project_v2')).toBe('my_project_v2');
  });
});

describe('normalizeFolderNameInput', () => {
  it('keeps a separator typed at either end', () => {
    expect(normalizeFolderNameInput('jev-')).toBe('jev-');
    expect(normalizeFolderNameInput('jev ')).toBe('jev-');
    expect(normalizeFolderNameInput('my_')).toBe('my_');
    expect(normalizeFolderNameInput('-jev')).toBe('-jev');
  });

  it('applies the same character rules as the slug', () => {
    expect(normalizeFolderNameInput('My  Project!  v2')).toBe('my-project-v2');
    expect(normalizeFolderNameInput('../etc')).toBe('etc');
    expect(normalizeFolderNameInput('a--b')).toBe('a-b');
    expect(normalizeFolderNameInput('a'.repeat(80))).toBe('a'.repeat(64));
  });

  it('finishes to the slug', () => {
    for (const s of ['jev-', ' My Project ', '__x__', 'a'.repeat(63) + '-b']) {
      expect(slugifyFolderName(normalizeFolderNameInput(s))).toBe(slugifyFolderName(s));
    }
  });
});
