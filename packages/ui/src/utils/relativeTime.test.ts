import { describe, it, expect } from 'vitest';
import { formatRelativeTime } from './relativeTime';

const NOW = 1_700_000_000_000;
const ago = (ms: number) => formatRelativeTime(NOW - ms, NOW);

describe('formatRelativeTime', () => {
  it('shows "just now" under a minute', () => {
    expect(ago(0)).toBe('just now');
    expect(ago(59_000)).toBe('just now');
  });

  it('counts minutes', () => {
    expect(ago(60_000)).toBe('1m ago');
    expect(ago(59 * 60_000)).toBe('59m ago');
  });

  it('counts hours', () => {
    expect(ago(60 * 60_000)).toBe('1h ago');
    expect(ago(23 * 3600_000)).toBe('23h ago');
  });

  it('counts days past the 24h mark', () => {
    expect(ago(24 * 3600_000)).toBe('1d ago');
    expect(ago(3 * 86400_000)).toBe('3d ago');
  });

  it('counts months and years', () => {
    expect(ago(45 * 86400_000)).toBe('1mo ago');
    expect(ago(400 * 86400_000)).toBe('1y ago');
  });
});
