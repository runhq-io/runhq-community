import { describe, it, expect, vi } from 'vitest';
import type { BaseBranchSyncResult } from '@runhq/server-protocol';
import { projectsForRepo, reconcileBaseBranches, reconcileAllLinkedBases, type LinkedProject } from './baseBranchReconcile.js';

const link = (id: string, owner: string, repo: string, base: string | null, override?: string | null): LinkedProject => ({
  id,
  baseBranch: override ?? base,
  github: { defaultBranch: base, repoOwner: owner, repoName: repo },
});

describe('projectsForRepo', () => {
  it('matches the repository case-insensitively and ignores unlinked projects', () => {
    const projects: LinkedProject[] = [
      link('p_main', 'Acme', 'App', 'main'),
      link('p_other', 'acme', 'other', 'main'),
      { id: 'p_unlinked', baseBranch: 'main', github: null },
    ];
    expect(projectsForRepo(projects, { owner: 'acme', repo: 'app' }).map((p) => p.id)).toEqual(['p_main']);
  });
});

function setup(projects: LinkedProject[], sync?: (projectId: string, base: string) => Promise<BaseBranchSyncResult>) {
  const emit = vi.fn();
  const syncBaseAfterMerge = vi.fn(sync ?? (async (): Promise<BaseBranchSyncResult> => ({ baseBranch: 'main', outcome: 'fast_forwarded' })));
  return {
    emit,
    syncBaseAfterMerge,
    deps: {
      projectService: { list: () => projects },
      projectRepoService: { syncBaseAfterMerge },
      eventBus: { emit } as any,
    },
  };
}

