import { describe, it, expect } from 'vitest';
import { mapWithConcurrency } from './mapWithConcurrency.js';

describe('mapWithConcurrency', () => {
  it('keeps at most `limit` calls in flight and preserves order', async () => {
    let inFlight = 0, peak = 0;
    const out = await mapWithConcurrency([5, 1, 4, 2, 3, 0], 3, async (ms: number, i: number) => {
      inFlight++; peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, ms));
      inFlight--;
      return `${i}:${ms}`;
    });
    expect(out).toEqual(['0:5', '1:1', '2:4', '3:2', '4:3', '5:0']);
    expect(peak).toBe(3);
  });

  it('handles an empty list and a limit above the length', async () => {
    expect(await mapWithConcurrency([], 4, async (x) => x)).toEqual([]);
    expect(await mapWithConcurrency([1, 2], 10, async (x) => x * 2)).toEqual([2, 4]);
  });

  it('rejects when any call rejects', async () => {
    await expect(mapWithConcurrency([1, 2], 2, async (x) => { if (x === 2) throw new Error('boom'); return x; })).rejects.toThrow('boom');
  });
});
