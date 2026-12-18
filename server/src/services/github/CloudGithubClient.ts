import type { GithubLinkHealth, RepoCommitDiff, RepoPullRequest } from '@runhq/server-protocol';
import type {
  GitHubCallError,
  GitHubCredentials,
  GitHubCredentialSource,
  GitHubMergeMethod,
  GitHubRepoInfo,
  RepoAccessToken,
  RepoRef,
} from '../../edition/contracts.js';
import { InstallationTokenCache, type InstallationToken } from './InstallationTokenCache.js';

/** A repository as the cloud broker describes it (`canPush`: undefined = unknown). */
export type CloudGithubRepo = GitHubRepoInfo;
/** Error thrown by CloudGithubClient carrying the BE's HTTP status + error code. */
export type CloudGithubError = GitHubCallError;

/**
 * The installation a cloud call goes through. Every repository this process
 * reaches in the cloud was linked through the RunHQ GitHub App, so a ref
 * without one is a caller's bug, reported as the 400 the broker would answer.
 */
function installationOf(ref: RepoRef): number {
  if (typeof ref.installationId === 'number' && ref.installationId > 0) return ref.installationId;
  const err = new Error(`${ref.owner}/${ref.repo} was not linked through the RunHQ GitHub App`) as GitHubCallError;
  err.status = 400;
  err.code = 'no_installation';
  throw err;
}

export interface CloudGithubClientDeps {
  cloudApiUrl: string;
  serverId: string;
  serverToken: string;
  fetch?: typeof fetch;
  /** Test seams for the installation-token cache (its clock and its settle wait). */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export type { InstallationToken } from './InstallationTokenCache.js';

/**
 * A merge is slow by nature — GitHub's round-trip plus our local base sync — but
 * it is not unbounded. Without a deadline a wedged broker holds the request, and
 * with it the pull request's registry claim, open until the process restarts.
 */
export const MERGE_TIMEOUT_MS = 60_000;
/**
 * Deadline for reading a single pull request. Named for its most important
 * caller — the post-timeout "what actually happened?" re-read, where we are
 * already late — but it bounds EVERY `getPullRequest`, including the `?pr=N`
 * deep-link fast path. One round-trip in 15s is generous for all of them.
 */
export const PULL_READ_TIMEOUT_MS = 15_000;

/**
 * Server-side client for the BE GitHub broker endpoints (X-Server-Token auth).
 *
 * Everything here acts on repositories a member has ALREADY authorized for a
 * project in this workspace (or, in the legacy installation-shared model, on
 * an associated installation). There is deliberately no user-acting call: this
 * process holds its connected members' workspace-session tokens and is owned
 * by the workspace owner, so it must never forward one as a member's identity.
 * Connecting GitHub, browsing a member's installations/repos, creating a repo
 * and authorizing a repo all go browser → BE (`/api/servers/:id/github/*`).
 */
export class CloudGithubClient implements GitHubCredentials {
  readonly gitHost = 'github.com';

  /** Minted git tokens, reused and only handed out once settled (see InstallationTokenCache). */
  private tokens: InstallationTokenCache;

  constructor(private deps: CloudGithubClientDeps) {
    this.tokens = new InstallationTokenCache({
      mint: (installationId, owner, repo) => this.mintInstallationToken(installationId, owner, repo),
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
      log: (message) => console.warn(message),
    });
  }

  private get base() {
    return `${this.deps.cloudApiUrl}/api/internal/servers/${encodeURIComponent(this.deps.serverId)}/github`;
  }
  private get fetchFn() {
    return this.deps.fetch ?? fetch;
  }
  private headers(json = false): Record<string, string> {
    return {
      'X-Server-Token': this.deps.serverToken,
      ...(json ? { 'Content-Type': 'application/json' } : {}),
    };
  }
  private async json<T>(res: Response): Promise<T> {
    if (!res.ok) {
      // Surface the BE's structured error (message + code) so callers can show
      // the specific reason (e.g. the all-repos connector-only gate) rather than
      // a bare status. Falls back to the status when the body isn't JSON.
      let detail: { error?: string; code?: string } = {};
      try { detail = (await res.json()) as { error?: string; code?: string }; } catch { /* non-JSON */ }
      const err = new Error(detail.error || `Cloud GitHub call failed: ${res.status}`) as CloudGithubError;
      err.status = res.status;
      err.code = detail.code;
      throw err;
    }
    return res.json() as Promise<T>;
  }

