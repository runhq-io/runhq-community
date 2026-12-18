/**
 * The selection must name a project the store actually holds.
 *
 * This became load-bearing when ServerPage stopped clearing the stores on a
 * RECONNECT (a network blip used to rebuild the whole workspace and lose every
 * in-progress draft — see ServerPage.reconnectKeepsWorkspace.test.tsx). The
 * clear was also, incidentally, what dropped a selection that had gone stale
 * while the socket was down. With the clear gone, the invariant has to live
 * where the snapshot lands: a hydrate that no longer carries the selected
 * project means that project was deleted — from another tab, another device —
 * and rendering the workspace against a dead id is not an option.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import type { Project } from '@runhq/server-protocol';
import { configurePlatform } from '../platform';
import { useProjectStore } from './projectStore';
import { useConnectionStore } from './connectionStore';

const SERVER_ID = 'srv_test';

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

describe('projectStore — the selection follows the snapshot', () => {
  beforeEach(() => {
    backing.clear();
    useProjectStore.getState().clearAll();
    useConnectionStore.getState().setServerId(SERVER_ID);
  });

  it('keeps a selection the new snapshot still contains', () => {
    useProjectStore.getState().hydrateProjects([project('p1', 'A'), project('p2', 'B')]);
    useProjectStore.getState().selectProject('p2');

    // The refresh a reconnect performs: same workspace, same projects.
    useProjectStore.getState().hydrateProjects([project('p1', 'A'), project('p2', 'B')]);

    expect(useProjectStore.getState().selectedProjectId).toBe('p2');
  });

  it('drops a selection the new snapshot has deleted', () => {
    useProjectStore.getState().hydrateProjects([project('p1', 'A'), project('p2', 'B')]);
    useProjectStore.getState().selectProject('p2');

    // p2 was deleted while this client was offline.
    useProjectStore.getState().hydrateProjects([project('p1', 'A')]);

    expect(useProjectStore.getState().selectedProjectId).toBeNull();
  });

  // The fetch test installs a fake `window`; never leave it behind for whatever
  // runs next in this module graph.
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  it('applies the same rule to the individual-fetch fallback', async () => {
    (globalThis as unknown as { window: { server: unknown } }).window = {
      server: { projects: { list: async () => [project('p1', 'A')] } },
    } as never;
    useProjectStore.getState().hydrateProjects([project('p1', 'A'), project('p2', 'B')]);
    useProjectStore.getState().selectProject('p2');

    await useProjectStore.getState().fetchProjects(SERVER_ID);

    expect(useProjectStore.getState().selectedProjectId).toBeNull();
  });
});
