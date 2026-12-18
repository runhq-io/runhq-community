import type { Project, ProjectGithubLink, GithubLinkHealth } from '@runhq/server-protocol';
import { serverBridge } from '../api/bridge';
import { workspaceConnection } from '../api/workspaceConnection';
import type { RepoConnection } from './conn';
import {
  beFetchInstallUrl, beFetchInstallations, beFetchUserInstallations, beAssociateInstallation, beFetchRepos,
  beFetchConnectUrl, beFetchConnection, beFetchMyInstallations, beFetchMyRepos, beCreateMyRepo, beDisconnect,
  beAuthorizeRepo,
} from './beGithubApi';

/**
 * GitHub REST surface of the workspace server.
 *
 * Plain module functions (no React) so they can be shared by hooks
 * ({@link useProjectGithub}), components ({@link GithubRepoPicker}) and
 * imperative flows (create-project-from-repo orchestration in Layout).
 */

/**
 * The connected workspace server's request helpers. `buildUrl`/`getHeaders`
 * carry the machine-routing pin — the `fly_instance_id` query param and the
 * `fly-force-instance-id` header — so every GitHub request lands on the SAME Fly
 * machine as the rest of the app. A workspace server can transiently have more
 * than one machine in its Fly app (e.g. a leftover machine after a rebuild or a
 * recovery); an un-pinned request round-robins across them and can be answered
 * by a stale one whose server token no longer matches the cloud API — which the
 * cloud broker then rejects as "Invalid server token", surfacing in the Git tab
 * as "Couldn't load pull requests". These are the same helpers `serverApi` and
 * {@link useProjectRepo} use for every other machine-routed call.
 */
export interface Conn {
  buildUrl: (path: string) => string;
  getHeaders: (contentType?: string) => Record<string, string>;
}
function conn(): Conn | null {
  return workspaceConnection();
}

export class GithubApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
    public details?: unknown,
  ) {
    super(message);
    this.name = 'GithubApiError';
  }
}

/**
 * `connOverride` lets callers OUTSIDE a connected-server context (the Home
 * hub's Ship Cockpit, which mints per-server sessions on demand via
 * `lib/serverSessions`) reuse this transport against an explicit server.
 * Omitted, behavior is unchanged: the connected-server singleton, or a null
 * no-op when there is no connection.
 */
