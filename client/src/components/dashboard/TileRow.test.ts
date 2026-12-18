import { describe, expect, it } from 'vitest';
import { rowShares } from './TileRow';

const ones = (n: number) => Array.from({ length: n }, () => 1);

describe('rowShares', () => {
  it('puts every tile in one row until the row is measured', () => {
    expect(rowShares(ones(7), 0, 200, 16)).toEqual(ones(7).map(() => 7));
  });

  it('balances a run over the rows it needs, the shorter rows first', () => {
    // 1104px fits five 200px tiles: seven take two rows — three, then four.
    expect(rowShares(ones(7), 1104, 200, 16)).toEqual([3, 3, 3, 4, 4, 4, 4]);
    // Six take two rows of three, never five and one.
    expect(rowShares(ones(6), 1104, 200, 16)).toEqual(ones(6).map(() => 3));
  });

  it('keeps a run that fits on one row together', () => {
    expect(rowShares(ones(3), 1104, 200, 16)).toEqual([3, 3, 3]);
  });

  it('counts a wide tile as two units and never splits it across rows', () => {
    // Units 1+1+2+1+1 = 6 where five fit: rows of three — the wide tile
    // cannot join the first row's two, so it opens the second.
    expect(rowShares([1, 1, 2, 1, 1], 1104, 200, 16)).toEqual([2, 2, 4, 4, 4]);
  });

  it('stacks tiles when only one fits', () => {
    expect(rowShares(ones(3), 180, 200, 16)).toEqual([1, 1, 1]);
  });
});
