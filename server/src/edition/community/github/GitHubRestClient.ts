/**
 * GitHubRestClient — the one place Community talks to GitHub's API.
 *
 * Every request goes to the configured API base (`https://api.github.com`, or
 * a GitHub Enterprise Server's `https://<host>/api/v3`) and nowhere else: the
 * token is attached only to URLs built from that base, and a pagination `Link`
 * pointing anywhere else is refused rather than followed with the token.
 *
 * Failures become {@link GitHubApiError}, the edition contract's
 * `GitHubCallError` shape (status + stable code + a sentence a person can act
 * on). A token never appears in a message, a log line or an error.
 */
import type { GitHubCallError } from '../../contracts.js';

export const GITHUB_DOT_COM_API = 'https://api.github.com';

/** Per-request deadline unless a call asks for another. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
/**
 * A merge is GitHub's slowest answer, but not unbounded: a wedged request
 * would otherwise hold the pull request's merge claim until restart. Same
 * bound the cloud client uses.
 */
export const MERGE_TIMEOUT_MS = 60_000;
/** Most pages one listing follows (100 items each): a bound, not a sample — 10,000 PRs. */
export const MAX_PAGES = 100;

const API_VERSION = '2022-11-28';
const USER_AGENT = 'RunHQ-Community';

export type GitHubErrorCode =
  | 'no_credentials'
  | 'bad_credentials'
  | 'rate_limited'
  | 'forbidden'
  | 'not_found'
  | 'github_unavailable'
  | 'graphql_error'
  | 'invalid_response';

export class GitHubApiError extends Error implements GitHubCallError {
  constructor(
    message: string,
    readonly status: number | undefined,
    readonly code: GitHubErrorCode | undefined,
    /** For `rate_limited`: when GitHub says to try again (epoch ms), if it said. */
    readonly retryAt: number | null = null,
  ) {
    super(message);
    this.name = 'GitHubApiError';
  }
}