  /**
   * A repository this workspace has been AUTHORIZED for, as GitHub describes it
   * (clone URL, default branch, visibility). Authorization is a member's own
   * act, done from their browser against the BE — this process cannot create
   * it, and it is the only way this process ever learns anything about a
   * member's GitHub. 403 (`repo_not_authorized`) when no member authorized the
   * repo for a project here.
   */
  async getRepo(ref: RepoRef): Promise<CloudGithubRepo> {
    const res = await this.fetchFn(`${this.base}/authorized-repo`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify({ installationId: installationOf(ref), owner: ref.owner, repo: ref.repo }),
    });
    return (await this.json<{ repo: CloudGithubRepo }>(res)).repo;
  }

  /** Always the RunHQ GitHub App: the cloud has no other way to reach GitHub. */
  async currentSource(): Promise<GitHubCredentialSource> {
    return 'runhq-app';
  }

  /**
   * Remove this project's repo-token grant (cleanup on failed link / unlink).
   * Server-token authed (no user Bearer): revocation only REMOVES access, so it
   * doesn't need the member's GitHub proof — which makes cleanup reliable and
   * retryable. Idempotent; a no-op in legacy mode / when the grant is already gone.
   */
  async revokeRepoGrant(projectId: string, ref: RepoRef): Promise<void> {
    const installationId = installationOf(ref);
    const { owner, repo } = ref;
    // Before, so even a revoke that fails here stops this process handing the repo's token out; and after,
    // because a git command in between could mint (the grant still stood) and cache a token past the revoke.
    this.tokens.forget(installationId, owner, repo);
    try {
      const res = await this.fetchFn(`${this.base}/revoke-repo-grant`, {
        method: 'POST', headers: this.headers(true), body: JSON.stringify({ projectId, installationId, owner, repo }),
      });
      await this.json<{ ok: boolean }>(res);
    } finally {
      this.tokens.forget(installationId, owner, repo);
    }
  }

  /**
   * A git-operation token for a linked repo. Scoped to that single repo
   * (review findings 3 & 4): the credential handed to git can only touch this
   * repo, so terminal access can't reuse it against other repos in the
   * installation. `repo` is the bare repo name.
   *
   * Reused, and never handed out brand-new: github.com's git service refuses a
   * token in its first seconds now and then ("Repository not found") — see
   * InstallationTokenCache.
   */
  async getInstallationToken(installationId: number, owner: string, repo: string): Promise<InstallationToken> {
    return this.tokens.get(installationId, owner, repo);
  }

  /** {@link getInstallationToken} for a repo ref: the repo-scoped installation token. */
  async tokenFor(ref: RepoRef): Promise<RepoAccessToken> {
    const { token, expiresAt } = await this.getInstallationToken(installationOf(ref), ref.owner, ref.repo);
    const at = Date.parse(expiresAt);
    return { token, expiresAt: Number.isFinite(at) ? at : null };
  }

