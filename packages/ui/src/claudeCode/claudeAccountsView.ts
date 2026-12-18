/**
 * How Server settings › Claude accounts says what the pool reports — pure,
 * so the wording is tested apart from the page.
 */
import { peakUsagePercent, type ClaudeAccountAddPhase, type ClaudeAccountView, type ClaudeAccountsSnapshot, type ClaudeUsageWindow } from '@runhq/server-protocol';

const PLAN_NAMES: Record<string, string> = {
  pro: 'Pro',
  max: 'Max',
  team: 'Team',
  enterprise: 'Enterprise',
  free: 'Free',
};

/**
 * "Max 20x", "Pro", "Team": the plan the CLI names, with the usage multiple
 * the rate-limit tier carries (`default_claude_max_20x` → 20x) when it has one.
 */
export function planLabel(account: Pick<ClaudeAccountView, 'subscriptionType' | 'rateLimitTier'>): string | null {
  const sub = account.subscriptionType?.toLowerCase() ?? null;
  const base = sub ? PLAN_NAMES[sub] ?? sub.charAt(0).toUpperCase() + sub.slice(1) : null;
  const multiple = account.rateLimitTier?.match(/_(\d+x)$/)?.[1] ?? null;
  if (!base) return null;
  return multiple ? `${base} ${multiple}` : base;
}

/** "2d 14h", "3h 12m", "8m", "now" — the time left until `iso`, two units at most. */
export function timeUntil(iso: string | null, now: number): string | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const minutes = Math.floor((at - now) / 60_000);
  if (minutes <= 0) return 'now';
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

/** "3h ago", "2d ago", "just now". */
export function timeSince(iso: string | null, now: number): string | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export type MeterTone = 'ok' | 'high' | 'limit';

/** A limit at the switch threshold reads as reached; within ten points of it, as high. */
export function meterTone(percent: number, thresholdPercent: number): MeterTone {
  if (percent >= thresholdPercent) return 'limit';
  if (percent >= Math.min(80, thresholdPercent - 10)) return 'high';
  return 'ok';
}

/**
 * When every account the pool could move to is itself at the threshold — and
 * the live one is too — nothing can be done until a limit resets. Says when
 * the first one does: the soonest reset among the limits holding each account
 * back, across all accounts. Null when some account still has headroom.
 */
export function allAtLimit(snapshot: ClaudeAccountsSnapshot, now: number): { nextReset: string | null } | null {
  const threshold = snapshot.settings.thresholdPercent;
  const usable = snapshot.accounts.filter((a) => a.health === 'ok' || (a.active && a.windows.length > 0));
  if (usable.length === 0 || !snapshot.accounts.some((a) => a.active)) return null;
  if (usable.some((a) => peakUsagePercent(a.windows) < threshold)) return null;
  let soonest: number | null = null;
  for (const account of usable) {
    // The account frees up only when every limit at the threshold has reset: its latest such reset.
    const blocking = account.windows.filter((w: ClaudeUsageWindow) => w.percent >= threshold && w.resetsAt);
    const freesAt = blocking.reduce<number | null>((latest, w) => {
      const at = Date.parse(w.resetsAt!);
      return Number.isFinite(at) && at > now && (latest === null || at > latest) ? at : latest;
    }, null);
    if (freesAt !== null && (soonest === null || freesAt < soonest)) soonest = freesAt;
  }
  return { nextReset: soonest === null ? null : new Date(soonest).toISOString() };
}

export const AUTO_SWITCH_THRESHOLD_CHOICES = [80, 90, 95, 97, 99, 100] as const;

/**
 * A sign-in is under way — it owns the CLI's login until it ends. A finished
 * one (`done`, `failed`) only leaves its note on the page and blocks nothing:
 * the next account can be added straight away.
 */
export function isAddUnderway(add: ClaudeAccountAddPhase): boolean {
  return add.phase === 'starting' || add.phase === 'awaiting-code' || add.phase === 'verifying';
}
