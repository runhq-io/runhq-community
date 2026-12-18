import type { GitHubCredentialStatus } from '@runhq/server-protocol';
import { serverBridge } from '../api/bridge';
import { useWorkspaceResource, type WorkspaceResourceStatus } from '../serverAi/useWorkspaceResource';

export type GithubCredentialsBusy = 'save' | 'clear';

export interface GithubCredentialsHook {
  status: WorkspaceResourceStatus;
  credential: GitHubCredentialStatus | null;
  busy: GithubCredentialsBusy | null;
  /** GitHub's verdict on a refused token, or the server's refusal, verbatim. */
  actionError: string | null;
  /** The action `actionError` is about. */
  failedAction: GithubCredentialsBusy | null;
  reload(): Promise<void>;
  saveToken(token: string, apiBaseUrl?: string | null): Promise<boolean>;
  clearToken(): Promise<boolean>;
}

/** Settings › GitHub (Community): the credential the server talks to GitHub with. */
export function useGithubCredentials(): GithubCredentialsHook {
  const api = serverBridge()?.githubCredentials;
  const r = useWorkspaceResource<GitHubCredentialStatus, GithubCredentialsBusy>(api ? () => api.get() : null, []);
  const need = () => {
    const a = serverBridge()?.githubCredentials;
    if (!a) throw new Error('This server has no GitHub credential settings');
    return a;
  };
  const replace = (next: GitHubCredentialStatus) => next;
  return {
    status: r.status,
    credential: r.data,
    busy: r.busy,
    actionError: r.actionError,
    failedAction: r.failedAction,
    reload: r.reload,
    saveToken: (token, apiBaseUrl) =>
      r.run('save', () => need().saveToken({ token: token.trim(), ...(apiBaseUrl?.trim() ? { apiBaseUrl: apiBaseUrl.trim() } : {}) }), replace),
    clearToken: () => r.run('clear', () => need().clearToken(), replace),
  };
}
