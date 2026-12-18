// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { pushRecentServer, getRecentServerIds, MAX_RECENT } from './recentServers';

describe('recentServers', () => {
  beforeEach(() => localStorage.clear());

  it('returns empty when nothing stored', () => {
    expect(getRecentServerIds()).toEqual([]);
  });

  it('moves a re-pushed id to the front (most-recent-first)', () => {
    pushRecentServer('a');
    pushRecentServer('b');
    pushRecentServer('a');
    expect(getRecentServerIds()).toEqual(['a', 'b']);
  });

  it('caps the list at MAX_RECENT, dropping the oldest', () => {
    for (let i = 0; i < MAX_RECENT + 5; i++) pushRecentServer(`s${i}`);
    const ids = getRecentServerIds();
    expect(ids.length).toBe(MAX_RECENT);
    expect(ids[0]).toBe(`s${MAX_RECENT + 4}`);
    expect(ids).not.toContain('s0');
  });

  it('ignores empty ids', () => {
    pushRecentServer('');
    expect(getRecentServerIds()).toEqual([]);
  });

  it('tolerates corrupt storage', () => {
    localStorage.setItem('runhq:recent-servers', '{not json');
    expect(getRecentServerIds()).toEqual([]);
    pushRecentServer('x');
    expect(getRecentServerIds()).toEqual(['x']);
  });
});
