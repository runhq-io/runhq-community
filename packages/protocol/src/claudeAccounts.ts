/**
 * CLAUDE ACCOUNTS — a pool of Claude plan accounts the workspace rotates
 * through as their usage limits run out.
 *
 * The workspace has ONE live Claude sign-in (the CLI's credential file in its
 * HOME); every coder chat, coder terminal and coder agent runs on it. The pool
 * keeps further accounts signed in beside it, measures every account's usage
 * against its plan limits, and swaps the live sign-in to another account —
 * on request, or automatically when the live one reaches the switch threshold.
 *
 * Nothing secret crosses the wire: the server holds the tokens; the client
 * sees who each account is, how much of each limit it has used, and when
 * each limit resets.
 */

/**
 * One rolling usage limit of a plan, as Anthropic reports it:
 *
 *  - `session` — the 5-hour window;
 *  - `weekly`  — the 7-day window across all models;
 *  - `weekly_scoped` — a 7-day window for one model (`label` names it).
 */
export type ClaudeUsageWindowKind = 'session' | 'weekly' | 'weekly_scoped';

export interface ClaudeUsageWindow {
  kind: ClaudeUsageWindowKind;
  /** e.g. "Session", "Weekly", "Weekly · Fable". */
  label: string;
  /** 0–100, how much of the limit is used. */
  percent: number;
  /** ISO-8601 instant the window resets, or null when it is not running. */
  resetsAt: string | null;
}

/**
 * What the pool knows about an account's sign-in:
 *
 *  - `ok`            — usage was read with it;
 *  - `signed_out`    — it holds no credential (removed by a sign-in made outside the pool);
 *  - `needs_sign_in` — Anthropic refused it (revoked, or its refresh token expired);
 *  - `unknown`       — not measured yet, or the last read failed for a reason
 *                      that says nothing about the sign-in (network, rate limit).
 */
export type ClaudeAccountHealth = 'ok' | 'signed_out' | 'needs_sign_in' | 'unknown';

export interface ClaudeAccountView {
  /** The pool's id for the account — stable, opaque. */
  id: string;
  email: string;
  displayName: string | null;
  organizationName: string | null;
  /** The plan, as the CLI names it: `pro`, `max`, `team`, `enterprise`. */
  subscriptionType: string | null;
  /** e.g. `default_claude_max_20x`. */
  rateLimitTier: string | null;
  /** The live account — the one every coder in the workspace runs on now. */
  active: boolean;
  health: ClaudeAccountHealth;
  /** Why it is not `ok`, in a sentence, when it is not. */
  healthDetail: string | null;
  windows: ClaudeUsageWindow[];
  /** When `windows` was read (ISO-8601), or null if never. */
  usageReadAt: string | null;
  addedAt: string;
}

/** Why the live account changed. */
export type ClaudeAccountSwitchReason = 'manual' | 'auto' | 'sign_in';

export interface ClaudeAccountSwitchRecord {
  at: string;
  fromAccountId: string | null;
  toAccountId: string;
  reason: ClaudeAccountSwitchReason;
  /**
   * For an automatic switch: what tripped it — a limit at the threshold
   * (`percent` set), or the live sign-in being refused (`percent` null).
   */
  trigger: { label: string; percent: number | null } | null;
}

export interface ClaudeAccountsSettings {
  /** Swap to another account when the live one reaches `thresholdPercent` on any limit. */
  autoSwitch: boolean;
  thresholdPercent: number;
}

export const CLAUDE_AUTO_SWITCH_THRESHOLD_DEFAULT = 99;
export const CLAUDE_AUTO_SWITCH_THRESHOLD_MIN = 50;
export const CLAUDE_AUTO_SWITCH_THRESHOLD_MAX = 100;

export function clampClaudeAutoSwitchThreshold(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : CLAUDE_AUTO_SWITCH_THRESHOLD_DEFAULT;
  return Math.min(CLAUDE_AUTO_SWITCH_THRESHOLD_MAX, Math.max(CLAUDE_AUTO_SWITCH_THRESHOLD_MIN, n));
}

/** Where adding an account stands — the CLI's `claude auth login` flow, run for the pool. */
export type ClaudeAccountAddPhase =
  | { phase: 'idle' }
  | { phase: 'starting' }
  | { phase: 'awaiting-code'; url: string; error: string | null }
  | { phase: 'verifying'; url: string }
  | { phase: 'done'; accountId: string; email: string }
  | { phase: 'failed'; error: string };

/**
 * RunHQ pool on this workspace: its Claude Code, and its Codex while the pool
 * holds ChatGPT accounts, run on accounts RunHQ holds, through RunHQ's
 * gateway, with no Anthropic or OpenAI sign-in here.
 */
export interface RunhqInferenceView {
  /** It is on this workspace's list. */
  added: boolean;
  /** Every Claude coder in the workspace runs on it now. */
  live: boolean;
  /**
   * The coders it can run: it holds an enabled, healthy account for each.
   * Absent (a workspace server older than ChatGPT accounts in the pool): Claude only.
   */
  serves?: { claude: boolean; codex: boolean };
  /** Every Codex in the workspace runs on it now. Absent (an older workspace server): it does not. */
  codexLive?: boolean;
  /** Is there capacity now; null until read. */
  available: boolean | null;
  /** When capacity returns, if none now and that is known (ISO-8601). */
  nextAvailableAt: string | null;
  /** Someone took it off this workspace: nothing puts it back on but a person. */
  declined: boolean;
}

