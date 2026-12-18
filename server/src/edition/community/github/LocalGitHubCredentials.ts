/**
 * LocalGitHubCredentials — Community's `GitHubCredentials` (and
 * `PullRequestOpener`): the owner's own GitHub access, used directly against
 * GitHub's REST API instead of through RunHQ's GitHub App.
 *
 * The credential is resolved on every call (see credentialSources.ts): a saved
 * personal access token, else the `gh` CLI's login, else none. Resolving each
 * time is what lets a token saved or cleared in Settings take effect at once;
 * the `gh` answer is cached briefly so a burst of calls spawns it once.
 *
 * Unlike the cloud's installation tokens, these credentials are not scoped to
 * one repository — the owner's PAT reaches whatever the owner gave it. A
 * fine-grained token limited to the linked repositories is the recommended
 * one, and the git credential route still hands it only to callers entitled
 * to the repository asked for.
 */
import type { GitHubCredentialStatus, GithubLinkHealth, RepoCommitDiff, RepoPullRequest } from '@runhq/server-protocol';
import type {
  GitHubCredentials,
  GitHubCredentialSource,
  GitHubMergeMethod,
  GitHubRepoInfo,
  PullRequestOpener,
  RepoAccessToken,
  RepoRef,
} from '../../contracts.js';
import {
  GitHubApiError,
  GitHubRestClient,
  GITHUB_DOT_COM_API,
  githubEndpoints,
  MERGE_TIMEOUT_MS,
  type GitHubEndpoints,
} from './GitHubRestClient.js';
import { ghCliToken, type GhCliOptions, type GitHubTokenStore, type SavedGitHubToken } from './credentialSources.js';

/** How long a `gh auth token` answer (token or none) is reused. */
const GH_CACHE_MS = 5 * 60_000;

interface ResolvedCredential {
  token: string;
  source: 'pat' | 'gh-cli';
}

export interface LocalGitHubCredentialsOptions {
  store: GitHubTokenStore;
  /**
   * The GitHub to talk to when the saved token names none: github.com by
   * default, or a GitHub Enterprise Server's `https://<host>/api/v3`.
   */
  defaultApiBaseUrl?: string;
  fetch?: typeof fetch;
  now?: () => number;
  /** The `gh` lookup; `false` turns the CLI fallback off. */
  ghCli?: GhCliOptions | false;
  /** Test seam for the CLI lookup itself. */
  ghToken?: (host: string) => Promise<string | null>;
}

/** What Settings › GitHub shows (protocol: the client reads the same shape). */
export type { GitHubCredentialStatus } from '@runhq/server-protocol';

/** The sentence a missing credential reads as, everywhere. */
export const NO_GITHUB_CREDENTIALS_MESSAGE =
  'GitHub isn’t connected on this server. Save a personal access token in Settings › GitHub, or sign in with the GitHub CLI (`gh auth login`).';

/** The `nodeId` a pull request needs for GraphQL, from a REST answer. */
interface RestPull {
  number: number;
  title: string;
  state: 'open' | 'closed';
  draft?: boolean;
  merged?: boolean;
  merged_at?: string | null;
  closed_at?: string | null;
  user?: { login?: string } | null;
  head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null } | null;
  base?: { ref?: string } | null;
  html_url: string;
  node_id: string;
  body?: string | null;
}

function mapPull(p: RestPull): RepoPullRequest {
  return {
    number: p.number,
    title: p.title,
    state: p.merged_at ? 'merged' : p.state,
    isDraft: !!p.draft,
    author: p.user?.login ?? '',
    headRef: p.head?.ref ?? '',
    headSha: p.head?.sha ?? null,
    baseRef: p.base?.ref ?? '',
    url: p.html_url,
    mergedAt: p.merged_at ?? null,
    closedAt: p.closed_at ?? null,
  };
}

const enc = encodeURIComponent;
const repoPath = (r: RepoRef) => `/repos/${enc(r.owner)}/${enc(r.repo)}`;

export class LocalGitHubCredentials implements GitHubCredentials, PullRequestOpener {
  private readonly store: GitHubTokenStore;
  private readonly defaultApiBaseUrl: string;
  private readonly fetchFn: typeof fetch | undefined;
  private readonly now: () => number;
  private readonly ghToken: ((host: string) => Promise<string | null>) | null;
  private ghCache: { host: string; token: string | null; at: number } | null = null;
  private saved: SavedGitHubToken | null | undefined;

