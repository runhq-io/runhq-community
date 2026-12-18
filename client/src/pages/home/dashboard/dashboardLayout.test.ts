import { describe, it, expect } from 'vitest';
import type { DashboardServerVisibility, PinCatalogServer } from '@/api/homeDashboardApi';
import {
  filterCatalog,
  indexCatalog,
  isPinned,
  isServerShown,
  moveChosenServer,
  moveItem,
  reorderServers,
  samePins,
  sameVisibility,
  showAllServers,
  toggleServerChoice,
  togglePin,
  visibleServers,
} from './dashboardLayout';

const a = { serverId: 's1', projectId: 'p1' };
const b = { serverId: 's1', projectId: 'p2' };
const c = { serverId: 's2', projectId: 'p1' }; // same project id as `a`, another server

const CATALOG: PinCatalogServer[] = [
  { id: 's1', name: 'Acme', iconUrl: null, role: 'owner', projects: [{ id: 'p1', name: 'Web' }, { id: 'p2', name: 'API' }] },
  { id: 's2', name: 'Staging', iconUrl: null, role: 'member', projects: [{ id: 'p1', name: 'Web copy' }] },
];

describe('dashboardLayout — pinned projects', () => {
  it('tells projects apart by server as well as id', () => {
    expect(isPinned([a], c)).toBe(false);
    expect(togglePin([a], c)).toEqual([a, c]);
  });

  it('togglePin appends a new pin and removes an existing one, keeping the rest in order', () => {
    expect(togglePin([a, b], c)).toEqual([a, b, c]);
    expect(togglePin([a, b, c], b)).toEqual([a, c]);
  });

  it('moveItem moves one place either way and ignores moves past the ends', () => {
    expect(moveItem([a, b, c], 2, -1)).toEqual([a, c, b]);
    expect(moveItem([a, b, c], 0, 1)).toEqual([b, a, c]);
    const pins = [a, b];
    expect(moveItem(pins, 0, -1)).toBe(pins);
    expect(moveItem(pins, 1, 1)).toBe(pins);
  });

  it('samePins compares order, not just membership', () => {
    expect(samePins([a, b], [{ ...a }, { ...b }])).toBe(true);
    expect(samePins([a, b], [b, a])).toBe(false);
    expect(samePins([a], [a, b])).toBe(false);
  });

  it('indexCatalog names each pin with its project and server', () => {
    const index = indexCatalog(CATALOG);
    expect(index.get('s2\u0000p1')).toMatchObject({ projectName: 'Web copy', server: { name: 'Staging' } });
    expect(index.get('s1\u0000p1')?.projectName).toBe('Web');
  });

  it('filterCatalog keeps a matching server whole, else only its matching projects', () => {
    expect(filterCatalog(CATALOG, '  ')).toBe(CATALOG);
    expect(filterCatalog(CATALOG, 'api')).toEqual([{ ...CATALOG[0], projects: [{ id: 'p2', name: 'API' }] }]);
    expect(filterCatalog(CATALOG, 'STAG')).toEqual([CATALOG[1]]);
    expect(filterCatalog(CATALOG, 'web').map((s) => s.projects.map((p) => p.name))).toEqual([['Web'], ['Web copy']]);
    expect(filterCatalog(CATALOG, 'nothing')).toEqual([]);
  });
});

