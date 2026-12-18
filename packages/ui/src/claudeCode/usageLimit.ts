/**
 * What the job chat's usage card says when Claude refused a turn for a usage
 * limit, and the one thing it offers — decided from the account pool
 * (Server settings › Claude accounts) as the person viewing may see it.
 * Pure, so every case is tested apart from the card.
 */
import { peakUsagePercent, type ClaudeAccountView, type ClaudeAccountsSnapshot, type ClaudeUsageLimitHit } from '@runhq/server-protocol';

export type UsageLimitAction =
  /** The pool is moving to this account by itself (auto-switch on). */
  | { kind: 'switching'; account: ClaudeAccountView }
  /** Another account has room; switching is the person's call. */
  | { kind: 'switch'; account: ClaudeAccountView }
  /** No account has room: adding one is the way on. */
  | { kind: 'add' }
  /** No account has room and the viewer cannot manage accounts. */
  | { kind: 'ask_admin' };

export interface UsageLimitAdvice {
  /** "Session limit reached". */
  headline: string;
  /** Who hit it, when the pool says ("a@example.com"). */
  account: string | null;
  action: UsageLimitAction;
  /** Every pooled account is at its limit (more than one of them). */
  allAtLimit: boolean;
}

/** How the viewer stands with the pool: its snapshot, or why there is none. */
export type PoolView = { kind: 'ready'; snapshot: ClaudeAccountsSnapshot } | { kind: 'forbidden' } | { kind: 'unavailable' };

/** The account with the most headroom other than the live one, under the switch threshold, or null. */
export function accountWithRoom(snapshot: ClaudeAccountsSnapshot): ClaudeAccountView | null {
  let best: { account: ClaudeAccountView; peak: number } | null = null;
  for (const account of snapshot.accounts) {
    if (account.active || account.health !== 'ok') continue;
    const peak = peakUsagePercent(account.windows);
    if (peak >= snapshot.settings.thresholdPercent) continue;
    if (!best || peak < best.peak) best = { account, peak };
  }
  return best?.account ?? null;
}

/**
 * The RunHQ pool as the way past a sign-in: offered while it is on for this
 * server, not already what coders run on, and has room. `add` the first time,
 * `use` when it was added and set aside.
 */
export function runhqPoolOffer(snapshot: ClaudeAccountsSnapshot): 'add' | 'use' | null {
  const runhq = snapshot.runhq;
  if (!runhq || runhq.live || runhq.available === false) return null;
  return runhq.added ? 'use' : 'add';
}

export function usageLimitAdvice(hit: ClaudeUsageLimitHit | null, pool: PoolView): UsageLimitAdvice {
  const headline = `${hit?.label ?? 'Usage'} limit reached`;
  if (pool.kind !== 'ready') {
    return { headline, account: null, action: pool.kind === 'forbidden' ? { kind: 'ask_admin' } : { kind: 'add' }, allAtLimit: false };
  }
  const { snapshot } = pool;
  const live = snapshot.accounts.find((a) => a.active) ?? null;
  const room = accountWithRoom(snapshot);
  if (room) {
    return {
      headline,
      account: live?.email ?? null,
      action: snapshot.settings.autoSwitch && snapshot.liveUnmanaged !== 'console' ? { kind: 'switching', account: room } : { kind: 'switch', account: room },
      allAtLimit: false,
    };
  }
  return { headline, account: live?.email ?? null, action: { kind: 'add' }, allAtLimit: snapshot.accounts.length > 1 };
}
