import { describe, expect, it } from 'vitest';
import { moveToSlot, railDividerY, railDropSlot } from './railDropSlot';

// Four 40px squares with the rail's 8px gap: A 0–40, B 48–88, C 96–136, D 144–184.
const rows = [0, 48, 96, 144].map(top => ({ top, bottom: top + 40 }));
const ids = ['A', 'B', 'C', 'D'];

describe('railDropSlot', () => {
  it('the lower half of B, the gap, and the upper half of C are ONE slot', () => {
    expect(railDropSlot(rows, 70)).toBe(2);
    expect(railDropSlot(rows, 92)).toBe(2);
    expect(railDropSlot(rows, 110)).toBe(2);
  });

  it('clamps above the first and below the last square', () => {
    expect(railDropSlot(rows, -50)).toBe(0);
    expect(railDropSlot(rows, 500)).toBe(4);
  });
});

describe('railDividerY', () => {
  it('draws one line centred in the gap, wherever in the slot the cursor is', () => {
    expect(railDividerY(rows, railDropSlot(rows, 70))).toBe(92);
    expect(railDividerY(rows, railDropSlot(rows, 110))).toBe(92);
  });

  it('puts the end lines half a gap outside the first and last squares', () => {
    expect(railDividerY(rows, 0)).toBe(-4);
    expect(railDividerY(rows, 4)).toBe(188);
  });
});

describe('moveToSlot', () => {
  it('moves down: D dragged from A into the B|C gap', () => {
    expect(moveToSlot(ids, 0, 2)).toEqual(['B', 'A', 'C', 'D']);
  });

  it('moves up: D into the A|B gap', () => {
    expect(moveToSlot(ids, 3, 1)).toEqual(['A', 'D', 'B', 'C']);
  });

  it('to the very top and the very bottom', () => {
    expect(moveToSlot(ids, 2, 0)).toEqual(['C', 'A', 'B', 'D']);
    expect(moveToSlot(ids, 1, 4)).toEqual(['A', 'C', 'D', 'B']);
  });

  it('the gaps directly above and below the dragged square are not drop targets', () => {
    expect(moveToSlot(ids, 1, 1)).toBeNull();
    expect(moveToSlot(ids, 1, 2)).toBeNull();
  });
});
