import { describe, it, expect } from 'vitest';
import { formatCompact, formatRevenue, formatSpendCents, formatWindow } from './format';

describe('formatCompact', () => {
  it('keeps small counts exact and compacts thousands and millions', () => {
    expect(formatCompact(0)).toBe('0');
    expect(formatCompact(1284)).toBe('1,284');
    expect(formatCompact(12_900)).toBe('12.9K');
    expect(formatCompact(120_000)).toBe('120K');
    expect(formatCompact(4_200_000)).toBe('4.2M');
  });
});

describe('formatRevenue', () => {
  it('renders one currency as one figure', () => {
    expect(formatRevenue([{ currency: 'USD', amount: 1500.5 }])).toBe('$1,500.50');
  });
  it('lists several currencies side by side instead of adding them', () => {
    expect(formatRevenue([{ currency: 'USD', amount: 100 }, { currency: 'EUR', amount: 40 }])).toBe('$100 · €40');
  });
  it('renders no revenue as an em dash, never $0', () => {
    expect(formatRevenue([])).toBe('—');
  });
});

describe('formatSpendCents', () => {
  it('renders cents as dollars, and null (not the viewer’s bill) as an em dash', () => {
    expect(formatSpendCents(150.5)).toBe('$1.51');
    expect(formatSpendCents(0)).toBe('$0.00');
    expect(formatSpendCents(null)).toBe('—');
  });
});

describe('formatWindow', () => {
  it('names the window as a calendar range', () => {
    expect(formatWindow('2026-08-18', '2026-09-16')).toBe('Aug 18 – Sep 16, 2026');
    expect(formatWindow('2025-12-20', '2026-01-18')).toBe('Dec 20, 2025 – Jan 18, 2026');
  });
});
