import { describe, it, expect } from 'vitest';
import { isValidRepoName, sanitizeRepoName } from './githubRepoName';

describe('isValidRepoName', () => {
  it('accepts GitHub-legal names', () => {
    expect(isValidRepoName('my-app')).toBe(true);
    expect(isValidRepoName('My.App_2')).toBe(true);
  });

  it('rejects empty, dot-only, over-long and illegal-character names', () => {
    expect(isValidRepoName('')).toBe(false);
    expect(isValidRepoName('.')).toBe(false);
    expect(isValidRepoName('..')).toBe(false);
    expect(isValidRepoName('a'.repeat(101))).toBe(false);
    expect(isValidRepoName('my app')).toBe(false);
    expect(isValidRepoName('my/app')).toBe(false);
  });
});

describe('sanitizeRepoName', () => {
  it('folds illegal runs into a single hyphen and caps the length', () => {
    expect(sanitizeRepoName('My Cool App!')).toBe('My-Cool-App-');
    expect(sanitizeRepoName('a'.repeat(120))).toHaveLength(100);
  });
});
