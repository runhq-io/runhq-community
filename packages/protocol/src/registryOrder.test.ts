import { describe, expect, it } from 'vitest';
import { insertAfter } from './registryOrder.js';

describe('insertAfter', () => {
  it('places each addition after its anchor, and may chain on an earlier addition', () => {
    expect(insertAfter(['a', 'b', 'c'], [{ id: 'x', after: 'a' }, { id: 'y', after: 'x' }, { id: 'z', after: 'c' }]))
      .toEqual(['a', 'x', 'y', 'b', 'c', 'z']);
  });

  it('puts an addition with no anchor last, adds nothing twice, and leaves the base alone', () => {
    const base = ['a', 'b'] as const;
    expect(insertAfter<string>(base, [{ id: 'x', after: 'nowhere' }, { id: 'a', after: 'b' }])).toEqual(['a', 'b', 'x']);
    expect(base).toEqual(['a', 'b']);
  });

  it('is the base when there is nothing to add', () => {
    expect(insertAfter(['a', 'b'], [])).toEqual(['a', 'b']);
  });
});
