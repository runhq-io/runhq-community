/**
 * Root-cause regression — "project picker forgets the last-opened sort when I
 * have multiple RunHQ tabs open / after a reload".
 *
 * Reproduced live (Playwright vs local stack): one page boot with
 * ZERO user clicks collapsed `runhq:project-visits:<sid>` from 3 entries to 1.
 *
 * Mechanism: ServerPage's init handler calls `selectProject(seedProjectId)`
 * synchronously right after `hydrateProjects()`. `selectProject` built the map
 * to persist from IN-MEMORY state (`{...get().projectVisits, [id]: now}`) —
 * but the async `loadProjectVisits()` hasn't resolved yet, so memory is still
 * `{}` and the write clobbers the whole stored history. The pending load then
 * restores the full map in memory, masking the damage until the NEXT boot.
 * The same stale read-modify-write also let two tabs on the same server wipe
 * each other's entries (classic lost update on a shared localStorage key).
 *
 * Contract: recording a visit must MERGE into the freshest STORED map (newest
 * timestamp wins per project), never bulk-overwrite it from possibly-stale or
 * not-yet-hydrated memory.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Project } from '@runhq/server-protocol';
import { configurePlatform } from '../platform';
import { useProjectStore } from './projectStore';
import { useConnectionStore } from './connectionStore';

const SERVER_ID = 'srv_test';
const VISITS_KEY = `runhq:project-visits:${SERVER_ID}`;

// In-memory storage faithfully mirroring the web adapter's semantics: the
// underlying read/write happens synchronously at call time, the promise
// resolves on a microtask (packages/ui/src/platform/web.ts).
const backing = new Map<string, string>();
const storage = {
  get: async (k: string) => backing.get(k) ?? null,
  set: async (k: string, v: string) => { backing.set(k, v); },
  remove: async (k: string) => { backing.delete(k); },
};
try {
  configurePlatform({
    storage,
    secureStorage: { ...storage, isSecure: true },
    env: { apiUrl: '', consoleUrl: '', isDev: true },
    navigator: { open: async () => {}, currentUrl: () => '', origin: () => '' },
    timing: { now: () => 0, scheduleFrame: () => ({ cancel: () => {} }) },
  } as any);
} catch {
  // Already configured by an earlier import in this module graph.
}

const project = (id: string, name: string): Project => ({
  id, serverId: SERVER_ID, name, icon: null, color: null,
  startingFolder: '/app/data/home', tabs: [], sortOrder: 0, createdAt: 0, updatedAt: 0,
});

const storedVisits = () => JSON.parse(backing.get(VISITS_KEY) ?? '{}') as Record<string, number>;

/** Drain pending microtasks/macrotasks so fire-and-forget persistence lands. */
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

describe('projectStore.projectVisits — visit history survives boots and other tabs', () => {
  beforeEach(() => {
    backing.clear();
    useProjectStore.getState().clearAll();
    useConnectionStore.getState().setServerId(SERVER_ID);
    vi.restoreAllMocks();
  });

  it('boot-time seed selection does NOT clobber the stored history', async () => {
    // A previous session left a 2-entry history in storage.
    backing.set(VISITS_KEY, JSON.stringify({ p1: 100, p2: 200 }));

    // Exact ServerPage init sequence: hydrate, then seed-select SYNCHRONOUSLY
    // (before the async visits load has resolved).
    useProjectStore.getState().hydrateProjects([project('p1', 'A'), project('p2', 'B'), project('p3', 'C')]);
    useProjectStore.getState().selectProject('p3');
    await flush();

    const stored = storedVisits();
    expect(stored.p1).toBe(100);
    expect(stored.p2).toBe(200);
    expect(stored.p3).toBeGreaterThan(200); // seed visit recorded on top
    // Memory converges to the same merged view.
    expect(useProjectStore.getState().projectVisits).toEqual(stored);
  });

  it('does not wipe entries another tab persisted after this tab hydrated', async () => {
    backing.set(VISITS_KEY, JSON.stringify({ p1: 100 }));
    useProjectStore.getState().hydrateProjects([project('p1', 'A'), project('p2', 'B')]);
    await flush(); // memory hydrated: { p1: 100 }

    // Another tab on the SAME server records a visit (this tab's memory is now stale).
    backing.set(VISITS_KEY, JSON.stringify({ p1: 100, other: 9999 }));

    useProjectStore.getState().selectProject('p2');
    await flush();

    const stored = storedVisits();
    expect(stored.other).toBe(9999); // the other tab's entry must survive
    expect(stored.p1).toBe(100);
    expect(stored.p2).toBeGreaterThan(0);
  });

  it('newest timestamp wins when memory and storage disagree on the same project', async () => {
    backing.set(VISITS_KEY, JSON.stringify({ p1: 100, p2: 200 }));
    useProjectStore.getState().hydrateProjects([project('p1', 'A'), project('p2', 'B')]);
    await flush();

    // Another tab bumped p1 far ahead of what this tab has in memory.
    backing.set(VISITS_KEY, JSON.stringify({ p1: 5_000_000, p2: 200 }));

    useProjectStore.getState().selectProject('p2');
    await flush();

    expect(storedVisits().p1).toBe(5_000_000);
  });

  it('selecting a project still updates the in-memory order immediately (sync optimistic bump)', () => {
    useProjectStore.getState().hydrateProjects([project('p1', 'A'), project('p2', 'B')]);
    useProjectStore.getState().selectProject('p1');
    // No flush: the picker reads memory synchronously after a click.
    expect(useProjectStore.getState().projectVisits.p1).toBeGreaterThan(0);
  });
});