export async function githubCall<T>(method: string, suffix: string, body?: unknown, connOverride?: Conn): Promise<T | null> {
  const c = connOverride ?? conn();
  if (!c) return null;
  const res = await fetch(c.buildUrl(suffix), {
    method,
    headers: c.getHeaders(body ? 'application/json' : undefined),
    ...(body ? { body: JSON.stringify(body) } : {}),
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
  const data = await res.json();
  return (data?.data ?? null) as T | null;
}

/** Identity of the connected server, used to scope per-server client state. */
export function githubServerKey(): string | null {
  return (serverBridge()?.connection as RepoConnection | undefined)?.serverUrl ?? null;
}

export interface GithubInstallation {
  installationId: number;
  accountLogin: string;
  accountType?: string;
  /**
   * Whether this GitHub account's installation grants RunHQ the
   * "Administration" repository permission — GitHub's gate on creating
   * repositories. Only per-user listings report it; absent means the server
   * couldn't say, which the picker treats as "don't offer creating a repo"
   * rather than offering an action that could only 403.
   */
  canCreateRepo?: boolean;
}
export interface GithubRepo { name: string; full_name: string; owner: string; clone_url: string; default_branch: string; private: boolean; canPush?: boolean; }

// Member-identity GitHub calls (browse installations/repos, connect, create,
// authorize) go browser → BE, NOT through the workspace server — a workspace
// process is owned by its owner and must never act on a member's GitHub. See
// beGithubApi.ts. The signatures below are unchanged so their callers (the
// repo picker, project settings) don't care where the request lands.

export const fetchInstallUrl = () => beFetchInstallUrl();
export const fetchInstallations = () => beFetchInstallations() as Promise<GithubInstallation[]>;
export const fetchUserInstallations = () => beFetchUserInstallations() as Promise<GithubInstallation[]>;
export const associateInstallation = (installationId: number) =>
  beAssociateInstallation(installationId).then((ok) => ({ ok }));
export const fetchRepos = (installationId: number) => beFetchRepos(installationId) as Promise<GithubRepo[]>;

// ── Per-user GitHub ──────────────────────────────────────────────────────────
// When per-user access is enabled at the BE, a user connects their own GitHub
// identity and browses only the installations/repos GitHub says they can access.

export interface GithubConnectionStatus { connected: boolean; login: string | null; enabled: boolean; }

/** A github.com URL for the user to authorize (connect) their GitHub account. */
export const fetchConnectUrl = (returnTo: string) => beFetchConnectUrl(returnTo);
/** Whether per-user GitHub is enabled and whether this user has connected. */
export const fetchGithubConnection = () => beFetchConnection();
/** Installations the current user can access via their own GitHub token. */
export const fetchMyInstallations = () => beFetchMyInstallations() as Promise<GithubInstallation[]>;
/** Repos the current user can access within an installation (their own token). */
export const fetchMyRepos = (installationId: number) => beFetchMyRepos(installationId) as Promise<GithubRepo[]>;
/**
 * Create a NEW repository in the selected account, as the current user. The
 * owner is decided server-side from the installation (personal account vs
 * organization), so this only carries the name and visibility. Rejections
 * arrive as {@link GithubApiError} with GitHub's own reason and a `code`
 * (`invalid_repo_name`, `repo_create_forbidden`, `repo_create_rejected`, …).
 */
export const createMyRepo = (installationId: number, input: { name: string; private: boolean; autoInit?: boolean }) =>
  beCreateMyRepo(installationId, input) as Promise<GithubRepo | null>;
/** Disconnect the current user's GitHub identity (forget the stored token). */
export const disconnectGithub = () => beDisconnect();

/**
 * Server-side, `clone`/`adopt`/`replace` all resolve the repo from the
 * installation and use GitHub's own clone_url (SSRF guard), so the client-sent
 * `cloneUrl`/`defaultBranch` are advisory only. They differ in what they do
 * with the folder's existing contents:
 *  - `clone`   — folder must be empty.
 *  - `adopt`   — folder has files, no commits: keep the files, on the repo's history.
 *  - `publish` — folder has commits, no GitHub repo: push them to this repo.
 *  - `replace` — folder has files: discard them and clone fresh (destructive).
 */
export type LinkRepoBody =
  | {
      mode: 'clone' | 'adopt' | 'publish' | 'replace';
      installationId: number;
      owner: string;
      repo: string;
      cloneUrl: string;
      defaultBranch: string;
    }
  | {
      mode: 'connect';
      installationId: number;
      owner?: string;
      repo?: string;
      cloneUrl?: string;
      defaultBranch?: string;
    };
export const fetchProjectLink = (projectId: string) =>
  githubCall<ProjectGithubLink>('GET', `/api/projects/${projectId}/github`);
/** Live health of the project's GitHub link — whether it can actually push /
 *  open PRs, not just whether a link row exists. Only meaningful when linked. */
export const fetchProjectGithubHealth = (projectId: string) =>
  githubCall<GithubLinkHealth>('GET', `/api/projects/${projectId}/github/health`);
/**
 * Link a repository to a project. The member's browser first AUTHORIZES the
 * repo for the project against the BE with their own session (per-user mode) —
 * or makes the installation available (legacy mode) — since the workspace can
 * no longer act on the member's GitHub. Only then does the workspace perform
 * the clone/connect, which resolves the now-authorized repo from the BE.
 */
export const linkProjectRepo = async (projectId: string, body: LinkRepoBody) => {
  if (body.owner && body.repo) {
    const conn = await beFetchConnection();
    if (conn.enabled) {
      await beAuthorizeRepo(projectId, body.installationId, body.owner, body.repo);
    } else {
      await beAssociateInstallation(body.installationId);
    }
  }
  return githubCall('POST', `/api/projects/${projectId}/github/link`, body);
};
export const unlinkProjectRepo = (projectId: string) =>
  githubCall('DELETE', `/api/projects/${projectId}/github/link`);
/** Toggle automatic AI audits of PRs for the linked project; returns the updated link. */
export const setProjectAutoAudit = (projectId: string, enabled: boolean) =>
  githubCall<ProjectGithubLink>('PUT', `/api/projects/${projectId}/github/auto-audit`, { enabled });
/** Toggle auto-starting the coder on a failing audit's findings; returns the updated link. */
export const setProjectAutoFix = (projectId: string, enabled: boolean) =>
  githubCall<ProjectGithubLink>('PUT', `/api/projects/${projectId}/github/auto-fix`, { enabled });
/** Toggle auto-resolving a branch's merge conflicts with its base; returns the updated link. */
export const setProjectAutoResolveConflicts = (projectId: string, enabled: boolean) =>
  githubCall<ProjectGithubLink>('PUT', `/api/projects/${projectId}/github/auto-resolve-conflicts`, { enabled });
/**
 * Set auto-merge — whether it is on, and/or whose work it may merge: team
 * members (`userIds`, workspace user ids) and app users (`appUserIds`, widget
 * user ids); any may be omitted. Turning it on with no member listed lists the
 * caller. Returns the updated link.
 */
export const setProjectAutoMerge = (projectId: string, change: { enabled?: boolean; userIds?: string[]; appUserIds?: string[] }) =>
  githubCall<ProjectGithubLink>('PUT', `/api/projects/${projectId}/github/auto-merge`, change);
/** Toggle handing a refused local base fast-forward to the merged job's coder; returns the updated link. */
export const setProjectAutoSyncBase = (projectId: string, enabled: boolean) =>
  githubCall<ProjectGithubLink>('PUT', `/api/projects/${projectId}/github/auto-sync-base`, { enabled });

/**
 * Remote (origin) branch names for the linked repo — backs the base-branch
 * override picker's option list so it only ever offers branches that actually
 * exist on GitHub. Fetched lazily by the caller (only once a link exists);
 * the PATCH below independently re-verifies whatever is picked before saving.
 *
 * Returns `null` when the remote couldn't be reached (mirrors the server's
 * `ProjectRepoService.listRemoteBranches` null-means-unknown contract) — a
 * caller that squashed this to `[]` couldn't tell "this repo genuinely has no
 * branches" from "GitHub is unreachable right now", and would mislabel a
 * stored override as missing during an outage instead of just not knowing.
 */
export const fetchRemoteBranches = (projectId: string) =>
  githubCall<string[]>('GET', `/api/projects/${projectId}/repo/remote-branches`);

/**
 * The project record itself (not the GitHub link row) — the only place
 * {@link Project.baseBranchOverride} / {@link Project.baseBranch} live.
 */
export const fetchProject = (projectId: string) =>
  githubCall<Project>('GET', `/api/tanks/${projectId}`);

/**
 * Set (or, with `null`, clear) the project's explicit base-branch override.
 * The server validates a non-null value against the remote before persisting
 * (400 with a user-facing reason on a missing/unverifiable branch) — this just
 * forwards that outcome via `GithubApiError`, same as every other mutation
 * here, so the caller can show the real reason rather than a bare status code.
 */
export const setProjectBaseBranchOverride = (projectId: string, baseBranchOverride: string | null) =>
  githubCall<Project>('PATCH', `/api/tanks/${projectId}`, { baseBranchOverride });
