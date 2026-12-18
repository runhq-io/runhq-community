import { describe, it, expect } from 'vitest';
import { quickSwitchList } from './serverSwitcher';

const mk = (id: string, updatedAt = 0) => ({ id, name: id, updatedAt });

describe('quickSwitchList', () => {
  it('pins active first then MRU then fills by updatedAt, listing every server', () => {
    const servers = [mk('a', 1), mk('b', 5), mk('c', 3), mk('d', 9), mk('e', 2), mk('f', 7), mk('g', 4)];
    const out = quickSwitchList(servers, 'c', ['b', 'a']);
    expect(out.map((s) => s.id)).toEqual(['c', 'b', 'a', 'd', 'f', 'g', 'e']);
  });

  it('falls back to updatedAt desc when no MRU and no active', () => {
    const servers = [mk('a', 1), mk('b', 5), mk('d', 9)];
    const out = quickSwitchList(servers, null, []);
    expect(out.map((s) => s.id)).toEqual(['d', 'b', 'a']);
  });

  it('does not duplicate when active is also in recents', () => {
    const servers = [mk('a', 1), mk('b', 5), mk('c', 3)];
    const out = quickSwitchList(servers, 'a', ['a', 'b']);
    expect(out.map((s) => s.id)).toEqual(['a', 'b', 'c']);
  });

  it('ignores recent/active ids that are not in the server list', () => {
    const servers = [mk('a', 1), mk('b', 5)];
    const out = quickSwitchList(servers, 'gone', ['ghost', 'b']);
    expect(out.map((s) => s.id)).toEqual(['b', 'a']);
  });
});
