import { describe, expect, it } from 'vitest';
import { sortBySavedServerOrder } from './serverOrder';

describe('sortBySavedServerOrder', () => {
  it('lists servers in their saved order', () => {
    const out = sortBySavedServerOrder([
      { id: 'c', sortOrder: 2 },
      { id: 'a', sortOrder: 0 },
      { id: 'b', sortOrder: 1 },
    ]);
    expect(out.map((s) => s.id)).toEqual(['a', 'b', 'c']);
  });

  it('puts servers with no saved place last, in the order they came', () => {
    const out = sortBySavedServerOrder([
      { id: 'new1', sortOrder: null },
      { id: 'b', sortOrder: 1 },
      { id: 'new2' },
      { id: 'a', sortOrder: 0 },
    ]);
    expect(out.map((s) => s.id)).toEqual(['a', 'b', 'new1', 'new2']);
  });

  it('does not reorder the list it was given', () => {
    const input = [{ id: 'b', sortOrder: 1 }, { id: 'a', sortOrder: 0 }];
    sortBySavedServerOrder(input);
    expect(input.map((s) => s.id)).toEqual(['b', 'a']);
  });
});