  constructor(opts: LocalGitHubCredentialsOptions) {
    this.store = opts.store;
    this.defaultApiBaseUrl = githubEndpoints(opts.defaultApiBaseUrl ?? GITHUB_DOT_COM_API).apiBaseUrl;
    this.fetchFn = opts.fetch;
    this.now = opts.now ?? Date.now;
    this.ghToken = opts.ghToken
      ?? (opts.ghCli === false ? null : (host) => ghCliToken(host, opts.ghCli || {}));
  }

  // -------------------------------------------------------------------------
  // Credential
  // -------------------------------------------------------------------------

  private savedToken(): SavedGitHubToken | null {
    if (this.saved === undefined) this.saved = this.store.read();
    return this.saved;
  }

  private endpoints(): GitHubEndpoints {
    return githubEndpoints(this.savedToken()?.apiBaseUrl ?? this.defaultApiBaseUrl);
  }

  private rest(endpoints: GitHubEndpoints = this.endpoints()): GitHubRestClient {
    return new GitHubRestClient({ endpoints, ...(this.fetchFn ? { fetch: this.fetchFn } : {}), now: this.now });
  }

  get gitHost(): string {
    return this.endpoints().gitHost;
  }

  private async ghCliTokenFor(host: string): Promise<string | null> {
    if (!this.ghToken) return null;
    const c = this.ghCache;
    if (c && c.host === host && this.now() - c.at < GH_CACHE_MS) return c.token;
    const token = await this.ghToken(host);
    this.ghCache = { host, token, at: this.now() };
    return token;
  }

  private async resolve(): Promise<ResolvedCredential | null> {
    const saved = this.savedToken();
    if (saved) return { token: saved.token, source: 'pat' };
    const token = await this.ghCliTokenFor(this.endpoints().gitHost);
    return token ? { token, source: 'gh-cli' } : null;
  }

  private async require(): Promise<ResolvedCredential> {
    const cred = await this.resolve();
    if (!cred) throw new GitHubApiError(NO_GITHUB_CREDENTIALS_MESSAGE, 401, 'no_credentials');
    return cred;
  }

  private static label(source: ResolvedCredential['source']): string {
    return source === 'pat' ? 'saved personal access token' : 'GitHub CLI login';
  }

  /**
   * Run one GitHub call with the current credential. A `gh` token GitHub
   * rejects is dropped from the cache, so a re-login takes effect on the next
   * call instead of after the cache expires.
   */
  private async withCredential<T>(fn: (rest: GitHubRestClient, token: string, label: string) => Promise<T>): Promise<T> {
    const cred = await this.require();
    try {
      return await fn(this.rest(), cred.token, LocalGitHubCredentials.label(cred.source));
    } catch (err) {
      if (cred.source === 'gh-cli' && err instanceof GitHubApiError && err.code === 'bad_credentials') this.ghCache = null;
      throw err;
    }
  }

  async currentSource(): Promise<GitHubCredentialSource> {
    return (await this.resolve())?.source ?? 'none';
  }

  async status(): Promise<GitHubCredentialStatus> {
    const saved = this.savedToken();
    const endpoints = this.endpoints();
    return {
      source: await this.currentSource(),
      login: saved?.login ?? null,
      apiBaseUrl: endpoints.apiBaseUrl,
      gitHost: endpoints.gitHost,
      tokenSaved: !!saved,
      savedAt: saved?.savedAt ?? null,
      savedByUserId: saved?.savedByUserId ?? null,
    };
  }

  /**
   * Verify `token` against GitHub (`GET /user`) and save it. Nothing is saved
   * when GitHub refuses it — the error says why (rejected, rate-limited,
   * unreachable).
   */
  async saveToken(input: { token: string; apiBaseUrl?: string | null; savedByUserId: string | null }): Promise<GitHubCredentialStatus> {
    const token = input.token.trim();
    if (!token || /\s/.test(token)) throw new GitHubApiError('That is not a GitHub token', 400, undefined);
    const endpoints = githubEndpoints(input.apiBaseUrl || this.defaultApiBaseUrl);
    const { data } = await this.rest(endpoints).request<{ login?: string }>(token, 'token you entered', '/user');
    const value: SavedGitHubToken = {
      token,
      apiBaseUrl: endpoints.apiBaseUrl === this.defaultApiBaseUrl ? null : endpoints.apiBaseUrl,
      savedAt: this.now(),
      savedByUserId: input.savedByUserId,
      login: typeof data?.login === 'string' ? data.login : null,
    };
    this.store.save(value);
    this.saved = value;
    return this.status();
  }