  /**
   * One mint from the BE broker. A 5xx or a dropped connection is retried
   * once — one retry, whichever way the first attempt failed: the mint rides on
   * GitHub's API, which answers the odd request with a 504 after ~11 s (seen in
   * the BE's logs) and the next one fine.
   */
  private async mintInstallationToken(installationId: number, owner: string, repo: string): Promise<InstallationToken> {
    const attempt = async () => this.fetchFn(`${this.base}/token`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify({ installationId, owner, repo }),
    });
    let res: Response;
    try {
      res = await attempt();
    } catch {
      res = await attempt();
      return this.json<InstallationToken>(res);
    }
    if (res.status >= 500) res = await attempt();
    return this.json<InstallationToken>(res);
  }

  /**
   * Whether a project's GitHub link can actually push / open PRs right now (vs.
   * merely having a mirror row). Server-token authed — link health is
   * workspace-scoped, not user-scoped. `healthy` is false only for a definite,
   * actionable break; transient errors report healthy so the UI never
   * false-alarms.
   */
  async getLinkHealth(ref: RepoRef): Promise<GithubLinkHealth> {
    const res = await this.fetchFn(`${this.base}/link-health`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify({ installationId: installationOf(ref), owner: ref.owner, repo: ref.repo }),
    });
    return this.json<GithubLinkHealth>(res);
  }

  async listPullRequests(ref: RepoRef, state: 'open' | 'closed' | 'all' = 'open'): Promise<RepoPullRequest[]> {
    const q = `owner=${encodeURIComponent(ref.owner)}&repo=${encodeURIComponent(ref.repo)}&state=${state}`;
    const res = await this.fetchFn(`${this.base}/installations/${installationOf(ref)}/pulls?${q}`, { headers: this.headers() });
    return (await this.json<{ pulls: RepoPullRequest[] }>(res)).pulls;
  }

  /**
   * Fetch a single PR — one GitHub round-trip on the broker, unlike
   * {@link listPullRequests} which pages through the repo's entire PR history.
   * Backs the client's `?pr=N` deep-link fast path.
   *
   * Beyond the list entry's fields, the single fetch says which repository
   * the head branch lives in (`headRepo`, `owner/name`; null for a deleted
   * fork; absent from a cloud API older than the field) — what tells a PR
   * from the project's own branch apart from a fork's branch of the same name.
   */
  async getPullRequest(ref: RepoRef, n: number): Promise<RepoPullRequest> {
    const q = `owner=${encodeURIComponent(ref.owner)}&repo=${encodeURIComponent(ref.repo)}`;
    const res = await this.fetchFn(`${this.base}/installations/${installationOf(ref)}/pulls/${n}?${q}`, {
      headers: this.headers(), signal: AbortSignal.timeout(PULL_READ_TIMEOUT_MS),
    });
    return (await this.json<{ pull: RepoPullRequest }>(res)).pull;
  }

  async getPullRequestDiff(ref: RepoRef, n: number): Promise<RepoCommitDiff> {
    const q = `owner=${encodeURIComponent(ref.owner)}&repo=${encodeURIComponent(ref.repo)}`;
    const res = await this.fetchFn(`${this.base}/installations/${installationOf(ref)}/pulls/${n}/diff?${q}`, { headers: this.headers() });
    return (await this.json<{ diff: RepoCommitDiff }>(res)).diff;
  }

  /** Merge a pull request. */
  async mergePullRequest(ref: RepoRef, n: number, method: GitHubMergeMethod = 'merge'): Promise<{ merged: boolean; message: string }> {
    const res = await this.fetchFn(`${this.base}/installations/${installationOf(ref)}/pulls/${n}/merge`, {
      method: 'POST', headers: this.headers(true), body: JSON.stringify({ owner: ref.owner, repo: ref.repo, method }),
      signal: AbortSignal.timeout(MERGE_TIMEOUT_MS),
    });
    return this.json<{ merged: boolean; message: string }>(res);
  }

  /** Close a pull request without merging (the in-app "reject" action). */
  async closePullRequest(ref: RepoRef, n: number): Promise<{ closed: boolean; message: string }> {
    const res = await this.fetchFn(`${this.base}/installations/${installationOf(ref)}/pulls/${n}/close`, {
      method: 'POST', headers: this.headers(true), body: JSON.stringify({ owner: ref.owner, repo: ref.repo }),
    });
    return this.json<{ closed: boolean; message: string }>(res);
  }

  /**
   * Mirror a project's repo link up to the BE so it can aggregate PRs
   * cross-server — and, via `baseBranchOverride`, so it opens pull requests
   * against the branch this project actually bases its work on. GitHub's push
   * webhook (which is what drives PR creation) carries only the repository's own
   * default branch, so the override has to travel with the link or it is lost.
   */
  async syncProjectRepo(input: {
    projectId: string; installationId: number; owner: string; repo: string; projectName?: string | null;
    baseBranchOverride?: string | null;
  }): Promise<void> {
    const res = await this.fetchFn(`${this.base}/project-repos`, {
      method: 'PUT', headers: this.headers(true), body: JSON.stringify(input),
    });
    await this.json<{ ok: boolean }>(res);
  }

  /** Remove a project's mirrored repo link (on unlink / project delete). */
  async removeProjectRepo(projectId: string): Promise<void> {
    const res = await this.fetchFn(`${this.base}/project-repos/${encodeURIComponent(projectId)}`, {
      method: 'DELETE', headers: this.headers(),
    });
    await this.json<{ ok: boolean }>(res);
  }
}
