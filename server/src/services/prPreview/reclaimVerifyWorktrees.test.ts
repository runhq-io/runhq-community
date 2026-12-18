import { describe, it, expect, vi } from 'vitest';
import { reclaimOrphanedVerifyWorktrees } from './reclaimVerifyWorktrees.js';
import { verifyKey } from './verifyPreviewCommands.js';

function managerStub(overrides: Partial<{ delete: (key: string, folder: string) => Promise<void> }> = {}) {
  const deleted: Array<{ key: string; folder: string }> = [];
  return {
    deleted,
    pathFor: (key: string) => `/worktrees/${key.replace(/[^a-z0-9]+/gi, '-')}`,
    delete: overrides.delete ?? (async (key: string, folder: string) => { deleted.push({ key, folder }); }),
  };
}

describe('reclaimOrphanedVerifyWorktrees', () => {
  it('deletes only the projects whose verify worktree survived a hard stop', async () => {
    const worktreeManager = managerStub();
    const orphanPath = worktreeManager.pathFor(verifyKey('tank_A'));

    const reclaimed = await reclaimOrphanedVerifyWorktrees({
      projects: [
        { id: 'tank_A', startingFolder: '/home/a' },
        { id: 'tank_B', startingFolder: '/home/b' },
      ],
      worktreeManager,
      exists: (p) => p === orphanPath,
    });

    expect(reclaimed).toEqual(['tank_A']);
    expect(worktreeManager.deleted).toEqual([{ key: 'preview-setup:tank_A', folder: '/home/a' }]);
  });

  it('does no git work at all when nothing is orphaned — the normal case', async () => {
    const worktreeManager = managerStub();
    const reclaimed = await reclaimOrphanedVerifyWorktrees({
      projects: [{ id: 'tank_A', startingFolder: '/home/a' }],
      worktreeManager,
      exists: () => false,
    });

    expect(reclaimed).toEqual([]);
    expect(worktreeManager.deleted).toEqual([]);
  });

  it('skips projects with no checkout to delete from', async () => {
    const worktreeManager = managerStub();
    const reclaimed = await reclaimOrphanedVerifyWorktrees({
      projects: [{ id: 'tank_A', startingFolder: null }, { id: 'tank_B' }],
      worktreeManager,
      exists: () => true,
    });

    expect(reclaimed).toEqual([]);
    expect(worktreeManager.deleted).toEqual([]);
  });

  it('keeps going — and never throws — when one project cannot be reclaimed', async () => {
    const failing = managerStub({
      delete: async (key: string) => {
        if (key === verifyKey('tank_A')) throw new Error('worktree locked');
      },
    });
    const onWarn = vi.fn();

    const reclaimed = await reclaimOrphanedVerifyWorktrees({
      projects: [
        { id: 'tank_A', startingFolder: '/home/a' },
        { id: 'tank_B', startingFolder: '/home/b' },
      ],
      worktreeManager: failing,
      exists: () => true,
      onWarn,
    });

    expect(reclaimed).toEqual(['tank_B']);
    expect(onWarn).toHaveBeenCalledOnce();
    expect(onWarn.mock.calls[0][0]).toContain('tank_A');
  });

  it('never touches a worktree that appeared after the snapshot — that one is LIVE', async () => {
    // The server is already serving while this runs. A user retrying "Set up
    // with AI" creates a worktree at exactly the path an orphan would occupy;
    // deleting it would `git worktree remove --force` under a running install.
    const worktreeManager = managerStub();
    const present = new Set([worktreeManager.pathFor(verifyKey('tank_A'))]);
    let firstDelete = true;
    const slowManager = {
      ...worktreeManager,
      delete: async (key: string, folder: string) => {
        if (firstDelete) {
          firstDelete = false;
          // a verify for tank_B starts while we are deleting tank_A's orphan
          present.add(worktreeManager.pathFor(verifyKey('tank_B')));
        }
        worktreeManager.deleted.push({ key, folder });
      },
    };

    const reclaimed = await reclaimOrphanedVerifyWorktrees({
      projects: [
        { id: 'tank_A', startingFolder: '/home/a' },
        { id: 'tank_B', startingFolder: '/home/b' },
      ],
      worktreeManager: slowManager,
      exists: (p) => present.has(p),
    });

    expect(reclaimed).toEqual(['tank_A']);
    expect(worktreeManager.deleted.map((d) => d.key)).toEqual([verifyKey('tank_A')]);
  });

  it('yields to a verify that already holds the project gate', async () => {
    const worktreeManager = managerStub();
    const reclaimed = await reclaimOrphanedVerifyWorktrees({
      projects: [{ id: 'tank_A', startingFolder: '/home/a' }],
      worktreeManager,
      exists: () => true,
      lock: async () => null, // a setup holds the gate
    });

    expect(reclaimed).toEqual([]);
    expect(worktreeManager.deleted).toEqual([]);
  });

  it('deletes under the project gate, not outside it', async () => {
    const worktreeManager = managerStub();
    const held: string[] = [];
    await reclaimOrphanedVerifyWorktrees({
      projects: [{ id: 'tank_A', startingFolder: '/home/a' }],
      worktreeManager,
      exists: () => true,
      lock: async (projectId, fn) => {
        held.push(projectId);
        const result = await fn();
        // the delete must have happened while the gate was held
        expect(worktreeManager.deleted).toHaveLength(1);
        return result;
      },
    });

    expect(held).toEqual(['tank_A']);
  });

  it('reclaims serially, never as a burst of concurrent git processes', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const worktreeManager = managerStub({
      delete: async () => {
        maxInFlight = Math.max(maxInFlight, ++inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
      },
    });

    await reclaimOrphanedVerifyWorktrees({
      projects: Array.from({ length: 6 }, (_, i) => ({ id: `tank_${i}`, startingFolder: `/home/${i}` })),
      worktreeManager,
      exists: () => true,
    });

    expect(maxInFlight).toBe(1);
  });
});
