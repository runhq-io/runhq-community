/**
 * Failed sign-in attempts, counted per key (`ip:<address>`, `account:<email>`)
 * over a sliding window. A key over its limit is refused until its oldest
 * failure leaves the window, whatever the password: guessing is throttled per
 * address (one attacker, many accounts) and per account (many addresses, one
 * account).
 *
 * In memory: a restart forgets the counts, and nothing an attacker can do from
 * the sign-in page restarts the server.
 */
import { AccountError } from './accountError.js';

export interface LoginThrottleOptions {
  maxFailures?: number;
  windowMs?: number;
  now?: () => number;
  /** Keys tracked at most; the oldest are forgotten past it (bounded memory under a spray). */
  maxKeys?: number;
}

export class LoginThrottle {
  private readonly failures = new Map<string, number[]>();
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(options: LoginThrottleOptions = {}) {
    this.maxFailures = options.maxFailures ?? 10;
    this.windowMs = options.windowMs ?? 15 * 60 * 1000;
    this.maxKeys = options.maxKeys ?? 10_000;
    this.now = options.now ?? Date.now;
  }

  private recent(key: string, now: number): number[] {
    const kept = (this.failures.get(key) ?? []).filter((at) => at > now - this.windowMs);
    if (kept.length === 0) this.failures.delete(key);
    else this.failures.set(key, kept);
    return kept;
  }

  /** Throws `too_many_attempts` when any key is over its limit. */
  assertAllowed(keys: readonly string[]): void {
    const now = this.now();
    let retryAtMs = 0;
    for (const key of keys) {
      const recent = this.recent(key, now);
      if (recent.length >= this.maxFailures) retryAtMs = Math.max(retryAtMs, recent[recent.length - this.maxFailures] + this.windowMs);
    }
    if (retryAtMs > 0) {
      const retryAfterS = Math.max(1, Math.ceil((retryAtMs - now) / 1000));
      throw new AccountError('too_many_attempts', 429, `Too many failed attempts. Try again in ${Math.ceil(retryAfterS / 60)} minute(s).`, retryAfterS);
    }
  }

  fail(keys: readonly string[]): void {
    const now = this.now();
    for (const key of keys) {
      const list = this.recent(key, now);
      list.push(now);
      this.failures.delete(key);
      this.failures.set(key, list); // most recently failed last: what eviction keeps
    }
    while (this.failures.size > this.maxKeys) {
      const oldest = this.failures.keys().next().value;
      if (oldest === undefined) break;
      this.failures.delete(oldest);
    }
  }

  /** A correct password for this key: its count starts over. */
  succeed(key: string): void {
    this.failures.delete(key);
  }
}
