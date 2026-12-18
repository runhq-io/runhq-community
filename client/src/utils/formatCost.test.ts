import { describe, it, expect } from 'vitest';
import { formatCost } from './formatCost';

describe('formatCost', () => {
  it('renders sub-cent amounts with 4 decimals', () => {
    expect(formatCost(0)).toBe('$0.0000');
    expect(formatCost(0.42)).toBe('$0.0042');
    expect(formatCost(0.999)).toBe('$0.0100');
  });

  it('renders amounts under 10 cents with 3 decimals', () => {
    expect(formatCost(1)).toBe('$0.010');
    expect(formatCost(5)).toBe('$0.050');
    expect(formatCost(9.99)).toBe('$0.100');
  });

  it('renders 10+ cents with 2 decimals', () => {
    expect(formatCost(10)).toBe('$0.10');
    expect(formatCost(1234)).toBe('$12.34');
  });
});
