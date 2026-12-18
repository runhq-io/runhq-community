import { describe, expect, it } from 'vitest';
import { nextRailServerId } from './serverViews';

describe('nextRailServerId', () => {
  const rail = ['a', 'b', 'c'];
  it('steps through the rail and wraps, both ways', () => {
    expect(nextRailServerId(rail, 'a', 1)).toBe('b');
    expect(nextRailServerId(rail, 'c', 1)).toBe('a');
    expect(nextRailServerId(rail, 'a', -1)).toBe('c');
    expect(nextRailServerId(rail, 'b', -1)).toBe('a');
  });
  it('starts at an end when the current server is not on the rail', () => {
    expect(nextRailServerId(rail, undefined, 1)).toBe('a');
    expect(nextRailServerId(rail, 'gone', -1)).toBe('c');
  });
  it('has nowhere to go on an empty rail', () => {
    expect(nextRailServerId([], 'a', 1)).toBeNull();
  });
});
