/**
 * Root-cause regression — "added a browser tab in Project Settings → Tabs, it
 * said 'Changes saved!', but the tab never appeared".
 *
 * Evidence from the live workspace: the project row was NEVER updated and the
 * server log had ZERO PATCH/tanks requests, yet the UI reported success. The
 * defect is entirely in `projectStore.updateProject`:
 *
 *   - it SWALLOWED a null result (`if (project) {…}` with no else), and
 *   - it CAUGHT-and-swallowed thrown errors (`catch { console.error }`),
 *
 * so the promise ALWAYS resolved successfully — `ProjectSettingsPage.handleSave`
 * then unconditionally showed "Changes saved!" even though nothing persisted.
 *
 * Contract: a save that did not return a persisted project MUST reject, so the
 * caller surfaces an error instead of a false success (no silent data loss).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Project } from '@runhq/server-protocol';
import { useProjectStore } from './projectStore';

const PROJECT: Project = {
  id: 'proj_x', serverId: 'srv', name: 'My Project', icon: null, color: null,
  startingFolder: '/app/data/home', tabs: [{ id: 'folder', type: 'folder' }],
  sortOrder: 0, createdAt: 0, updatedAt: 0,
};

const installServer = (update: (id: string, u: Partial<Project>) => Promise<unknown>) => {
  (globalThis as any).window = (globalThis as any).window ?? {};
  (globalThis as any).window.server = { projects: { update } };
};

describe('projectStore.updateProject — never reports false success', () => {
  beforeEach(() => {
    useProjectStore.getState().clearAll();
    useProjectStore.getState().hydrateProjects([PROJECT]);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as any).window.server;
  });

  it('REJECTS when the transport persists nothing (resolves null)', async () => {
    installServer(vi.fn().mockResolvedValue(null));
    await expect(
      useProjectStore.getState().updateProject('proj_x', { tabs: [
        { id: 'b1', type: 'browser', name: 'Local', url: 'http://localhost:3000' },
        { id: 'folder', type: 'folder' },
      ] }),
    ).rejects.toThrow();
    // Store must be untouched — no phantom local-only update.
    expect(useProjectStore.getState().projects.get('proj_x')!.tabs).toEqual([
      { id: 'folder', type: 'folder' },
    ]);
  });

  it('REJECTS (does not swallow) when the transport throws', async () => {
    installServer(vi.fn().mockRejectedValue(new Error('Failed to update project: 503')));
    await expect(
      useProjectStore.getState().updateProject('proj_x', { name: 'X' }),
    ).rejects.toThrow(/503/);
  });

  it('resolves and updates the store on a real persisted result', async () => {
    const persisted: Project = { ...PROJECT, tabs: [
      { id: 'b1', type: 'browser', name: 'Local', url: 'http://localhost:3000' },
      { id: 'folder', type: 'folder' },
    ], updatedAt: 1 };
    installServer(vi.fn().mockResolvedValue(persisted));
    await expect(
      useProjectStore.getState().updateProject('proj_x', { tabs: persisted.tabs }),
    ).resolves.toBeUndefined();
    expect(useProjectStore.getState().projects.get('proj_x')!.tabs).toEqual(persisted.tabs);
  });
});
