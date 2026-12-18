import { describe, it, expect } from 'vitest';
import type { Tool } from '@runhq/server-runtime';
import { applyToolPolicy, missingPolicyTools } from './toolPolicy.js';

const make = (name: string): Tool => ({
  name,
  description: `${name} description`,
  input_schema: { type: 'object', properties: {} },
});

describe('applyToolPolicy', () => {
  const tools = [make('a'), make('b'), make('c'), make('d')];

  it('returns the input unchanged when no policy is supplied', () => {
    expect(applyToolPolicy(tools).map(t => t.name)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('returns the input unchanged when policy is empty', () => {
    expect(applyToolPolicy(tools, {}).map(t => t.name)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('whitelists by include', () => {
    expect(applyToolPolicy(tools, { include: ['a', 'c'] }).map(t => t.name)).toEqual(['a', 'c']);
  });

  it('blacklists by exclude', () => {
    expect(applyToolPolicy(tools, { exclude: ['b'] }).map(t => t.name)).toEqual(['a', 'c', 'd']);
  });

  it('applies include before exclude', () => {
    expect(
      applyToolPolicy(tools, { include: ['a', 'b', 'c'], exclude: ['b'] }).map(t => t.name),
    ).toEqual(['a', 'c']);
  });

  it('returns a fresh array (does not mutate input)', () => {
    const filtered = applyToolPolicy(tools, { include: ['a'] });
    expect(filtered).not.toBe(tools);
  });

  it('handles include names that do not exist in the registry by silently dropping them', () => {
    expect(applyToolPolicy(tools, { include: ['a', 'nope'] }).map(t => t.name)).toEqual(['a']);
  });
});

describe('missingPolicyTools', () => {
  const tools = [make('a'), make('b')];

  it('returns [] when no policy is supplied', () => {
    expect(missingPolicyTools(tools)).toEqual([]);
  });

  it('returns [] when all included names exist', () => {
    expect(missingPolicyTools(tools, { include: ['a', 'b'] })).toEqual([]);
  });

  it('returns names that are not present in the registry', () => {
    expect(missingPolicyTools(tools, { include: ['a', 'missing'] })).toEqual(['missing']);
  });

  it('only checks include — exclude misses are silent', () => {
    expect(missingPolicyTools(tools, { exclude: ['nonexistent'] })).toEqual([]);
  });
});