describe('reconcileBaseBranches', () => {
  it("syncs every project linked to the repo on its OWN base, then invalidates its branch statuses", async () => {
    const { deps, emit, syncBaseAfterMerge } = setup([
      link('p_main', 'acme', 'app', 'main'),
      link('p_release', 'acme', 'app', 'main', 'release'),
      link('p_other', 'acme', 'other', 'main'),
    ]);

    await reconcileBaseBranches({ ...deps, serverId: 'srv', repo: { owner: 'acme', repo: 'app' }, trigger: 'pr_merged', why: 'PR #4' });

    expect(syncBaseAfterMerge.mock.calls).toEqual([['p_main', 'main'], ['p_release', 'release']]);
    expect(emit).toHaveBeenCalledWith('branch-status:invalidated', { projectId: 'p_main', branches: null });
    expect(emit).toHaveBeenCalledWith('branch-status:invalidated', { projectId: 'p_release', branches: null });
    expect(emit).not.toHaveBeenCalledWith('branch-status:invalidated', expect.objectContaining({ projectId: 'p_other' }));
  });

  it('with `onlyBase`, touches just the projects whose base IS the pushed branch', async () => {
    // A push to `release` is a non-event for a project based on `main` — its
    // checkout has nothing to fast-forward and its branch statuses did not move.
    const { deps, emit, syncBaseAfterMerge } = setup([
      link('p_main', 'acme', 'app', 'main'),
      link('p_release', 'acme', 'app', 'main', 'release'),
    ]);

    await reconcileBaseBranches({ ...deps, serverId: 'srv', repo: { owner: 'acme', repo: 'app' }, onlyBase: 'release', trigger: 'push', why: 'push' });

    expect(syncBaseAfterMerge.mock.calls).toEqual([['p_release', 'release']]);
    expect(emit).toHaveBeenCalledWith('branch-status:invalidated', { projectId: 'p_release', branches: null });
    expect(emit).not.toHaveBeenCalledWith('branch-status:invalidated', expect.objectContaining({ projectId: 'p_main' }));
  });

  it('broadcasts the sync result to viewers as base-branch:synced, tagged with what moved the base', async () => {
    const { deps, emit } = setup([link('p_main', 'acme', 'app', 'main')]);

    await reconcileBaseBranches({ ...deps, serverId: 'srv', repo: { owner: 'acme', repo: 'app' }, trigger: 'push', why: 'push' });

    expect(emit).toHaveBeenCalledWith('base-branch:synced', {
      projectId: 'p_main',
      trigger: 'push',
      sync: { baseBranch: 'main', outcome: 'fast_forwarded' },
      // A push names no branch whose job could take the fix.
      branch: null,
    });
  });

  it('carries the merged PR\'s head branch on the broadcast, so a viewer can hand the fix to its job', async () => {
    const { deps, emit } = setup([link('p_main', 'acme', 'app', 'main')]);

    await reconcileBaseBranches({
      ...deps, serverId: 'srv', repo: { owner: 'acme', repo: 'app' }, trigger: 'pr_merged', why: 'merged PR #4', branch: 'ticket-4',
    });

    expect(emit).toHaveBeenCalledWith('base-branch:synced', expect.objectContaining({ projectId: 'p_main', branch: 'ticket-4' }));
  });

  it('a push that lands while THIS workspace is merging a PR into that base is that merge: the broadcast names its head branch', async () => {
    // GitHub's push webhook for the merge commit regularly reaches the
    // workspace before the merge's own response does. Unattributed, the
    // failure would pop over whatever job the viewer is looking at and hand
    // the fix to it; the merge in flight says whose it is.
    const { deps, emit } = setup([link('p_main', 'acme', 'app', 'main')], async () => ({ baseBranch: 'main', outcome: 'dirty', blockedPaths: ['README.md'] }));
    const prMergeRegistry = { listForProject: (projectId: string) => (projectId === 'p_main' ? [{ headRef: 'ticket-a', startedAt: 1_000 }] : []) };

    await reconcileBaseBranches({ ...deps, prMergeRegistry, serverId: 'srv', repo: { owner: 'acme', repo: 'app' }, onlyBase: 'main', trigger: 'push', why: 'push' });

    expect(emit).toHaveBeenCalledWith('base-branch:synced', expect.objectContaining({ projectId: 'p_main', trigger: 'pr_merged', branch: 'ticket-a' }));
  });

  it('a push while TWO merges are in flight is the one that started first — never an owner-less failure shown over any job', async () => {
    // Regression: Merge on job A, switch to job B and merge it
    // too; A's merge is still in its post-merge sync when B's claim lands. The
    // push webhook then saw two in-flight merges, named NEITHER, and the
    // owner-less failure was raised over whatever job was on screen (B) — whose
    // "Sync in a job" then wrote the work order into B. The local base has been
    // stuck since the FIRST of them landed; that merge owns the failure, and
    // every later report of it (the store folds them) keeps that owner.
    const { deps, emit } = setup([link('p_main', 'acme', 'app', 'main')], async () => ({ baseBranch: 'main', outcome: 'dirty', blockedPaths: ['README.md'] }));
    const two = { listForProject: () => [{ headRef: 'ticket-b', startedAt: 2_000 }, { headRef: 'ticket-a', startedAt: 1_000 }] };
    await reconcileBaseBranches({ ...deps, prMergeRegistry: two, serverId: 'srv', repo: { owner: 'acme', repo: 'app' }, onlyBase: 'main', trigger: 'push', why: 'push' });
    expect(emit).toHaveBeenCalledWith('base-branch:synced', expect.objectContaining({ trigger: 'pr_merged', branch: 'ticket-a' }));

    // The first merge's head could not be vouched for: it still owns the
    // failure, so the later merge is NOT named in its place.
    emit.mockClear();
    const firstUnvouched = { listForProject: () => [{ headRef: null, startedAt: 1_000 }, { headRef: 'ticket-b', startedAt: 2_000 }] };
    await reconcileBaseBranches({ ...deps, prMergeRegistry: firstUnvouched, serverId: 'srv', repo: { owner: 'acme', repo: 'app' }, onlyBase: 'main', trigger: 'push', why: 'push' });
    expect(emit).toHaveBeenCalledWith('base-branch:synced', expect.objectContaining({ trigger: 'push', branch: null }));
  });

  it('a push while NO merge is in flight for the project stays a push', async () => {
    const { deps, emit } = setup([link('p_main', 'acme', 'app', 'main')]);
    const none = { listForProject: () => [] };
    await reconcileBaseBranches({ ...deps, prMergeRegistry: none, serverId: 'srv', repo: { owner: 'acme', repo: 'app' }, onlyBase: 'main', trigger: 'push', why: 'push' });
    expect(emit).toHaveBeenCalledWith('base-branch:synced', expect.objectContaining({ trigger: 'push', branch: null }));

    // An in-flight merge whose head the executor could not vouch for names nothing.
    emit.mockClear();
    const unvouched = { listForProject: () => [{ headRef: null, startedAt: 1_000 }] };
    await reconcileBaseBranches({ ...deps, prMergeRegistry: unvouched, serverId: 'srv', repo: { owner: 'acme', repo: 'app' }, onlyBase: 'main', trigger: 'push', why: 'push' });
    expect(emit).toHaveBeenCalledWith('base-branch:synced', expect.objectContaining({ trigger: 'push', branch: null }));
  });

  it('a merge in flight for ANOTHER project of the same repo does not claim this project\'s push', async () => {
    const { deps, emit } = setup([link('p_main', 'acme', 'app', 'main'), link('p_two', 'acme', 'app', 'main')]);
    const prMergeRegistry = { listForProject: (projectId: string) => (projectId === 'p_two' ? [{ headRef: 'ticket-z', startedAt: 1_000 }] : []) };
    await reconcileBaseBranches({ ...deps, prMergeRegistry, serverId: 'srv', repo: { owner: 'acme', repo: 'app' }, onlyBase: 'main', trigger: 'push', why: 'push' });
    expect(emit).toHaveBeenCalledWith('base-branch:synced', expect.objectContaining({ projectId: 'p_main', trigger: 'push', branch: null }));
    expect(emit).toHaveBeenCalledWith('base-branch:synced', expect.objectContaining({ projectId: 'p_two', trigger: 'pr_merged', branch: 'ticket-z' }));
  });

  it('drops a branch name that is not a ref before it reaches every viewer', async () => {
    const { deps, emit } = setup([link('p_main', 'acme', 'app', 'main')]);

    await reconcileBaseBranches({
      ...deps, serverId: 'srv', repo: { owner: 'acme', repo: 'app' }, trigger: 'pr_merged', why: 'merged PR #4', branch: 'not a ref; rm -rf',
    });

    expect(emit).toHaveBeenCalledWith('base-branch:synced', expect.objectContaining({ projectId: 'p_main', branch: null }));
  });

  it('does NOT invalidate branch statuses when the fetch itself failed (stale refs prove nothing)', async () => {
    const { deps, emit } = setup(
      [link('p_main', 'acme', 'app', 'main')],
      async () => ({ baseBranch: 'main', outcome: 'fetch_failed' }),
    );

    await reconcileBaseBranches({ ...deps, serverId: 'srv', repo: { owner: 'acme', repo: 'app' }, trigger: 'push', why: 'push' });

    expect(emit).not.toHaveBeenCalledWith('branch-status:invalidated', expect.anything());
    // ...but the viewer still hears that the sync did not land.
    expect(emit).toHaveBeenCalledWith('base-branch:synced', expect.objectContaining({
      projectId: 'p_main',
      sync: { baseBranch: 'main', outcome: 'fetch_failed' },
    }));
  });

  it('a refused fast-forward (dirty checkout) still fetched, so branch statuses ARE invalidated', async () => {
    const { deps, emit } = setup(
      [link('p_main', 'acme', 'app', 'main')],
      async () => ({ baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] }),
    );

    await reconcileBaseBranches({ ...deps, serverId: 'srv', repo: { owner: 'acme', repo: 'app' }, trigger: 'push', why: 'push' });

    expect(emit).toHaveBeenCalledWith('branch-status:invalidated', { projectId: 'p_main', branches: null });
    expect(emit).toHaveBeenCalledWith('base-branch:synced', expect.objectContaining({
      sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] },
    }));
  });

  it('one project throwing does not stop the others, and emits nothing for the failed one', async () => {
    const { deps, emit, syncBaseAfterMerge } = setup(
      [link('p_boom', 'acme', 'app', 'main'), link('p_ok', 'acme', 'app', 'main')],
      async (projectId) => {
        if (projectId === 'p_boom') throw new Error('git exploded');
        return { baseBranch: 'main', outcome: 'fast_forwarded' };
      },
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await reconcileBaseBranches({ ...deps, serverId: 'srv', repo: { owner: 'acme', repo: 'app' }, trigger: 'push', why: 'push' });

    expect(syncBaseAfterMerge).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenCalledWith('branch-status:invalidated', { projectId: 'p_ok', branches: null });
    expect(emit).not.toHaveBeenCalledWith('base-branch:synced', expect.objectContaining({ projectId: 'p_boom' }));
    warn.mockRestore();
  });

  it('skips a project whose base branch name is not a safe git ref', async () => {
    const { deps, syncBaseAfterMerge } = setup([link('p_bad', 'acme', 'app', 'main', 'main; rm -rf /')]);

    await reconcileBaseBranches({ ...deps, serverId: 'srv', repo: { owner: 'acme', repo: 'app' }, trigger: 'push', why: 'push' });

    expect(syncBaseAfterMerge).not.toHaveBeenCalled();
  });

  it('skips a project with no resolvable base at all', async () => {
    const { deps, syncBaseAfterMerge } = setup([link('p_nobase', 'acme', 'app', null)]);

    await reconcileBaseBranches({ ...deps, serverId: 'srv', repo: { owner: 'acme', repo: 'app' }, trigger: 'push', why: 'push' });

    expect(syncBaseAfterMerge).not.toHaveBeenCalled();
  });
});

