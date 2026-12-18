import { describe, it, expect, vi } from 'vitest';
import {
  createProjectMaybeLinkRepo,
  type NewProjectGithubRepo,
  type NewProjectGithubSource,
} from './createProjectWithRepo';

const REPO: NewProjectGithubRepo = {
  installationId: 5,
  owner: 'octo',
  repo: 'app',
  cloneUrl: 'https://github.com/octo/app.git',
  defaultBranch: 'main',
};
const EXISTING: NewProjectGithubSource = { kind: 'existing', ...REPO };
const CREATE: NewProjectGithubSource = { kind: 'create', installationId: 5, name: 'app', private: true };

function deps(overrides: Partial<Parameters<typeof createProjectMaybeLinkRepo>[0]> = {}) {
  return {
    createProject: vi.fn().mockResolvedValue('p1'),
    createRepo: vi.fn().mockResolvedValue(REPO),
    linkRepo: vi.fn().mockResolvedValue(undefined),
    deleteProject: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('createProjectMaybeLinkRepo', () => {
  it('creates a blank project without touching GitHub', async () => {
    const d = deps();
    const id = await createProjectMaybeLinkRepo(d, { name: 'My App', folderName: 'my-app' });
    expect(id).toBe('p1');
    expect(d.createProject).toHaveBeenCalledWith({ name: 'My App', folderName: 'my-app' });
    expect(d.createRepo).not.toHaveBeenCalled();
    expect(d.linkRepo).not.toHaveBeenCalled();
    expect(d.deleteProject).not.toHaveBeenCalled();
  });

  it('creates then links when an existing github repo is provided', async () => {
    const d = deps();
    const id = await createProjectMaybeLinkRepo(d, { name: 'App', folderName: 'app', github: EXISTING });
    expect(id).toBe('p1');
    expect(d.createRepo).not.toHaveBeenCalled();
    expect(d.linkRepo).toHaveBeenCalledWith('p1', REPO);
    expect(d.deleteProject).not.toHaveBeenCalled();
  });

  it('throws when project creation fails', async () => {
    const d = deps({ createProject: vi.fn().mockResolvedValue(null) });
    await expect(createProjectMaybeLinkRepo(d, { name: 'App', folderName: 'app' }))
      .rejects.toThrow('Failed to create project');
    expect(d.linkRepo).not.toHaveBeenCalled();
  });

  it('rolls back (deletes the project) when the clone/link fails, and rethrows', async () => {
    const d = deps({ linkRepo: vi.fn().mockRejectedValue(new Error('clone exploded')) });
    await expect(createProjectMaybeLinkRepo(d, { name: 'App', folderName: 'app', github: EXISTING }))
      .rejects.toThrow('clone exploded');
    // The rollback must pass the project's name — the server rejects a delete
    // that doesn't confirm it, which would otherwise strand the blank project.
    expect(d.deleteProject).toHaveBeenCalledWith('p1', 'App');
  });

  it('surfaces the original clone error even if the rollback delete also fails', async () => {
    const d = deps({
      linkRepo: vi.fn().mockRejectedValue(new Error('clone exploded')),
      deleteProject: vi.fn().mockRejectedValue(new Error('delete also failed')),
    });
    await expect(createProjectMaybeLinkRepo(d, { name: 'App', folderName: 'app', github: EXISTING }))
      .rejects.toThrow('clone exploded');
  });

  it('wraps non-Error link failures in an Error', async () => {
    const d = deps({ linkRepo: vi.fn().mockRejectedValue('nope') });
    await expect(createProjectMaybeLinkRepo(d, { name: 'App', folderName: 'app', github: EXISTING }))
      .rejects.toThrow('Failed to clone repository');
  });

  describe('creating a new GitHub repository with the project', () => {
    it('creates the project, then the repo, then links the repo it was given', async () => {
      const order: string[] = [];
      const d = deps({
        createProject: vi.fn(async () => { order.push('project'); return 'p1'; }),
        createRepo: vi.fn(async () => { order.push('repo'); return REPO; }),
        linkRepo: vi.fn(async () => { order.push('link'); }),
      });

      const id = await createProjectMaybeLinkRepo(d, { name: 'App', folderName: 'app', github: CREATE });

      expect(id).toBe('p1');
      expect(order).toEqual(['project', 'repo', 'link']);
      expect(d.createRepo).toHaveBeenCalledWith({ installationId: 5, name: 'app', private: true });
      expect(d.linkRepo).toHaveBeenCalledWith('p1', REPO);
      expect(d.deleteProject).not.toHaveBeenCalled();
    });

    // The project is created FIRST so a GitHub refusal (name taken, missing
    // permission) leaves nothing behind that can't be undone: a blank project
    // rolls back, a repo on GitHub does not.
    it('rolls the project back when GitHub refuses to create the repo, and shows GitHub\'s reason', async () => {
      const d = deps({ createRepo: vi.fn().mockRejectedValue(new Error('name already exists on this account')) });
      await expect(createProjectMaybeLinkRepo(d, { name: 'App', folderName: 'app', github: CREATE }))
        .rejects.toThrow('name already exists on this account');
      expect(d.linkRepo).not.toHaveBeenCalled();
      expect(d.deleteProject).toHaveBeenCalledWith('p1', 'App');
    });

    it('wraps a non-Error repo-creation failure in an Error', async () => {
      const d = deps({ createRepo: vi.fn().mockRejectedValue('nope') });
      await expect(createProjectMaybeLinkRepo(d, { name: 'App', folderName: 'app', github: CREATE }))
        .rejects.toThrow('Could not create the repository');
      expect(d.deleteProject).toHaveBeenCalledWith('p1', 'App');
    });

    // Once the repo exists on GitHub it can't be rolled back, so a failed link
    // must say the repo is there (retrying with the same name would only get a
    // "name taken" refusal) and point at importing it instead.
    it('rolls the project back when linking the new repo fails, and says the repo now exists', async () => {
      const d = deps({ linkRepo: vi.fn().mockRejectedValue(new Error('clone exploded')) });
      await expect(createProjectMaybeLinkRepo(d, { name: 'App', folderName: 'app', github: CREATE }))
        .rejects.toThrow(/octo\/app was created on GitHub.*clone exploded/);
      expect(d.deleteProject).toHaveBeenCalledWith('p1', 'App');
    });
  });
});
