import { describe, it, expect, vi } from 'vitest';
import { createLinkableGithubRepo } from './createGithubRepo';

const CREATED = { name: 'app', full_name: 'octo/app', owner: 'octo', clone_url: 'https://github.com/octo/app.git', default_branch: 'main', private: true };

function api(overrides: Partial<Parameters<typeof createLinkableGithubRepo>[0]> = {}) {
  return {
    createMyRepo: vi.fn().mockResolvedValue(CREATED),
    fetchMyRepos: vi.fn().mockResolvedValue([CREATED]),
    ...overrides,
  };
}

describe('createLinkableGithubRepo', () => {
  it('creates the repo in the chosen account and resolves it from the installation\'s repo list', async () => {
    const a = api();
    const repo = await createLinkableGithubRepo(a, { installationId: 5, name: 'app', private: true });
    expect(a.createMyRepo).toHaveBeenCalledWith(5, { name: 'app', private: true });
    expect(a.fetchMyRepos).toHaveBeenCalledWith(5);
    expect(repo).toEqual({
      installationId: 5,
      owner: 'octo',
      repo: 'app',
      cloneUrl: 'https://github.com/octo/app.git',
      defaultBranch: 'main',
    });
  });

  it('throws when the API returns nothing for the create call', async () => {
    const a = api({ createMyRepo: vi.fn().mockResolvedValue(null) });
    await expect(createLinkableGithubRepo(a, { installationId: 5, name: 'app', private: true }))
      .rejects.toThrow('Could not create the repository');
    expect(a.fetchMyRepos).not.toHaveBeenCalled();
  });

  // The link step resolves the clone URL from the installation's repo list, so
  // a repo GitHub made but didn't share with the App would fail there with a
  // confusing "not found". Fail here instead, saying exactly what happened.
  it('says the repo exists but is not shared with the App when it is missing from the list', async () => {
    const a = api({ fetchMyRepos: vi.fn().mockResolvedValue([]) });
    await expect(createLinkableGithubRepo(a, { installationId: 5, name: 'app', private: true }))
      .rejects.toThrow(/octo\/app was created on GitHub.*isn't shared with the RunHQ app/);
  });
});