describe('reconcileAllLinkedBases (boot)', () => {
  it('catches up every GitHub-linked project on its own base and skips the unlinked ones', async () => {
    // A sleeping workspace is not told about pushes (the request would wake it),
    // so on boot it fast-forwards everything it is linked to.
    const { deps, emit, syncBaseAfterMerge } = setup([
      link('p_main', 'acme', 'app', 'main'),
      link('p_release', 'acme', 'other', 'main', 'release'),
      { id: 'p_unlinked', baseBranch: 'main', github: null },
    ]);

    await reconcileAllLinkedBases({ ...deps, serverId: 'srv', trigger: 'boot', why: 'boot' });

    expect(syncBaseAfterMerge.mock.calls).toEqual([['p_main', 'main'], ['p_release', 'release']]);
    expect(emit).toHaveBeenCalledWith('base-branch:synced', expect.objectContaining({ projectId: 'p_main', trigger: 'boot' }));
    expect(emit).toHaveBeenCalledWith('base-branch:synced', expect.objectContaining({ projectId: 'p_release', trigger: 'boot' }));
  });

  it('is a no-op for a workspace with nothing linked', async () => {
    const { deps, syncBaseAfterMerge } = setup([{ id: 'p_unlinked', baseBranch: 'main', github: null }]);
    await reconcileAllLinkedBases({ ...deps, serverId: 'srv', trigger: 'boot', why: 'boot' });
    expect(syncBaseAfterMerge).not.toHaveBeenCalled();
  });
});
