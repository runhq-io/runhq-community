import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { formatTime } from './TodoView.helpers';

describe('formatTime', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-24T12:00:00Z'));
  });
  afterEach(() => { vi.useRealTimers(); });

  it('returns "just now" for <60s old', () => {
    expect(formatTime(Date.now() - 30_000)).toBe('just now');
  });

  it('returns minutes for <1h old', () => {
    expect(formatTime(Date.now() - 5 * 60_000)).toBe('5m ago');
  });

  it('returns hours for <24h old', () => {
    expect(formatTime(Date.now() - 3 * 3600_000)).toBe('3h ago');
  });

  it('returns short date for >=24h old', () => {
    const ts = Date.now() - 3 * 86400_000;
    const result = formatTime(ts);
    expect(result).toMatch(/^[A-Z][a-z]{2} \d{1,2}$/);
  });

  // Regression: the cached-Intl.DateTimeFormat refactor must produce output
  // byte-identical to the previous `toLocaleDateString(undefined, opts)` call
  // it replaced — across a range of dates, not just one.
  it('matches toLocaleDateString output exactly for old timestamps', () => {
    for (const daysAgo of [2, 30, 200, 400]) {
      const ts = Date.now() - daysAgo * 86400_000;
      const expected = new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      expect(formatTime(ts)).toBe(expected);
    }
  });

  // Regression: hundreds of calls (one per TodoItem on a busy workspace) must
  // stay cheap. With a fresh Intl.DateTimeFormat per call this took seconds;
  // with a cached formatter it is sub-100ms for 5000 calls.
  it('formats thousands of old timestamps fast (no per-call Intl construction)', () => {
    vi.useRealTimers();
    const base = Date.now() - 365 * 86400_000;
    const start = performance.now();
    for (let i = 0; i < 5000; i++) formatTime(base + i * 86400_000);
    expect(performance.now() - start).toBeLessThan(100);
  });
});
