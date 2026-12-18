/**
 * The rules every trend-bearing read depends on: a prior window that is the
 * same length and immediately earlier, and deltas that refuse to invent an
 * answer — no percentage from a zero base, no zero standing in for a figure
 * nobody recorded.
 */
import { describe, it, expect } from 'vitest';
import { delta, derivedDelta, percentChange, previousWindow, ratio, sameWindow } from './trend.js';

describe('percentChange', () => {
  it('is the change as a percentage, rounded to one decimal', () => {
    expect(percentChange(108, 100)).toBe(8);
    expect(percentChange(1234, 1000)).toBe(23.4);
    expect(percentChange(30, 15)).toBe(100); // "CAC doubled"
    expect(percentChange(50, 100)).toBe(-50);
    expect(percentChange(100, 100)).toBe(0);
  });

  /** The load-bearing one: growth from nothing has no percentage at all. */
  it('has NO answer from a zero base — not 100%, not Infinity', () => {
    expect(percentChange(1240, 0)).toBeNull();
    expect(percentChange(0, 0)).toBeNull();
    expect(percentChange(-5, 0)).toBeNull();
    expect(Number.isFinite(percentChange(1240, 0) as number)).toBe(false);
  });

  it('refuses a value that is not a finite number rather than propagating NaN', () => {
    expect(percentChange(Number.NaN, 10)).toBeNull();
    expect(percentChange(10, Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe('delta', () => {
  it('carries the absolute change beside the percentage', () => {
    expect(delta(1240, 1000)).toEqual({ absolute: 240, percent: 24 });
    expect(delta(0, 40)).toEqual({ absolute: -40, percent: -100 });
    expect(delta(4200, 0)).toEqual({ absolute: 4200, percent: null });
  });
});

describe('derivedDelta', () => {
  it('keeps both of its own values, because they appear nowhere else', () => {
    expect(derivedDelta(30, 15)).toEqual({ current: 30, previous: 15, absolute: 15, percent: 100 });
  });

  /** A figure that could not be computed is unknown, and unknown is not zero. */
  it('stays null on either side rather than reading as "no change"', () => {
    expect(derivedDelta(null, 15)).toEqual({ current: null, previous: 15, absolute: null, percent: null });
    expect(derivedDelta(30, null)).toEqual({ current: 30, previous: null, absolute: null, percent: null });
  });
});

describe('ratio', () => {
  it('divides, rounded to two decimals', () => {
    expect(ratio(120.5, 4)).toBe(30.13);
    expect(ratio(990, 120)).toBe(8.25);
  });

  it('is null when there is nothing to divide by — a CAC with no customers is not 0', () => {
    expect(ratio(500, 0)).toBeNull();
    expect(ratio(0, 0)).toBeNull();
  });
});

describe('previousWindow', () => {
  it('is the same number of whole days, ending the day before the window opens', () => {
    expect(previousWindow({ from: '2026-08-20', to: '2026-09-18' })).toEqual({ from: '2026-07-21', to: '2026-08-19' });
    expect(previousWindow({ from: '2026-08-19', to: '2026-09-18' })).toEqual({ from: '2026-07-19', to: '2026-08-18' });
    // A single day's window compares against the day before it.
    expect(previousWindow({ from: '2026-09-18', to: '2026-09-18' })).toEqual({ from: '2026-09-17', to: '2026-09-17' });
  });

  it('answers in instants when it was asked in instants — the same rule the BE applies to its own previous period', () => {
    expect(previousWindow({ from: '2026-08-19T00:00:00.000Z', to: '2026-09-18T23:59:59.999Z' })).toEqual({
      from: '2026-07-19T00:00:00.000Z',
      to: '2026-08-18T23:59:59.999Z',
    });
  });

  it('spans a month and a year boundary by length, not by calendar month', () => {
    expect(previousWindow({ from: '2027-01-01', to: '2027-01-31' })).toEqual({ from: '2026-12-01', to: '2026-12-31' });
  });

  it('is null for a window that cannot be placed', () => {
    expect(previousWindow({ from: 'whenever', to: '2026-09-18' })).toBeNull();
    expect(previousWindow({ from: '2026-09-18', to: '2026-08-19' })).toBeNull();
  });
});

describe('sameWindow', () => {
  it('is true only when both ends match, and never for a missing window', () => {
    expect(sameWindow({ from: 'a', to: 'b' }, { from: 'a', to: 'b' })).toBe(true);
    expect(sameWindow({ from: 'a', to: 'b' }, { from: 'a', to: 'c' })).toBe(false);
    expect(sameWindow(null, null)).toBe(false);
  });
});
