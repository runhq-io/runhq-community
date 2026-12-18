// @vitest-environment jsdom
/**
 * Races around the entry seed's storage read.
 *
 * Restoring the last project makes the seed ASYNCHRONOUS: it must read the
 * remembered project through the platform storage adapter, which on the Tauri
 * desktop app is a filesystem store behind IPC. Everything the seed decides
 * from must therefore be re-read AFTER that await, and the seed must be
 * abandonable — two hazards that did not exist while the decision was a
 * synchronous localStorage peek inside ServerPage's init handler:
 *
 *   1. STALE PATHNAME — the URL captured before the await can be obsolete by
 *      the time it resolves (a back/forward, or a deep-link navigation, that
 *      lands mid-read). Seeding the old URL's project then makes the routing
 *      layer canonicalise it and REPLACE the URL the user just navigated to,
 *      destroying the deep link.
 *   2. SUPERSEDED GENERATION — the connection this seed belongs to may be torn
 *      down while the read is in flight (a second workspace switch). Selecting
 *      then pushes a project into a workspace the user has already left.
 *
 * Both are pinned below with a storage adapter whose read is released by hand.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import type { Project } from '@runhq/server-protocol';
import { useProjectStore, useConnectionStore, rememberLastProject } from '@runhq/ui';
import { seedEntryProject } from './seedEntryProject';

const SERVER = 'srv_indie';

/** Reads park here until the test releases them, so the await window is ours. */
let pendingReads: Array<() => void> = [];
const backing = new Map<string, string>();
let gateReads = false;

beforeAll(async () => {
  const { configurePlatform } = await import('@runhq/ui');
  const storage = {
    get: (k: string) =>
      new Promise<string | null>((resolve) => {
        const deliver = () => resolve(backing.get(k) ?? null);
        if (gateReads) pendingReads.push(deliver);
        else deliver();
      }),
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
    } as never);
  } catch {
    // Already configured by an earlier import in this module graph.
  }
});

const project = (id: string, name: string, sortOrder: number): Project =>
  ({
    id, serverId: SERVER, name, icon: null, color: null,
    startingFolder: '/app/data/home', tabs: [], sortOrder, createdAt: 0, updatedAt: 0,
  }) as Project;

/** Studio as reported: studio-new sorts first, arcade is the one that was open. */
const hydrateStudio = () =>
  useProjectStore.getState().hydrateProjects([
    project('p_studionew', 'studio-new', 0),
    project('p_arcade', 'arcade', 1),
  ]);

const releaseReads = async () => {
  pendingReads.forEach((r) => r());
  pendingReads = [];
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

beforeEach(() => {
  backing.clear();
  pendingReads = [];
  gateReads = false;
  useConnectionStore.setState({ serverId: SERVER });
  useProjectStore.setState({ projects: new Map(), selectedProjectId: null, projectVisits: {} });
});

describe('seedEntryProject', () => {
  it('restores the remembered project when the entry URL names none', async () => {
    hydrateStudio();
    rememberLastProject(SERVER, 'p_arcade');

    const seeded = await seedEntryProject({
      serverId: SERVER,
      getPathname: () => `/server/${SERVER}`,
      isCancelled: () => false,
    });

    expect(seeded).toBe('p_arcade');
    expect(useProjectStore.getState().selectedProjectId).toBe('p_arcade');
  });

  it('lets a project named in the URL win over the remembered one', async () => {
    hydrateStudio();
    rememberLastProject(SERVER, 'p_arcade');

    const seeded = await seedEntryProject({
      serverId: SERVER,
      getPathname: () => `/server/${SERVER}/project/p_studionew/todo`,
      isCancelled: () => false,
    });

    expect(seeded).toBe('p_studionew');
  });

  it('falls back to the first project when nothing is remembered', async () => {
    hydrateStudio();

    const seeded = await seedEntryProject({
      serverId: SERVER,
      getPathname: () => `/server/${SERVER}`,
      isCancelled: () => false,
    });

    expect(seeded).toBe('p_studionew');
  });

  it('skips a remembered project that has since been deleted', async () => {
    hydrateStudio();
    rememberLastProject(SERVER, 'p_deleted_since');

    const seeded = await seedEntryProject({
      serverId: SERVER,
      getPathname: () => `/server/${SERVER}`,
      isCancelled: () => false,
    });

    expect(seeded).toBe('p_studionew');
  });

  it('selects nothing on a workspace with no projects', async () => {
    const seeded = await seedEntryProject({
      serverId: SERVER,
      getPathname: () => `/server/${SERVER}`,
      isCancelled: () => false,
    });

    expect(seeded).toBeNull();
    expect(useProjectStore.getState().selectedProjectId).toBeNull();
  });

  it('RACE: honours a navigation that lands DURING the storage read', async () => {
    hydrateStudio();
    rememberLastProject(SERVER, 'p_arcade');
    await new Promise((r) => setTimeout(r, 0)); // let the remember write land
    gateReads = true;

    // Entry starts on the bare workspace URL...
    let pathname = `/server/${SERVER}`;
    const seeding = seedEntryProject({
      serverId: SERVER,
      getPathname: () => pathname,
      isCancelled: () => false,
    });

    // ...and a deep link arrives while the read is still in flight.
    pathname = `/server/${SERVER}/project/p_studionew/todo`;
    await releaseReads();

    // The seed must decide from the URL the user is actually on. Seeding
    // p_arcade here makes the routing layer replace the deep link with
    // arcade's persisted tab.
    expect(await seeding).toBe('p_studionew');
    expect(useProjectStore.getState().selectedProjectId).toBe('p_studionew');
  });

  it('RACE: abandons the seed when its connection generation is superseded', async () => {
    hydrateStudio();
    rememberLastProject(SERVER, 'p_arcade');
    await new Promise((r) => setTimeout(r, 0));
    gateReads = true;

    let cancelled = false;
    const seeding = seedEntryProject({
      serverId: SERVER,
      getPathname: () => `/server/${SERVER}`,
      isCancelled: () => cancelled,
    });

    // The user switches workspace again: this init generation is torn down.
    cancelled = true;
    await releaseReads();

    expect(await seeding).toBeNull();
    expect(useProjectStore.getState().selectedProjectId).toBeNull();
  });
});
