import { describe, it, expect } from 'vitest';
import { maskSecrets } from './maskSecrets.js';

describe('maskSecrets', () => {
  it('returns primitive values unchanged', () => {
    expect(maskSecrets(undefined)).toBe(undefined);
    expect(maskSecrets(null)).toBe(null);
    expect(maskSecrets(42)).toBe(42);
    expect(maskSecrets('hello')).toBe('hello');
    expect(maskSecrets(true)).toBe(true);
  });

  it('redacts top-level secret-shaped keys', () => {
    const out = maskSecrets({
      token: 'sk-leak',
      apiKey: 'ak-leak',
      api_key: 'ak2-leak',
      password: 'p',
      secret: 's',
      message: 'visible',
    }) as Record<string, unknown>;

    expect(out.token).toBe('[REDACTED]');
    expect(out.apiKey).toBe('[REDACTED]');
    expect(out.api_key).toBe('[REDACTED]');
    expect(out.password).toBe('[REDACTED]');
    expect(out.secret).toBe('[REDACTED]');
    expect(out.message).toBe('visible');
  });

  it('matches secret keys case-insensitively', () => {
    const out = maskSecrets({
      TOKEN: 'a', Token: 'b', AccessToken: 'c', CLIENT_SECRET: 'd', API_KEY: 'e',
    }) as Record<string, unknown>;
    expect(out.TOKEN).toBe('[REDACTED]');
    expect(out.Token).toBe('[REDACTED]');
    expect(out.AccessToken).toBe('[REDACTED]');
    expect(out.CLIENT_SECRET).toBe('[REDACTED]');
    expect(out.API_KEY).toBe('[REDACTED]');
  });

  it('recurses into nested plain objects', () => {
    const out = maskSecrets({
      $trigger: { headers: { authorization: 'visible-not-secret-by-key' }, secret: 'leak' },
      env: { DATABASE_PASSWORD: 'leak2', LOG_LEVEL: 'info' },
    }) as any;

    expect(out.$trigger.secret).toBe('[REDACTED]');
    expect(out.$trigger.headers.authorization).toBe('visible-not-secret-by-key');
    expect(out.env.DATABASE_PASSWORD).toBe('[REDACTED]');
    expect(out.env.LOG_LEVEL).toBe('info');
  });

  it('recurses into arrays preserving order', () => {
    const out = maskSecrets({
      items: [
        { token: 'leak', label: 'one' },
        { token: 'leak2', label: 'two' },
      ],
    }) as any;
    expect(out.items[0].token).toBe('[REDACTED]');
    expect(out.items[0].label).toBe('one');
    expect(out.items[1].token).toBe('[REDACTED]');
    expect(out.items[1].label).toBe('two');
  });

  it('does not mutate the original input', () => {
    const input = { token: 'leak', nested: { apiKey: 'leak2', ok: 1 } };
    const before = JSON.stringify(input);
    maskSecrets(input);
    expect(JSON.stringify(input)).toBe(before);
  });

  it('handles cyclic structures without throwing', () => {
    const a: Record<string, unknown> = { token: 'leak' };
    a.self = a;
    const out = maskSecrets(a) as Record<string, unknown>;
    expect(out.token).toBe('[REDACTED]');
    expect(out.self).toBe('[CYCLE]');
  });

  it('preserves non-plain objects by reference (Date, Buffer)', () => {
    const d = new Date(0);
    const buf = Buffer.from('xyz');
    const out = maskSecrets({ when: d, blob: buf, password: 'leak' }) as any;
    expect(out.when).toBe(d);
    expect(out.blob).toBe(buf);
    expect(out.password).toBe('[REDACTED]');
  });

  it('does not match unrelated keys that merely contain similar substrings out of scope', () => {
    // Sanity that we are using a regex that matches expected patterns; this
    // test pins behavior so future tightening is intentional.
    const out = maskSecrets({
      tokenized: 'still-redacted-because-token-is-substring',
      message: 'visible',
    }) as Record<string, unknown>;
    // Current contract: substring match, so 'tokenized' is redacted.
    expect(out.tokenized).toBe('[REDACTED]');
    expect(out.message).toBe('visible');
  });
});
