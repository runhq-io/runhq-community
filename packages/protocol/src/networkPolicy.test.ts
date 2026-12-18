import { describe, it, expect } from 'vitest';
import {
  parseIp,
  normalizeIp,
  parseCidr,
  ipMatchesAny,
  networkClaimAllows,
} from './networkPolicy.js';

describe('parseIp / normalizeIp', () => {
  it.each([
    ['203.0.113.7', '203.0.113.7'],
    [' 203.0.113.7 ', '203.0.113.7'],
    ['0.0.0.0', '0.0.0.0'],
    ['255.255.255.255', '255.255.255.255'],
    ['2001:db8::1', '2001:db8::1'],
    ['2001:DB8:0:0:0:0:0:1', '2001:db8::1'],
    ['::1', '::1'],
    ['::', '::'],
    ['2001:db8:0:1:0:0:0:1', '2001:db8:0:1::1'],
    ['2001:0:0:1:0:0:0:1', '2001:0:0:1::1'],
    ['fe80:0:0:0:1:0:0:0', 'fe80::1:0:0:0'],
    ['1:2:3:4:5:6:7:8', '1:2:3:4:5:6:7:8'],
    ['64:ff9b::192.0.2.33', '64:ff9b::c000:221'],
    // IPv4-mapped IPv6 collapses to IPv4 — one host, one spelling.
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['::ffff:cb00:7107', '203.0.113.7'],
    ['0:0:0:0:0:ffff:203.0.113.7', '203.0.113.7'],
  ])('%s → %s', (input, expected) => {
    expect(normalizeIp(input)).toBe(expected);
  });

  it.each([
    '',
    'unknown',
    '203.0.113',
    '203.0.113.7.1',
    '256.1.1.1',
    '010.1.1.1', // octal ambiguity
    '1.2.3.-1',
    '192.0.2.4/32',
    '2001:db8::1::2',
    '1:2:3:4:5:6:7:8:9',
    '1:2:3:4:5:6:7',
    '12345::1',
    'fe80::1%eth0',
    'g::1',
    '::ffff:256.0.0.1',
    '1:2:3:4:5:6:7:192.0.2.4', // 7 groups + v4 = 9 groups
    '[::1]',
  ])('rejects %j', (input) => {
    expect(parseIp(input)).toBeNull();
  });
});

describe('parseCidr', () => {
  it('accepts a single address and renders it without a prefix', () => {
    expect(parseCidr('203.0.113.7')).toMatchObject({ ok: true, canonical: '203.0.113.7' });
    expect(parseCidr('203.0.113.7/32')).toMatchObject({ ok: true, canonical: '203.0.113.7' });
    expect(parseCidr('2001:db8::1/128')).toMatchObject({ ok: true, canonical: '2001:db8::1' });
  });

  it('accepts aligned ranges', () => {
    expect(parseCidr('203.0.113.0/24')).toMatchObject({ ok: true, canonical: '203.0.113.0/24' });
    expect(parseCidr('2001:DB8::/48')).toMatchObject({ ok: true, canonical: '2001:db8::/48' });
    expect(parseCidr('10.0.0.0/8')).toMatchObject({ ok: true, canonical: '10.0.0.0/8' });
    expect(parseCidr('::ffff:203.0.113.0/120')).toMatchObject({ ok: true, canonical: '203.0.113.0/24' });
  });

  it('refuses host bits instead of silently widening', () => {
    const r = parseCidr('203.0.113.7/24');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('203.0.113.0/24');
      expect(r.error).toContain('203.0.113.7');
    }
  });

  it.each(['0.0.0.0/0', '::/0'])('refuses the allow-everyone range %s', (input) => {
    const r = parseCidr(input);
    expect(r.ok).toBe(false);
  });

  it.each(['', '203.0.113.0/33', '2001:db8::/129', '203.0.113.0/', '203.0.113.0/024', '203.0.113.0/a', 'nope/8'])(
    'rejects %j',
    (input) => {
      expect(parseCidr(input).ok).toBe(false);
    },
  );
});

describe('ipMatchesAny', () => {
  const entries = ['203.0.113.0/25', '198.51.100.9', '2001:db8:abcd::/48'];

  it('matches inside ranges and exact hosts', () => {
    expect(ipMatchesAny('203.0.113.100', entries)).toBe(true);
    expect(ipMatchesAny('198.51.100.9', entries)).toBe(true);
    expect(ipMatchesAny('2001:db8:abcd:12::5', entries)).toBe(true);
    expect(ipMatchesAny('::ffff:203.0.113.1', entries)).toBe(true);
  });

  it('does not match outside', () => {
    expect(ipMatchesAny('203.0.113.128', entries)).toBe(false); // first address past the /25
    expect(ipMatchesAny('198.51.100.10', entries)).toBe(false);
    expect(ipMatchesAny('2001:db8:abce::1', entries)).toBe(false);
  });

  it('fails closed on an unknown or malformed client address', () => {
    expect(ipMatchesAny(null, entries)).toBe(false);
    expect(ipMatchesAny(undefined, entries)).toBe(false);
    expect(ipMatchesAny('', entries)).toBe(false);
    expect(ipMatchesAny('unknown', entries)).toBe(false);
    expect(ipMatchesAny('203.0.113.1, 10.0.0.1', entries)).toBe(false);
  });

  it('matches nothing against an empty list', () => {
    expect(ipMatchesAny('203.0.113.1', [])).toBe(false);
  });

  it('never cross-matches families', () => {
    expect(ipMatchesAny('::cb00:7101', ['203.0.113.0/24'])).toBe(false);
  });
});

describe('networkClaimAllows', () => {
  const now = 1_800_000_000;

  it('allows listed addresses', () => {
    expect(networkClaimAllows({ v: 1, allow: ['203.0.113.0/24'] }, '203.0.113.5', now)).toBe(true);
    expect(networkClaimAllows({ v: 1, allow: ['203.0.113.0/24'] }, '198.51.100.1', now)).toBe(false);
  });

  it('allows the bypass address only until it expires', () => {
    const claim = { v: 1 as const, allow: ['203.0.113.0/24'], bypass: { ip: '198.51.100.1', exp: now + 60 } };
    expect(networkClaimAllows(claim, '198.51.100.1', now)).toBe(true);
    expect(networkClaimAllows(claim, '::ffff:198.51.100.1', now)).toBe(true);
    expect(networkClaimAllows(claim, '198.51.100.2', now)).toBe(false);
    expect(networkClaimAllows(claim, '198.51.100.1', now + 60)).toBe(false);
  });

  it('refuses claims it does not understand', () => {
    expect(networkClaimAllows({ v: 2 as 1, allow: ['203.0.113.0/24'] }, '203.0.113.5', now)).toBe(false);
    expect(networkClaimAllows({ v: 1, allow: undefined as unknown as string[] }, '203.0.113.5', now)).toBe(false);
  });
});