export interface ClaudeAccountsSnapshot {
  accounts: ClaudeAccountView[];
  settings: ClaudeAccountsSettings;
  lastSwitch: ClaudeAccountSwitchRecord | null;
  add: ClaudeAccountAddPhase;
  /**
   * The workspace's live sign-in is not a Claude plan the pool can measure
   * (an Anthropic Console API key, or none at all) — said so the page can.
   */
  liveUnmanaged: 'none' | 'console' | null;
  /** Absent or null: not offered here. It is enabled per customer by a RunHQ admin, and needs a RunHQ cloud to source from. */
  runhq?: RunhqInferenceView | null;
}

/** The highest usage across an account's limits — what the switch threshold is measured against. */
export function peakUsagePercent(windows: readonly ClaudeUsageWindow[]): number {
  return windows.reduce((peak, w) => Math.max(peak, w.percent), 0);
}

/**
 * A limit the Claude CLI reported hitting on a turn — what the job chat's
 * usage card says and what the account pool switches on.
 */
export interface ClaudeUsageLimitHit {
  /** The CLI's `rateLimitType`: `five_hour`, `seven_day`, `seven_day_opus`, … — null when it did not say. */
  rateLimitType: string | null;
  /** e.g. "Session", "Weekly", "Weekly · Opus". */
  label: string;
  /** ISO-8601 instant the limit resets, when the CLI said. */
  resetsAt: string | null;
}

const LIMIT_LABELS: Record<string, string> = {
  five_hour: 'Session',
  seven_day: 'Weekly',
  seven_day_opus: 'Weekly · Opus',
  seven_day_sonnet: 'Weekly · Sonnet',
  seven_day_overage_included: 'Weekly',
  overage: 'Extra usage',
};

/** The usage window a CLI `rateLimitType` names, worded as the Claude accounts page words it. */
export function claudeLimitLabel(rateLimitType: string | null | undefined): string {
  return (rateLimitType && LIMIT_LABELS[rateLimitType]) || 'Usage';
}

/**
 * Did the Claude CLI refuse this turn because the account hit a limit?
 *
 * The CLI reports a refused turn as a synthetic assistant message tagged with
 * its own classification (the same channel as `authentication_failed`, see
 * `isAuthFailureMessage`). Every limit refusal is tagged `rate_limit`; a plan
 * usage limit additionally carries `api_error: "usage_limit_reached"` and the
 * limit itself in `api_error_params.rate_limit_info` (read from Claude Code
 * 2.1.308). The tag, never the wording, decides — the wording varies by plan
 * and by limit ("You've hit your limit · resets 3pm", …).
 */
export function isUsageLimitMessage(event: { [key: string]: unknown }): boolean {
  return event.type === 'assistant' && event.error === 'rate_limit';
}

/**
 * Which limit a refusal (or a `rate_limit_event`) names, and when it resets.
 * `rate_limit_info.resetsAt` is epoch SECONDS on the wire.
 */
export function usageLimitHit(event: { [key: string]: unknown }): ClaudeUsageLimitHit {
  const params = event.api_error_params as { rate_limit_info?: unknown } | undefined;
  const info = (event.type === 'rate_limit_event' ? event.rate_limit_info : params?.rate_limit_info) as
    | { rateLimitType?: unknown; resetsAt?: unknown }
    | undefined;
  const rateLimitType = typeof info?.rateLimitType === 'string' ? info.rateLimitType : null;
  const resetsAt = typeof info?.resetsAt === 'number' && Number.isFinite(info.resetsAt) ? new Date(info.resetsAt * 1000).toISOString() : null;
  return { rateLimitType, label: claudeLimitLabel(rateLimitType), resetsAt };
}

/** A `rate_limit_event` saying the account is now refused. */
export function isRateLimitRejection(event: { [key: string]: unknown }): boolean {
  if (event.type !== 'rate_limit_event') return false;
  const info = event.rate_limit_info as { status?: unknown } | undefined;
  return info?.status === 'rejected';
}

const UNIFIED_WINDOWS: ReadonlyArray<{ key: string; kind: ClaudeUsageWindowKind; label: string }> = [
  { key: 'five_hour', kind: 'session', label: 'Session' },
  { key: 'seven_day', kind: 'weekly', label: 'Weekly' },
  { key: 'seven_day_opus', kind: 'weekly_scoped', label: 'Weekly · Opus' },
  { key: 'seven_day_sonnet', kind: 'weekly_scoped', label: 'Weekly · Sonnet' },
];

/**
 * The account's usage as a coder last saw it: the CLI reads its rate-limit
 * state off every API response's headers and reports it on the stream as a
 * `rate_limit_event` whose `rate_limit_info.unifiedWindows` carries each
 * window's `utilization` (a FRACTION, 0–1) and `resetsAt` (epoch seconds) —
 * captured from Claude Code 2.1.308:
 *
 *   { five_hour: { utilization: 0.03, resetsAt: 1792906800 },
 *     seven_day: { utilization: 0.98, resetsAt: 1793055600 } }
 *
 * Empty when the event carries no windows.
 */
export function usageWindowsFromRateLimitEvent(event: { [key: string]: unknown }): ClaudeUsageWindow[] {
  if (event.type !== 'rate_limit_event') return [];
  const unified = (event.rate_limit_info as { unifiedWindows?: unknown } | undefined)?.unifiedWindows;
  if (!unified || typeof unified !== 'object') return [];
  const windows: ClaudeUsageWindow[] = [];
  for (const { key, kind, label } of UNIFIED_WINDOWS) {
    const w = (unified as Record<string, { utilization?: unknown; resetsAt?: unknown } | undefined>)[key];
    if (!w || typeof w.utilization !== 'number' || !Number.isFinite(w.utilization)) continue;
    windows.push({
      kind,
      label,
      percent: Math.min(100, Math.max(0, Math.round(w.utilization * 1000) / 10)),
      resetsAt: typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt) ? new Date(w.resetsAt * 1000).toISOString() : null,
    });
  }
  return windows;
}
