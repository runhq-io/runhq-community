import { describe, it, expect, beforeEach } from 'vitest';
import { Redactor } from './redactor.js';

describe('Redactor', () => {
  let r: Redactor;

  beforeEach(() => {
    r = new Redactor();
  });

  it('1. replaces a registered value in a string', () => {
    r.register('ghp_secret123', '[REDACTED:GH.token]');
    const out = r.redact('Bearer ghp_secret123 done');
    expect(out).not.toContain('ghp_secret123');
    expect(out).toContain('Bearer ');
    expect(out).toContain(' done');
  });

  it('2a. length-pads when replacement is shorter than value (value len >= 4)', () => {
    // value 'abcd' (4 chars), replacement '[X]' (3 chars) -> padded to 4 chars
    r.register('abcd', '[X]');
    const out = r.redact('abcd');
    expect(out).not.toContain('abcd');
    expect(out.length).toBe(4);
  });

  it('2b. truncates when replacement is longer than value (value len >= 4)', () => {
    // value 'abcd' (4 chars), replacement '[REDACTED:LONG.LONG]' (20 chars) -> truncated to 4 chars
    r.register('abcd', '[REDACTED:LONG.LONG]');
    const out = r.redact('abcd');
    expect(out).not.toContain('abcd');
    expect(out.length).toBe(4);
  });

  it('3. redacts inside JSON-stringified content', () => {
    r.register('s3cr3t99', '[REDACTED:tok]');
    const out = r.redact(JSON.stringify({ token: 's3cr3t99' }));
    expect(out).not.toContain('s3cr3t99');
  });

  it('4. redactDeep walks objects and arrays recursively', () => {
    r.register('SEKRIT99', '[REDACTED]');
    const input = { a: 'SEKRIT99', b: [{ c: 'SEKRIT99' }] };
    const out = r.redactDeep(input);
    expect(JSON.stringify(out)).not.toContain('SEKRIT99');
    expect(out).toHaveProperty('a');
    expect(out).toHaveProperty('b');
    expect(Array.isArray((out as typeof input).b)).toBe(true);
    expect((out as typeof input).b[0]).toHaveProperty('c');
  });

  it('5. silently ignores empty and very-short (< 4 chars) values', () => {
    r.register('', 'X');
    r.register('a', 'X');
    r.register('ab', 'X');
    r.register('abc', 'X');
    const out = r.redact('hello a ab abc world');
    expect(out).toBe('hello a ab abc world');
  });

  it('6a. escapes regex metacharacters — literal match works', () => {
    r.register('a.b*c+1', '[Y]');
    const out = r.redact('a.b*c+1 ok');
    expect(out).not.toContain('a.b*c+1');
  });

  it('6b. escapes regex metacharacters — no false positive on regex interpretation', () => {
    r.register('a.b*c+1', '[Y]');
    // 'axbxxcx1' would match if the string were used as a regex but not as a literal
    const out = r.redact('axbxxcx1 ok');
    expect(out).toContain('axbxxcx1');
    expect(out).toBe('axbxxcx1 ok');
  });

  it('7. re-registering the same value is a no-op (no double-replacement)', () => {
    r.register('mysecret1', '[REDACTED]');
    r.register('mysecret1', '[REDACTED]');
    const out = r.redact('mysecret1');
    // Should be replaced once, not double-replaced or nested
    expect(out).not.toContain('mysecret1');
    // Should be a single replacement padded to length 9, not nested brackets
    // Verify it doesn't contain the replacement-of-replacement artifact
    const replaced = out;
    // The replacement of '[REDACTED]' (10 chars) truncated to 9 chars is '[REDACTED'
    // Running redact again on an already-redacted string should not further alter it
    // (since 'mysecret1' is no longer present)
    const out2 = r.redact(replaced);
    expect(out2).toBe(replaced);
  });

  it('redactDeep preserves non-string values unchanged', () => {
    r.register('sekret1234', '[REDACTED]');
    const input = { n: 42, b: true, s: 'sekret1234', arr: [1, 'sekret1234'] };
    const out = r.redactDeep(input) as typeof input;
    expect(out.n).toBe(42);
    expect(out.b).toBe(true);
    expect(out.s).not.toContain('sekret1234');
    expect(out.arr[0]).toBe(1);
    expect(String(out.arr[1])).not.toContain('sekret1234');
  });

  it('redactDeep handles deeply nested arrays of objects', () => {
    r.register('deep_tok1', '[R]');
    const input = { level1: [{ level2: [{ level3: 'deep_tok1' }] }] };
    const out = r.redactDeep(input) as typeof input;
    expect(out.level1[0].level2[0].level3).not.toContain('deep_tok1');
  });

  it('length-padding: output length matches value length in surrounding context', () => {
    // value 'tok1' (4 chars), replacement '[R]' (3 chars)
    r.register('tok1', '[R]');
    const out = r.redact('X tok1 Y');
    // 'tok1' is 4 chars; padded replacement should also be 4 chars
    expect(out.length).toBe('X tok1 Y'.length);
    expect(out).toBe('X [R]  Y'); // '[R]' + ' ' = 4 chars
  });
});
