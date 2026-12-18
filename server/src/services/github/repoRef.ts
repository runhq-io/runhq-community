import type { RepoRef } from '../../edition/contracts.js';

/**
 * The `RepoRef` a project's GitHub link names — what every `GitHubCredentials`
 * call takes. The installation rides along when the link has one (a cloud link
 * made through the RunHQ GitHub App); Community links have none and need none.
 */
export function linkRepoRef(link: { installationId?: number | null; repoOwner: string; repoName: string }): RepoRef {
  return {
    owner: link.repoOwner,
    repo: link.repoName,
    ...(typeof link.installationId === 'number' ? { installationId: link.installationId } : {}),
  };
}
