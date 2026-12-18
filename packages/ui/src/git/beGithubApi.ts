import { platform } from '../platform';
import { useAuthStore } from '../stores/authStore';
import { authedFetch } from '../lib/authedFetch';
import { useServerStore } from '../stores/serverStore';
import { GithubApiError } from './githubApi';

/**
 * Browser → BE GitHub transport for everything that acts on the USER's own
 * GitHub identity (connect, browse their installations/repos, create a repo,
 * authorize a repo for a project).
 *
 * These deliberately do NOT go through the workspace server (`githubApi.ts`'s
 * `githubCall`). A workspace machine is a process owned by that workspace's
 * owner and holds its connected members' workspace-session tokens; if it
 * proxied these calls it could act as any connected member on GitHub. So the
 * browser talks to the BE directly, at `/api/servers/:serverId/github/*`, with
 * the member's OWN RunHQ session — which the workspace never sees. The BE
 * rejects a workspace session token on this surface (`userGithubAuth`).
 *
 * `serverId` is the current cloud workspace id (`serverStore.currentServerId`),
 * NOT the workspace's server URL that `githubServerKey()` returns.
 */
function ctx(): { apiUrl: string; serverId: string } | null {
  const serverId = useServerStore.getState().currentServerId;
  const token = useAuthStore.getState().token;
  if (!serverId || !token) return null;
  return { apiUrl: platform().env.apiUrl, serverId };
}

async function beCall<T>(method: string, suffix: string, body?: unknown): Promise<T | null> {
  const c = ctx();
  if (!c) return null;
  // authedFetch attaches the user's cloud Bearer and refreshes it on 401.
  const res = await authedFetch(`${c.apiUrl}/api/servers/${encodeURIComponent(c.serverId)}/github${suffix}`, {
    method,
    ...(body !== undefined
      ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : {}),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new GithubApiError(
      data?.error ?? `Request failed: ${res.status}`,
      res.status,
      typeof data?.code === 'string' ? data.code : undefined,
      data?.details,
    );
  }
  const data = await res.json().catch(() => ({}));
  return (data ?? null) as T | null;
}

export interface BeInstallation {
  installationId: number;
  accountLogin: string;
  accountType?: string;
  repositorySelection?: string | null;
  canCreateRepo?: boolean;
}
export interface BeRepo {
  name: string; full_name: string; owner: string; clone_url: string; default_branch: string; private: boolean; canPush?: boolean;
}

// ── Legacy (installation-shared) model ─────────────────────────────────────
export const beFetchInstallUrl = () =>
  beCall<{ url: string }>('POST', `/install-url`, {}).then((d) => d?.url ?? null);
export const beFetchInstallations = () =>
  beCall<{ installations: BeInstallation[] }>('GET', `/installations`).then((d) => d?.installations ?? []);
export const beFetchUserInstallations = () =>
  beCall<{ installations: BeInstallation[] }>('GET', `/user-installations`).then((d) => d?.installations ?? []);
export const beAssociateInstallation = (installationId: number) =>
  beCall<{ ok: boolean }>('POST', `/installations/${installationId}/associate`, {}).then((d) => !!d?.ok);
export const beFetchRepos = (installationId: number) =>
  beCall<{ repos: BeRepo[] }>('GET', `/installations/${installationId}/repos`).then((d) => d?.repos ?? []);

// ── Per-user (own GitHub token) model ──────────────────────────────────────
export interface BeConnectionStatus { connected: boolean; login: string | null; enabled: boolean }
/**
 * {enabled:false} when per-user OAuth is off at the BE (a 404 on
 * me/connection) — and when there is no BE context at all (no session or no
 * current workspace): nothing could be connected with, so callers must not
 * offer a connect flow that can only dead-end.
 */
export const beFetchConnection = async (): Promise<BeConnectionStatus> => {
  if (!ctx()) return { connected: false, login: null, enabled: false };
  try {
    const d = await beCall<{ connected: boolean; login: string | null }>('GET', `/me/connection`);
    return { connected: !!d?.connected, login: d?.login ?? null, enabled: true };
  } catch (err) {
    if (err instanceof GithubApiError && err.status === 404) return { connected: false, login: null, enabled: false };
    throw err;
  }
};
/**
 * A github.com authorize URL for the user to connect their GitHub. This one
 * hits the BE's global connect route (no serverId in the path) with the user's
 * own session — the identity is carried through GitHub in a signed state.
 */
export const beFetchConnectUrl = async (returnTo: string): Promise<string | null> => {
  const serverId = useServerStore.getState().currentServerId;
  const token = useAuthStore.getState().token;
  if (!token) return null;
  // serverId isn't part of this route, but a connect only makes sense with a
  // workspace selected (the picker that drives it always has one).
  void serverId;
  const res = await authedFetch(`${platform().env.apiUrl}/api/github/connect?returnTo=${encodeURIComponent(returnTo)}`);
  if (!res.ok) throw new GithubApiError(`Request failed: ${res.status}`, res.status);
  return (await res.json().catch(() => ({})))?.url ?? null;
};
export const beFetchMyInstallations = () =>
  beCall<{ connected: boolean; installations: BeInstallation[] }>('GET', `/me/installations`).then((d) => d?.installations ?? []);
export const beFetchMyRepos = (installationId: number) =>
  beCall<{ repos: BeRepo[] }>('GET', `/me/installations/${installationId}/repos`).then((d) => d?.repos ?? []);
export const beCreateMyRepo = (installationId: number, input: { name: string; private: boolean; autoInit?: boolean }) =>
  beCall<{ repo: BeRepo }>('POST', `/me/installations/${installationId}/repos`, input).then((d) => d?.repo ?? null);
export const beDisconnect = () =>
  beCall<{ ok: boolean }>('POST', `/me/disconnect`, {}).then((d) => !!d?.ok);
/**
 * Authorize a repo for a project — the member's own act of consent, from their
 * own session. Creates the grant the workspace's git-token broker and link
 * flow require, associates the installation, and returns the repo. The
 * workspace can then link it (it resolves the repo again by the same grant),
 * but it could never have created this authorization itself.
 */
export const beAuthorizeRepo = (projectId: string, installationId: number, owner: string, repo: string) =>
  beCall<{ ok: boolean; repo: BeRepo }>('POST', `/me/authorize-repo`, { projectId, installationId, owner, repo });

