import { describe, it, expect, vi } from 'vitest';
import { ProjectRepoService } from './ProjectRepoService.js';

function makeService(projectRows: Record<string, any> = {}) {
  const clearGithubLink = vi.fn();
  const setGithubLink = vi.fn();
  const projects = {
    get: (id: string) => ({ startingFolder: `/tmp/${id}`, name: `Name ${id}`, ...(projectRows[id] ?? {}) }),
  };
  const cloud = {
    syncProjectRepo: vi.fn(async () => {}),
    removeProjectRepo: vi.fn(async () => {}),
    tokenFor: vi.fn(async () => ({ token: 't', expiresAt: null })),
  };
  const svc = new ProjectRepoService(projects as any, { setGithubLink, clearGithubLink } as any, cloud as any);
  return { svc, cloud, clearGithubLink };
}

describe('ProjectRepoService — cloud mirror sync', () => {
  it('unlink clears the local link and removes the cloud mirror', async () => {
    const { svc, cloud, clearGithubLink } = makeService();
    await svc.unlink('p1');
    expect(clearGithubLink).toHaveBeenCalledWith('p1');
    expect(cloud.removeProjectRepo).toHaveBeenCalledWith('p1');
  });

  it('backfillCloudLinks upserts only projects that have a complete github link', async () => {
    const { svc, cloud } = makeService();
    await svc.backfillCloudLinks([
      { id: 'p1', name: 'Web', github: { installationId: 5, repoOwner: 'octo', repoName: 'web' } },
      { id: 'p2', name: 'NoLink', github: null },
      { id: 'p3', name: 'Partial', github: { installationId: 7, repoOwner: 'octo' } as any },
    ]);
    expect(cloud.syncProjectRepo).toHaveBeenCalledTimes(1);
    expect(cloud.syncProjectRepo).toHaveBeenCalledWith({
      projectId: 'p1', installationId: 5, owner: 'octo', repo: 'web', projectName: 'Web', baseBranchOverride: null,
    });
  });

  it('backfill carries each project\'s base-branch override up to the mirror', async () => {
    const { svc, cloud } = makeService();
    await svc.backfillCloudLinks([
      { id: 'p1', name: 'Web', baseBranchOverride: 'main', github: { installationId: 5, repoOwner: 'octo', repoName: 'web' } },
    ]);
    expect(cloud.syncProjectRepo).toHaveBeenCalledWith(expect.objectContaining({ baseBranchOverride: 'main' }));
  });

  it('backfill tolerates a cloud failure for one project', async () => {
    const { svc, cloud } = makeService();
    cloud.syncProjectRepo.mockRejectedValueOnce(new Error('boom'));
    await expect(
      svc.backfillCloudLinks([
        { id: 'p1', name: 'A', github: { installationId: 1, repoOwner: 'o', repoName: 'a' } },
        { id: 'p2', name: 'B', github: { installationId: 2, repoOwner: 'o', repoName: 'b' } },
      ]),
    ).resolves.toBeUndefined();
    expect(cloud.syncProjectRepo).toHaveBeenCalledTimes(2);
  });
});