describe('dashboardLayout — which servers are shown', () => {
  const ALL: DashboardServerVisibility = { mode: 'all', serverIds: [] };
  const servers = [{ id: 's1' }, { id: 's2' }, { id: 's3' }];

  it('shows every server until the user chooses', () => {
    expect(visibleServers(servers, ALL)).toBe(servers);
  });

  it('while showing all, the stored list is an ORDER: the servers it names lead, the rest follow', () => {
    expect(visibleServers(servers, { mode: 'all', serverIds: ['s3', 's1'] })).toEqual([
      { id: 's3' },
      { id: 's1' },
      // Never named, never dragged — and still here. A server joined tomorrow
      // must appear by itself, which is the whole point of the mode.
      { id: 's2' },
    ]);
  });

  it('while showing all, a stored id that is not a server on the page only loses its slot', () => {
    expect(visibleServers(servers, { mode: 'all', serverIds: ['gone', 's2'] })).toEqual([
      { id: 's2' },
      { id: 's1' },
      { id: 's3' },
    ]);
  });

  it('shows exactly the chosen servers, in the USER\'s order', () => {
    expect(visibleServers(servers, { mode: 'chosen', serverIds: ['s3', 's1'] })).toEqual([{ id: 's3' }, { id: 's1' }]);
  });

  it('shows NO servers when the user chose none — the point of the whole change', () => {
    expect(visibleServers(servers, { mode: 'chosen', serverIds: [] })).toEqual([]);
  });

  it('skips a chosen server that is not in the list (left, deleted, filtered out)', () => {
    expect(visibleServers(servers, { mode: 'chosen', serverIds: ['s2', 'gone'] })).toEqual([{ id: 's2' }]);
  });

  const ids = servers.map((s) => s.id);

  it('unticking one while showing all keeps the OTHERS — it does not wipe the list', () => {
    expect(toggleServerChoice(ALL, 's2', ids)).toEqual({ mode: 'chosen', serverIds: ['s1', 's3'] });
  });

  it('ticking one back adds it at the end; unticking the last leaves none', () => {
    const chosen: DashboardServerVisibility = { mode: 'chosen', serverIds: ['s1', 's3'] };
    expect(toggleServerChoice(chosen, 's2', ids)).toEqual({ mode: 'chosen', serverIds: ['s1', 's3', 's2'] });
    expect(toggleServerChoice({ mode: 'chosen', serverIds: ['s1'] }, 's1', ids)).toEqual({
      mode: 'chosen',
      serverIds: [],
    });
  });

  it('showAllServers goes back to every server, including ones joined later', () => {
    expect(showAllServers({ mode: 'chosen', serverIds: ['s1'] })).toEqual({ mode: 'all', serverIds: ['s1'] });
    expect(showAllServers(ALL)).toBe(ALL);
  });

  it('isServerShown reads the tickbox: everything while "all", else the picks', () => {
    expect(isServerShown(ALL, 'whatever')).toBe(true);
    expect(isServerShown({ mode: 'chosen', serverIds: ['s1'] }, 's1')).toBe(true);
    expect(isServerShown({ mode: 'chosen', serverIds: ['s1'] }, 's2')).toBe(false);
  });

  it('moveChosenServer reorders and leaves the mode alone', () => {
    const chosen: DashboardServerVisibility = { mode: 'chosen', serverIds: ['s1', 's2'] };
    expect(moveChosenServer(chosen, 1, -1)).toEqual({ mode: 'chosen', serverIds: ['s2', 's1'] });
    expect(moveChosenServer(chosen, 0, -1)).toBe(chosen);
  });

  it('sameVisibility compares the mode and the order', () => {
    expect(sameVisibility(ALL, { mode: 'all', serverIds: [] })).toBe(true);
    expect(sameVisibility({ mode: 'all', serverIds: ['s1'] }, { mode: 'chosen', serverIds: ['s1'] })).toBe(false);
    expect(sameVisibility({ mode: 'chosen', serverIds: ['s1', 's2'] }, { mode: 'chosen', serverIds: ['s2', 's1'] })).toBe(
      false,
    );
  });
});

/**
 * Dragging a server card. The page shows the roster in pieces — "you own" and
 * "shared with you", narrowed further by the search box — so a drag only ever
 * names part of it, and it must never restate the part it could not see.
 */
describe('dashboardLayout — arranging the servers', () => {
  const roster = ['s1', 's2', 's3'];

  it('keeps the mode "all": arranging your servers is not the same as choosing which ones to show', () => {
    expect(reorderServers({ mode: 'all', serverIds: [] }, ['s3', 's1', 's2'], roster)).toEqual({
      mode: 'all',
      serverIds: ['s3', 's1', 's2'],
    });
  });

  it('keeps the mode "chosen", and a drag never widens the set', () => {
    const chosen: DashboardServerVisibility = { mode: 'chosen', serverIds: ['s1', 's3'] };
    expect(reorderServers(chosen, ['s3', 's1'], roster)).toEqual({ mode: 'chosen', serverIds: ['s3', 's1'] });
    // 's2' is not on this dashboard; naming it in a drag cannot put it there.
    expect(reorderServers(chosen, ['s2', 's1'], roster)).toEqual({ mode: 'chosen', serverIds: ['s1', 's3'] });
  });

  it('deals a PART of the roster back into the slots it already held', () => {
    // The user swapped two cards of one section; the card between them in the
    // full order belongs to the other section and must not move.
    expect(reorderServers({ mode: 'all', serverIds: [] }, ['s3', 's1'], roster)).toEqual({
      mode: 'all',
      serverIds: ['s3', 's2', 's1'],
    });
  });

  it('builds on the order already stored, with a server joined since after it', () => {
    expect(reorderServers({ mode: 'all', serverIds: ['s3', 's1'] }, ['s1', 's3'], ['s1', 's2', 's3', 's4'])).toEqual({
      mode: 'all',
      serverIds: ['s1', 's3', 's2', 's4'],
    });
  });

  it('drops a stored id the user can no longer reach — the BE refuses a save that names one', () => {
    expect(reorderServers({ mode: 'all', serverIds: ['gone', 's2'] }, ['s2', 's1'], ['s1', 's2'])).toEqual({
      mode: 'all',
      serverIds: ['s2', 's1'],
    });
  });
});
