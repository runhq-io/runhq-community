import { describe, it, expect } from 'vitest';
import { timeAgo } from './timeAgo';

describe('timeAgo', () => {
  const NOW = new Date('2026-05-24T12:00:00Z').getTime();
  const at = (offsetMs: number) => new Date(NOW - offsetMs).toISOString();

  it('uses "just now" for <45 seconds', () => {
    expect(timeAgo(at(0), NOW)).toBe('just now');
    expect(timeAgo(at(44_000), NOW)).toBe('just now');
  });

  it('switches to minutes from 45s onward', () => {
    expect(timeAgo(at(60_000), NOW)).toBe('1m ago');
    expect(timeAgo(at(59 * 60_000), NOW)).toBe('59m ago');
  });

  it('switches to hours at 60+ minutes', () => {
    expect(timeAgo(at(60 * 60_000), NOW)).toBe('1h ago');
    expect(timeAgo(at(23 * 60 * 60_000), NOW)).toBe('23h ago');
  });

  it('switches to days at 24h+', () => {
    expect(timeAgo(at(24 * 60 * 60_000), NOW)).toBe('1d ago');
    expect(timeAgo(at(6 * 24 * 60 * 60_000), NOW)).toBe('6d ago');
  });

  it('switches to weeks at 7d+', () => {
    expect(timeAgo(at(7 * 24 * 60 * 60_000), NOW)).toBe('1w ago');
    expect(timeAgo(at(4 * 7 * 24 * 60 * 60_000), NOW)).toBe('4w ago');
  });

  it('falls back to a date string past ~5 weeks', () => {
    const out = timeAgo(at(60 * 24 * 60 * 60_000), NOW);
    expect(out).not.toMatch(/ago$/);
    expect(out.length).toBeGreaterThan(0);
  });

  it('clamps a future/clock-skew timestamp to "just now"', () => {
    expect(timeAgo(at(-5000), NOW)).toBe('just now');
  });

  it('returns empty string for an unparseable date', () => {
    expect(timeAgo('not a date', NOW)).toBe('');
  });
});