describe('ProjectRepoService — resyncCloudLink', () => {
  // The cloud is what opens pull requests, off a GitHub push webhook that only
  // names the repository's own default branch. When the user changes a project's
  // base branch the mirror must be re-pushed, or the cloud keeps opening PRs
  // against the old base until the next boot backfill.
  it('re-pushes the link with the project\'s current base-branch override', async () => {
    const { svc, cloud } = makeService({
      p1: { baseBranchOverride: 'main', github: { installationId: 5, repoOwner: 'octo', repoName: 'web' } },
    });
    await svc.resyncCloudLink('p1');
    expect(cloud.syncProjectRepo).toHaveBeenCalledWith({
      projectId: 'p1', installationId: 5, owner: 'octo', repo: 'web', projectName: 'Name p1', baseBranchOverride: 'main',
    });
  });

  it('sends null when the override was cleared back to "follow the GitHub default"', async () => {
    const { svc, cloud } = makeService({
      p1: { baseBranchOverride: null, github: { installationId: 5, repoOwner: 'octo', repoName: 'web' } },
    });
    await svc.resyncCloudLink('p1');
    expect(cloud.syncProjectRepo).toHaveBeenCalledWith(expect.objectContaining({ baseBranchOverride: null }));
  });

  // The PATCH that saves the setting returns 200 without awaiting this, so a
  // transient cloud blip would otherwise leave the cloud opening PRs against the
  // OLD base until the next settings edit or workspace reboot — i.e. the reported
  // bug, silently back. Retry the transient case before falling back to that.
  it('retries a transient cloud failure', async () => {
    const { svc, cloud } = makeService({
      p1: { baseBranchOverride: 'main', github: { installationId: 5, repoOwner: 'octo', repoName: 'web' } },
    });
    cloud.syncProjectRepo
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce(undefined);
    await svc.resyncCloudLink('p1');
    expect(cloud.syncProjectRepo).toHaveBeenCalledTimes(2);
  });

  it('gives up after a bounded number of attempts rather than retrying forever', async () => {
    const { svc, cloud } = makeService({
      p1: { baseBranchOverride: 'main', github: { installationId: 5, repoOwner: 'octo', repoName: 'web' } },
    });
    cloud.syncProjectRepo.mockRejectedValue(new Error('cloud down'));
    await expect(svc.resyncCloudLink('p1')).resolves.toBeUndefined();
    expect(cloud.syncProjectRepo).toHaveBeenCalledTimes(3);
  });

  // The retry must re-read the link each attempt. A relink landing during the
  // backoff would otherwise have the retry write the OLD repo over the new one's
  // mirror row — a stale write that outlives the thing it was retrying for.
  it('re-reads the project link on each attempt and never writes a superseded one', async () => {
    const rows: Record<string, any> = {
      p1: { baseBranchOverride: 'main', github: { installationId: 5, repoOwner: 'octo', repoName: 'web' } },
    };
    const { svc, cloud } = makeService(rows);
    cloud.syncProjectRepo.mockImplementationOnce(async () => {
      // The project is relinked to a different repo while attempt 1 is failing.
      rows.p1 = { baseBranchOverride: 'trunk', github: { installationId: 9, repoOwner: 'octo', repoName: 'api' } };
      throw new Error('ECONNRESET');
    });
    await svc.resyncCloudLink('p1');
    expect(cloud.syncProjectRepo).toHaveBeenLastCalledWith(
      expect.objectContaining({ installationId: 9, repo: 'api', baseBranchOverride: 'trunk' }),
    );
  });

  it('re-pushes when the link changes WHILE the successful push is in flight', async () => {
    // The PUT is a network round trip; the project can be relinked during it, so
    // a push that succeeds may already describe a superseded link by the time it
    // lands. Re-check after the write rather than trusting the pre-write read.
    const rows: Record<string, any> = {
      p1: { baseBranchOverride: 'main', github: { installationId: 5, repoOwner: 'octo', repoName: 'web' } },
    };
    const { svc, cloud } = makeService(rows);
    cloud.syncProjectRepo.mockImplementationOnce(async () => {
      rows.p1 = { baseBranchOverride: 'trunk', github: { installationId: 9, repoOwner: 'octo', repoName: 'api' } };
    });
    await svc.resyncCloudLink('p1');
    expect(cloud.syncProjectRepo).toHaveBeenCalledTimes(2);
    expect(cloud.syncProjectRepo).toHaveBeenLastCalledWith(
      expect.objectContaining({ installationId: 9, repo: 'api', baseBranchOverride: 'trunk' }),
    );
  });

  it('does not re-push when nothing changed during the write', async () => {
    const { svc, cloud } = makeService({
      p1: { baseBranchOverride: 'main', github: { installationId: 5, repoOwner: 'octo', repoName: 'web' } },
    });
    await svc.resyncCloudLink('p1');
    expect(cloud.syncProjectRepo).toHaveBeenCalledTimes(1);
  });

  it('stops retrying if the project is unlinked mid-retry (nothing left to mirror)', async () => {
    const rows: Record<string, any> = {
      p1: { baseBranchOverride: 'main', github: { installationId: 5, repoOwner: 'octo', repoName: 'web' } },
    };
    const { svc, cloud } = makeService(rows);
    cloud.syncProjectRepo.mockImplementationOnce(async () => {
      rows.p1 = { baseBranchOverride: null, github: null };
      throw new Error('ECONNRESET');
    });
    await svc.resyncCloudLink('p1');
    expect(cloud.syncProjectRepo).toHaveBeenCalledTimes(1);
  });

  it('is a no-op for a project with no GitHub link (nothing is mirrored to update)', async () => {
    const { svc, cloud } = makeService({ p1: { baseBranchOverride: 'main', github: null } });
    await svc.resyncCloudLink('p1');
    expect(cloud.syncProjectRepo).not.toHaveBeenCalled();
  });
});