/** The endpoints one GitHub deployment answers on. */
export interface GitHubEndpoints {
  /** REST base, no trailing slash. */
  apiBaseUrl: string;
  graphqlUrl: string;
  /** The host git clones from and pushes to. */
  gitHost: string;
  /** Where pull requests are shown to people. */
  webBaseUrl: string;
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

/**
 * Resolve and validate an API base URL. github.com's own API, or a GitHub
 * Enterprise Server's `/api/v3`. HTTPS only (plain HTTP to a loopback address
 * is allowed for a local GHES tunnel): a token must never cross the network
 * in the clear.
 */
export function githubEndpoints(apiBaseUrl: string = GITHUB_DOT_COM_API): GitHubEndpoints {
  let url: URL;
  try {
    url = new URL(apiBaseUrl);
  } catch {
    throw new GitHubApiError(`"${apiBaseUrl}" is not a URL`, 400, undefined);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
    throw new GitHubApiError('The GitHub API address must use https://', 400, undefined);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new GitHubApiError('The GitHub API address must not carry credentials, a query or a fragment', 400, undefined);
  }
  const path = url.pathname.replace(/\/+$/, '');
  if (url.hostname === 'api.github.com') {
    if (path) throw new GitHubApiError('github.com\'s API is https://api.github.com', 400, undefined);
    return { apiBaseUrl: GITHUB_DOT_COM_API, graphqlUrl: `${GITHUB_DOT_COM_API}/graphql`, gitHost: 'github.com', webBaseUrl: 'https://github.com' };
  }
  if (path !== '/api/v3') {
    throw new GitHubApiError('A GitHub Enterprise Server API address ends in /api/v3 (https://<host>/api/v3)', 400, undefined);
  }
  const origin = url.origin;
  return { apiBaseUrl: `${origin}/api/v3`, graphqlUrl: `${origin}/api/graphql`, gitHost: url.host, webBaseUrl: origin };
}

export interface GitHubRequest {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  timeoutMs?: number;
}

export interface GitHubResponse<T> {
  status: number;
  headers: Headers;
  data: T;
}

/** Who the token belongs to, for error sentences ("the saved personal access token"). */
export type TokenLabel = string;

export interface GitHubRestClientOptions {
  endpoints: GitHubEndpoints;
  fetch?: typeof fetch;
  now?: () => number;
}

export class GitHubRestClient {
  readonly endpoints: GitHubEndpoints;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(opts: GitHubRestClientOptions) {
    this.endpoints = opts.endpoints;
    this.fetchFn = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  /** One REST call. `path` is relative to the API base (`/repos/o/r`). */
  async request<T>(token: string, label: TokenLabel, path: string, req: GitHubRequest = {}): Promise<GitHubResponse<T>> {
    const url = new URL(this.endpoints.apiBaseUrl + path);
    for (const [k, v] of Object.entries(req.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    return this.send<T>(token, label, url.toString(), req);
  }

  /** Every item of a paginated listing, following `Link: rel="next"` within the API base only. */
  async paginate<T>(token: string, label: TokenLabel, path: string, query: Record<string, string | number | undefined> = {}): Promise<T[]> {
    const first = new URL(this.endpoints.apiBaseUrl + path);
    for (const [k, v] of Object.entries({ per_page: 100, ...query })) if (v !== undefined) first.searchParams.set(k, String(v));
    const out: T[] = [];
    let next: string | null = first.toString();
    for (let page = 0; next && page < MAX_PAGES; page++) {
      const res: GitHubResponse<T[]> = await this.send<T[]>(token, label, next, {});
      if (!Array.isArray(res.data)) throw new GitHubApiError('GitHub answered a listing with something that is not a list', 502, 'invalid_response');
      out.push(...res.data);
      next = this.nextPage(res.headers.get('link'));
    }
    return out;
  }

  /** A GraphQL operation (GitHub offers some writes — draft → ready — only here). */
  async graphql<T>(token: string, label: TokenLabel, query: string, variables: Record<string, unknown>): Promise<T> {
    const res = await this.send<{ data?: T; errors?: Array<{ message?: string; type?: string }> }>(
      token, label, this.endpoints.graphqlUrl, { method: 'POST', body: { query, variables } },
    );
    if (res.data.errors?.length) {
      const first = res.data.errors[0];
      const code: GitHubErrorCode = first.type === 'NOT_FOUND' ? 'not_found' : first.type === 'FORBIDDEN' ? 'forbidden' : 'graphql_error';
      throw new GitHubApiError(`GitHub: ${first.message ?? 'GraphQL request failed'}`, code === 'not_found' ? 404 : code === 'forbidden' ? 403 : 422, code);
    }
    if (res.data.data === undefined) throw new GitHubApiError('GitHub answered GraphQL without data', 502, 'invalid_response');
    return res.data.data;
  }

  /**
   * The next page's URL, or null. Only a URL under the API base is followed:
   * the token goes with the request, so a `Link` naming any other origin or
   * path is a stop, never a hop.
   */
  private nextPage(link: string | null): string | null {
    if (!link) return null;
    for (const part of link.split(',')) {
      const m = part.match(/<([^>]+)>\s*;\s*rel="([^"]+)"/);
      if (!m || !m[2].split(/\s+/).includes('next')) continue;
      return this.withinApi(m[1]) ? m[1] : null;
    }
    return null;
  }

  private withinApi(candidate: string): boolean {
    try {
      const url = new URL(candidate);
      const base = new URL(this.endpoints.apiBaseUrl);
      const basePath = base.pathname.replace(/\/+$/, '');
      return url.origin === base.origin && (basePath === '' || url.pathname === basePath || url.pathname.startsWith(`${basePath}/`));
    } catch {
      return false;
    }
  }

  private async send<T>(token: string, label: TokenLabel, url: string, req: GitHubRequest): Promise<GitHubResponse<T>> {
    if (url !== this.endpoints.graphqlUrl && !this.withinApi(url)) {
      // Unreachable through this class's own URL building; kept as the one
      // check every request passes, so no future caller can send the token elsewhere.
      throw new GitHubApiError('Refusing to send GitHub credentials outside the configured GitHub API', undefined, undefined);
    }
    const timeoutMs = req.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: req.method ?? 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': API_VERSION,
          'User-Agent': USER_AGENT,
          ...(req.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(req.body !== undefined ? { body: JSON.stringify(req.body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      // No answer at all: no status, so callers know they cannot tell what
      // happened (a merge re-reads the PR rather than reporting failure).
      const name = (err as { name?: string })?.name;
      const timedOut = name === 'TimeoutError' || name === 'AbortError';
      const e = new GitHubApiError(
        timedOut ? `GitHub didn't answer within ${Math.round(timeoutMs / 1000)}s` : `Couldn't reach GitHub (${(err as Error)?.message ?? 'network error'})`,
        undefined,
        undefined,
      );
      if (timedOut) e.name = 'TimeoutError';
      throw e;
    }
    const text = await res.text().catch(() => '');
    let data: unknown = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = null; }
    }
    if (!res.ok) throw this.toError(res.status, res.headers, data, label);
    return { status: res.status, headers: res.headers, data: data as T };
  }

  /** GitHub's refusal as the contract's error shape. */
  private toError(status: number, headers: Headers, body: unknown, label: TokenLabel): GitHubApiError {
    const b = (body ?? {}) as { message?: string; errors?: Array<{ message?: string; code?: string } | string> };
    const ghMessage = typeof b.message === 'string' && b.message ? b.message : `HTTP ${status}`;
    const detail = (b.errors ?? [])
      .map((e) => (typeof e === 'string' ? e : e?.message))
      .filter((m): m is string => typeof m === 'string' && m.length > 0);
    const said = detail.length ? `${ghMessage}: ${detail.join('; ')}` : ghMessage;

    const remaining = headers.get('x-ratelimit-remaining');
    const rateLimited = status === 429
      || (status === 403 && (remaining === '0' || /secondary rate limit/i.test(ghMessage)));
    if (rateLimited) {
      const retryAt = this.retryAt(headers);
      const when = retryAt ? ` Try again after ${new Date(retryAt).toISOString()}.` : ' Try again in a few minutes.';
      return new GitHubApiError(`GitHub's rate limit for the ${label} is used up.${when}`, status, 'rate_limited', retryAt);
    }
    if (status === 401) {
      return new GitHubApiError(`GitHub rejected the ${label} (${ghMessage}). Replace it in Settings › GitHub.`, 401, 'bad_credentials');
    }
    if (status === 403) {
      return new GitHubApiError(`GitHub refused the ${label}: ${said}`, 403, 'forbidden');
    }
    if (status === 404) {
      // GitHub answers 404, not 403, for a private repository the token
      // cannot see — so "not found" also means "not visible to this token".
      return new GitHubApiError(`GitHub: ${ghMessage} (or the ${label} can't see it)`, 404, 'not_found');
    }
    if (status >= 500) {
      return new GitHubApiError(`GitHub failed (${status}): ${ghMessage}`, status, 'github_unavailable');
    }
    // 405 "not mergeable", 409 "head branch was modified", 422 validation:
    // GitHub's own words, which the callers already know how to present.
    return new GitHubApiError(said, status, undefined);
  }

  private retryAt(headers: Headers): number | null {
    const retryAfter = headers.get('retry-after');
    if (retryAfter && /^\d+$/.test(retryAfter)) return this.now() + Number(retryAfter) * 1000;
    const reset = headers.get('x-ratelimit-reset');
    if (reset && /^\d+$/.test(reset)) return Number(reset) * 1000;
    return null;
  }
}
