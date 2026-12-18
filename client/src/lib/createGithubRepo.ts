import type { GithubRepo } from '../api/githubApi';
import type { NewGithubRepoDraft, NewProjectGithubRepo } from './createProjectWithRepo';

export interface CreateGithubRepoApi {
  createMyRepo: (installationId: number, input: { name: string; private: boolean; autoInit?: boolean }) => Promise<GithubRepo | null>;
  fetchMyRepos: (installationId: number) => Promise<GithubRepo[]>;
}

/**
 * Create a repository on GitHub, then re-read the installation's repo list —
 * the SAME list the link step resolves the clone URL from — and only return
 * the repo once it appears there. Creating via the App normally makes GitHub
 * share the new repo with that installation automatically, but this never
 * assumes it: a repo the App can't see would fail at link time with a
 * confusing "not found in this installation", and telling the user it failed
 * outright would send them off creating a duplicate. The repo EXISTS — say so.
 */
export async function createLinkableGithubRepo(
  api: CreateGithubRepoApi,
  draft: NewGithubRepoDraft,
): Promise<NewProjectGithubRepo> {
  const { installationId, ...input } = draft;
  const created = await api.createMyRepo(installationId, input);
  if (!created) throw new Error('Could not create the repository');
  const visible = (await api.fetchMyRepos(draft.installationId)).find((r) => r.full_name === created.full_name);
  if (!visible) {
    throw new Error(
      `${created.full_name} was created on GitHub, but it isn't shared with the RunHQ app yet, so it can't be linked. `
      + `Add it at https://github.com/settings/installations/${draft.installationId}, then link it as an existing repository.`,
    );
  }
  return {
    installationId: draft.installationId,
    owner: visible.owner,
    repo: visible.name,
    cloneUrl: visible.clone_url,
    defaultBranch: visible.default_branch,
  };
}
