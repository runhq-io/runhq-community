/**
 * Re-export shim. The GitHub transport moved to `@runhq/ui`
 * (`src/git/githubApi.ts`) when the mobile app grew a Git tab — see
 * `./repoApi` for the same note. This module stays as the client's import path.
 */
export {
  GithubApiError,
  githubCall,
  githubServerKey,
  fetchInstallUrl,
  fetchInstallations,
  fetchUserInstallations,
  associateInstallation,
  fetchRepos,
  fetchConnectUrl,
  fetchGithubConnection,
  fetchMyInstallations,
  fetchMyRepos,
  createMyRepo,
  disconnectGithub,
  fetchProjectLink,
  fetchProjectGithubHealth,
  linkProjectRepo,
  unlinkProjectRepo,
  setProjectAutoAudit,
  setProjectAutoFix,
  setProjectAutoResolveConflicts,
  setProjectAutoMerge,
  setProjectAutoSyncBase,
  fetchRemoteBranches,
  fetchProject,
  setProjectBaseBranchOverride,
} from '@runhq/ui';
export type { Conn, GithubInstallation, GithubRepo, GithubConnectionStatus, LinkRepoBody } from '@runhq/ui';