  /** Forget the saved token; the `gh` login (if any) takes over. */
  async clearToken(): Promise<GitHubCredentialStatus> {
    this.store.clear();
    this.saved = null;
    this.ghCache = null;
    return this.status();
  }

  async tokenFor(_repo: RepoRef): Promise<RepoAccessToken> {
    const { token } = await this.require();
    return { token, expiresAt: null };
  }

  // -------------------------------------------------------------------------
  // Repositories
  // -------------------------------------------------------------------------

  async getRepo(repo: RepoRef): Promise<GitHubRepoInfo> {
    return this.withCredential(async (rest, token, label) => {
      const { data } = await rest.request<{
        name: string; full_name: string; owner?: { login?: string }; clone_url: string; default_branch?: string;
        private?: boolean; permissions?: { push?: boolean };
      }>(token, label, repoPath(repo));
      return {
        name: data.name,
        full_name: data.full_name,
        owner: data.owner?.login ?? repo.owner,
        clone_url: data.clone_url,
        default_branch: data.default_branch ?? '',
        private: !!data.private,
        ...(typeof data.permissions?.push === 'boolean' ? { canPush: data.permissions.push } : {}),
      };
    });
  }

  /**
   * Whether this credential can push to `repo` and open pull requests there.
   * A missing or rejected credential, an invisible repository and a read-only
   * permission are definite breaks; a rate limit, a GitHub failure or no
   * answer is reported healthy (`unknown`), so the UI never false-alarms on a
   * blip — a real push failure still shows on the job.
   */
  async getLinkHealth(repo: RepoRef): Promise<GithubLinkHealth> {
    const name = `${repo.owner}/${repo.repo}`;
    let info: GitHubRepoInfo;
    try {
      info = await this.getRepo(repo);
    } catch (err) {
      const e = err instanceof GitHubApiError ? err : null;
      if (e?.code === 'no_credentials') return { healthy: false, code: 'no_grant', reason: NO_GITHUB_CREDENTIALS_MESSAGE };
      if (e?.code === 'bad_credentials') return { healthy: false, code: 'no_grant', reason: e.message };
      if (e?.code === 'not_found') {
        return { healthy: false, code: 'no_grant', reason: `GitHub doesn’t show ${name} to this server’s credential. Give the token access to it, or link a repository it can see.` };
      }
      if (e?.code === 'forbidden') return { healthy: false, code: 'push_blocked', reason: e.message };
      return { healthy: true, code: 'unknown', reason: null };
    }
    const defaultBranch = info.default_branch ? { defaultBranch: info.default_branch } : {};
    if (info.canPush === false) {
      return {
        healthy: false,
        code: 'push_blocked',
        reason: `This server’s GitHub credential can read ${name} but not push to it, so finished jobs can’t open pull requests. Use a token with write access.`,
        ...defaultBranch,
      };
    }
    return { healthy: true, code: 'ok', reason: null, ...defaultBranch };
  }

  // -------------------------------------------------------------------------
  // Pull requests
  // -------------------------------------------------------------------------

  async listPullRequests(repo: RepoRef, state: 'open' | 'closed' | 'all' = 'open'): Promise<RepoPullRequest[]> {
    return this.withCredential(async (rest, token, label) =>
      (await rest.paginate<RestPull>(token, label, `${repoPath(repo)}/pulls`, { state })).map(mapPull));
  }

  async getPullRequest(repo: RepoRef, prNumber: number): Promise<RepoPullRequest> {
    return this.withCredential(async (rest, token, label) => {
      const { data } = await rest.request<RestPull>(token, label, `${repoPath(repo)}/pulls/${prNumber}`);
      return { ...mapPull(data), headRepo: data.head?.repo?.full_name ?? null, body: data.body ?? null };
    });
  }

