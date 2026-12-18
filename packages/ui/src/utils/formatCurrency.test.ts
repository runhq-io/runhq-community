import { describe, it, expect } from 'vitest';
import { formatCents } from './formatCurrency';

describe('formatCents', () => {
  it('renders whole dollars with two decimals', () => {
    expect(formatCents(0)).toBe('$0.00');
    expect(formatCents(100)).toBe('$1.00');
    expect(formatCents(2500)).toBe('$25.00');
  });

  it('renders fractional cents rounded to two decimals', () => {
    expect(formatCents(123)).toBe('$1.23');
    expect(formatCents(50)).toBe('$0.50');
    expect(formatCents(1)).toBe('$0.01');
  });

  it('rounds sub-cent precision instead of widening to 4 decimals', () => {
    // Regression: the prior implementation special-cased cents < 1 and
    // produced "$0.0000" for a zero balance, which is jarring in the UI.
    expect(formatCents(0.0001)).toBe('$0.00');
    expect(formatCents(0.4)).toBe('$0.00');
    expect(formatCents(0.5)).toBe('$0.01'); // banker's rounding via toFixed
  });

  it('handles negative amounts (e.g. refunds)', () => {
    expect(formatCents(-100)).toBe('$-1.00');
    expect(formatCents(-1)).toBe('$-0.01');
  });
});
