// server/src/workflow/engine.secrets.test.ts
import { describe, it, expect } from 'vitest';
import { resolveSecretsForRun } from './engine.js';

// resolveSecretsForRun is a pure helper extracted for testing: given a
// projectPath (or undefined) and a ProjectSecretsService-like reader, it
// returns the flat secret map, swallowing folder/read errors to {}.
describe('resolveSecretsForRun', () => {
  it('returns {} when projectPath is undefined', () => {
    expect(resolveSecretsForRun(undefined, { readByFolder: () => { throw new Error('x'); } })).toEqual({});
  });

  it('returns the flat map for a project folder', () => {
    const reader = { readByFolder: (_f: string) => [{ name: 'GH_TOKEN', value: 'abc' }] };
    expect(resolveSecretsForRun('/proj', reader)).toEqual({ GH_TOKEN: 'abc' });
  });

  it('swallows read errors to {} (a broken .env must not kill the run)', () => {
    const reader = { readByFolder: () => { throw new Error('parse fail'); } };
    expect(resolveSecretsForRun('/proj', reader)).toEqual({});
  });

  it('FAILS CLOSED to {} for an untrusted run — never exposes project secrets to a widget agent', () => {
    const reader = { readByFolder: (_f: string) => [{ name: 'GH_TOKEN', value: 'abc' }] };
    // trusted run still gets them…
    expect(resolveSecretsForRun('/proj', reader, { untrusted: false })).toEqual({ GH_TOKEN: 'abc' });
    // …untrusted run gets nothing, even with a valid project + secrets present
    expect(resolveSecretsForRun('/proj', reader, { untrusted: true })).toEqual({});
  });
});