  async getPullRequestDiff(repo: RepoRef, prNumber: number): Promise<RepoCommitDiff> {
    return this.withCredential(async (rest, token, label) => {
      const files = await rest.paginate<{ filename: string; additions?: number; deletions?: number; patch?: string }>(
        token, label, `${repoPath(repo)}/pulls/${prNumber}/files`,
      );
      return {
        sha: String(prNumber),
        files: files.map((f) => ({ path: f.filename, added: f.additions ?? null, deleted: f.deletions ?? null })),
        patch: files.map((f) => `diff --git a/${f.filename} b/${f.filename}\n${f.patch ?? ''}`).join('\n\n'),
      };
    });
  }

  async mergePullRequest(repo: RepoRef, prNumber: number, method: GitHubMergeMethod = 'merge'): Promise<{ merged: boolean; message: string }> {
    return this.withCredential(async (rest, token, label) => {
      const { data } = await rest.request<{ merged?: boolean; message?: string }>(
        token, label, `${repoPath(repo)}/pulls/${prNumber}/merge`,
        { method: 'PUT', body: { merge_method: method }, timeoutMs: MERGE_TIMEOUT_MS },
      );
      return { merged: !!data?.merged, message: data?.message ?? '' };
    });
  }

  async closePullRequest(repo: RepoRef, prNumber: number): Promise<{ closed: boolean; message: string }> {
    return this.withCredential(async (rest, token, label) => {
      const { data } = await rest.request<{ state?: string }>(
        token, label, `${repoPath(repo)}/pulls/${prNumber}`, { method: 'PATCH', body: { state: 'closed' } },
      );
      return { closed: data?.state === 'closed', message: '' };
    });
  }

  // -------------------------------------------------------------------------
  // PullRequestOpener
  // -------------------------------------------------------------------------

  async createPullRequest(
    repo: RepoRef,
    args: { title: string; head: string; base: string; body?: string; draft?: boolean },
  ): Promise<{ number: number; url: string; headRef: string; nodeId: string; isDraft: boolean }> {
    return this.withCredential(async (rest, token, label) => {
      const { data } = await rest.request<RestPull>(token, label, `${repoPath(repo)}/pulls`, {
        method: 'POST',
        body: { title: args.title, head: args.head, base: args.base, body: args.body ?? '', draft: args.draft ?? false },
      });
      return { number: data.number, url: data.html_url, headRef: data.head?.ref ?? args.head, nodeId: data.node_id, isDraft: !!data.draft };
    });
  }

  async findOpenPullRequestByHead(repo: RepoRef, head: string): Promise<{ number: number; url: string; nodeId: string; isDraft: boolean } | null> {
    return this.withCredential(async (rest, token, label) => {
      // GitHub filters by `owner:branch`; the head repository is checked again
      // below, so a fork's same-named branch is never taken for the repo's own.
      const pulls = await rest.paginate<RestPull>(token, label, `${repoPath(repo)}/pulls`, { state: 'open', head: `${repo.owner}:${head}` });
      const own = `${repo.owner}/${repo.repo}`.toLowerCase();
      const match = pulls.find((p) => p.head?.ref === head && (p.head?.repo?.full_name ?? '').toLowerCase() === own);
      return match ? { number: match.number, url: match.html_url, nodeId: match.node_id, isDraft: !!match.draft } : null;
    });
  }

  async markPullRequestReady(repo: RepoRef, prNumber: number): Promise<void> {
    await this.withCredential(async (rest, token, label) => {
      const { data } = await rest.request<RestPull>(token, label, `${repoPath(repo)}/pulls/${prNumber}`);
      if (!data.draft) return;
      await rest.graphql(
        token, label,
        'mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { id isDraft } } }',
        { id: data.node_id },
      );
    });
  }

  async getBranchHead(repo: RepoRef, branch: string): Promise<string | null> {
    return this.withCredential(async (rest, token, label) => {
      try {
        const { data } = await rest.request<{ commit?: { sha?: string } | null }>(
          token, label, `${repoPath(repo)}/branches/${enc(branch)}`,
        );
        return data?.commit?.sha ?? null;
      } catch (err) {
        if (err instanceof GitHubApiError && err.code === 'not_found') return null;
        throw err;
      }
    });
  }
}
