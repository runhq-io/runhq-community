/**
 * What Anthropic says about a claude.ai sign-in: whose it is, and how much
 * of its plan's limits it has used — the same two endpoints Claude Code's
 * own `/usage` and sign-in read (Claude Code 2.1.308), with the sign-in's
 * OAuth access token:
 *
 *   GET https://api.anthropic.com/api/oauth/profile
 *     → { account: { uuid, email, display_name, … },
 *         organization: { uuid, name, organization_type, rate_limit_tier, … } }
 *
 *   GET https://api.anthropic.com/api/oauth/usage
 *     → { limits: [ { kind: 'session' | 'weekly_all' | 'weekly_scoped',
 *                     percent, resets_at, scope: { model: { display_name } } } ],
 *         five_hour: { utilization, resets_at }, seven_day: { … }, … }
 *
 * `limits` is the server's own list of the windows that apply to the plan —
 * including per-model weekly windows the fixed fields never name — so it is
 * read first; the fixed fields are the fallback for a response without it.
 *
 * Only ever an access token goes out, only to api.anthropic.com, over TLS;
 * this module never refreshes one (see ClaudeAccountPool: the CLI does).
 */
import type { ClaudeUsageWindow } from '@runhq/server-protocol';

const API_BASE = 'https://api.anthropic.com';
/** The beta the OAuth endpoints require (the CLI sends the same). */
const OAUTH_BETA = 'oauth-2025-04-20';
const TIMEOUT_MS = 15_000;

export interface ClaudeAccountIdentity {
  accountUuid: string;
  organizationUuid: string;
  email: string;
  displayName: string | null;
  organizationName: string | null;
  /** e.g. `claude_max`, `claude_pro`, `claude_team`. */
  organizationType: string | null;
  rateLimitTier: string | null;
}

export type AnthropicResult<T> =
  | { kind: 'ok'; value: T }
  /** The token was refused — expired, revoked, or not a claude.ai sign-in. */
  | { kind: 'unauthorized'; status: number }
  | { kind: 'rate_limited'; retryAfterMs: number | null }
  | { kind: 'error'; message: string };

export interface AnthropicAccountApi {
  profile(accessToken: string): Promise<AnthropicResult<ClaudeAccountIdentity>>;
  usage(accessToken: string): Promise<AnthropicResult<ClaudeUsageWindow[]>>;
}

type FetchLike = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ status: number; headers: { get(name: string): string | null }; json(): Promise<unknown> }>;

function str(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

/** `{ account, organization }` → identity; null when the shape is not one. */
export function parseProfile(body: unknown): ClaudeAccountIdentity | null {
  const b = (body ?? {}) as { account?: Record<string, unknown>; organization?: Record<string, unknown> };
  const accountUuid = str(b.account?.uuid);
  const organizationUuid = str(b.organization?.uuid);
  const email = str(b.account?.email);
  if (!accountUuid || !organizationUuid || !email) return null;
  return {
    accountUuid,
    organizationUuid,
    email,
    displayName: str(b.account?.display_name) ?? str(b.account?.full_name),
    organizationName: str(b.organization?.name),
    organizationType: str(b.organization?.organization_type),
    rateLimitTier: str(b.organization?.rate_limit_tier),
  };
}

const LIMIT_KINDS: Record<string, { kind: ClaudeUsageWindow['kind']; label: string }> = {
  session: { kind: 'session', label: 'Session' },
  weekly_all: { kind: 'weekly', label: 'Weekly' },
  weekly_scoped: { kind: 'weekly_scoped', label: 'Weekly' },
};

const FIXED_WINDOWS: ReadonlyArray<{ field: string; kind: ClaudeUsageWindow['kind']; label: string }> = [
  { field: 'five_hour', kind: 'session', label: 'Session' },
  { field: 'seven_day', kind: 'weekly', label: 'Weekly' },
  { field: 'seven_day_opus', kind: 'weekly_scoped', label: 'Weekly · Opus' },
  { field: 'seven_day_sonnet', kind: 'weekly_scoped', label: 'Weekly · Sonnet' },
];

/** The usage response → the plan's windows, session first. Unknown limit kinds are skipped, not guessed at. */
export function parseUsage(body: unknown): ClaudeUsageWindow[] {
  const b = (body ?? {}) as Record<string, unknown>;
  if (Array.isArray(b.limits)) {
    const windows: ClaudeUsageWindow[] = [];
    for (const raw of b.limits as Array<Record<string, unknown>>) {
      const known = LIMIT_KINDS[String(raw?.kind)];
      const percent = num(raw?.percent);
      if (!known || percent === null) continue;
      const model = str(((raw.scope as Record<string, unknown> | null)?.model as Record<string, unknown> | undefined)?.display_name);
      windows.push({
        kind: known.kind,
        label: known.kind === 'weekly_scoped' && model ? `${known.label} · ${model}` : known.label,
        percent: clampPercent(percent),
        resetsAt: str(raw.resets_at),
      });
    }
    return windows;
  }
  const windows: ClaudeUsageWindow[] = [];
  for (const { field, kind, label } of FIXED_WINDOWS) {
    const w = b[field] as Record<string, unknown> | null | undefined;
    const percent = num(w?.utilization);
    if (!w || percent === null) continue;
    windows.push({ kind, label, percent: clampPercent(percent), resetsAt: str(w.resets_at) });
  }
  return windows;
}

function retryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

export function createAnthropicAccountApi(options: { fetch?: FetchLike; userAgent?: string } = {}): AnthropicAccountApi {
  const doFetch: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const userAgent = options.userAgent ?? 'RunHQ (claude-accounts)';

  async function get<T>(pathname: string, accessToken: string, parse: (body: unknown) => T | null): Promise<AnthropicResult<T>> {
    let res: Awaited<ReturnType<FetchLike>>;
    try {
      res = await doFetch(`${API_BASE}${pathname}`, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'anthropic-beta': OAUTH_BETA,
          'User-Agent': userAgent,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      return { kind: 'error', message: `Could not reach Anthropic: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (res.status === 401 || res.status === 403) return { kind: 'unauthorized', status: res.status };
    if (res.status === 429) return { kind: 'rate_limited', retryAfterMs: retryAfterMs(res.headers.get('retry-after')) };
    if (res.status !== 200) return { kind: 'error', message: `Anthropic answered HTTP ${res.status}` };
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return { kind: 'error', message: 'Anthropic answered with something that is not JSON' };
    }
    const value = parse(body);
    return value === null ? { kind: 'error', message: 'Anthropic answered in a shape RunHQ does not recognise' } : { kind: 'ok', value };
  }

  return {
    profile: (accessToken) => get('/api/oauth/profile', accessToken, parseProfile),
    usage: (accessToken) => get('/api/oauth/usage', accessToken, parseUsage),
  };
}
