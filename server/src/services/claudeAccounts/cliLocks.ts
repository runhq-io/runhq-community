/**
 * The Claude CLI's own file locks, taken from outside the CLI.
 *
 * The pool rewrites two files the CLI also writes: the credential file
 * (`<configDir>/.credentials.json`, rewritten by every token refresh) and the
 * global config (`.claude.json`, whose `oauthAccount` names the signed-in
 * account). Writing either while a CLI is mid-way through its own write loses
 * one of the two — and for the credential that means a refresh token rotated
 * away under a file that no longer holds its successor, which signs the
 * workspace out. So the pool takes the locks the CLI takes, the way the CLI
 * takes them (read from Claude Code 2.1.308, which uses `proper-lockfile`):
 *
 *   credential refresh   `<configDir>/.oauth_refresh.lock`, then the legacy
 *                        `<realpath(configDir)>.lock` — both held for the
 *                        refresh; stale after 60s without a heartbeat
 *   config save          `<globalConfigPath>.lock` — stale after 10s
 *
 * A `proper-lockfile` lock is a DIRECTORY created with `mkdir` (atomic: exactly
 * one creator wins) whose mtime its holder refreshes; one older than the stale
 * window is abandoned and may be taken over. The pool holds these for the
 * milliseconds a file swap takes — far inside either window — so it needs no
 * heartbeat. A CLI that finds the lock held retries (the refresh lock five
 * times over ~5–10s, the config lock with its own backoff), so a swap delays
 * a refresh; it never fails one.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface CliLock {
  /** The lock directory. */
  path: string;
  /** An unrefreshed lock this old is abandoned. */
  staleMs: number;
}

/** The two locks a credential refresh holds, in the order the CLI takes them. */
export function credentialLocks(configDir: string): CliLock[] {
  let real = configDir;
  try {
    real = fs.realpathSync(configDir);
  } catch {
    /* not created yet — the CLI falls back to the given path the same way */
  }
  return [
    { path: path.join(configDir, '.oauth_refresh.lock'), staleMs: 60_000 },
    { path: `${real}.lock`, staleMs: 60_000 },
  ];
}

/** The lock a config save holds. */
export function globalConfigLock(globalConfigPath: string): CliLock {
  return { path: `${globalConfigPath}.lock`, staleMs: 10_000 };
}

export class CliLockTimeoutError extends Error {
  constructor(readonly lockPath: string) {
    super(`Claude Code is busy with its sign-in (${path.basename(lockPath)} is held); try again in a moment`);
    this.name = 'CliLockTimeoutError';
  }
}

export interface CliLockOptions {
  /** Give up after this long. */
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const sleepMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function acquire(lock: CliLock, opts: Required<CliLockOptions>): Promise<void> {
  const deadline = opts.now() + opts.timeoutMs;
  let wait = 50;
  for (;;) {
    try {
      fs.mkdirSync(lock.path);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    // Held. Abandoned? (`proper-lockfile`'s own test: mtime older than stale.)
    let mtimeMs: number | null = null;
    try {
      mtimeMs = fs.statSync(lock.path).mtimeMs;
    } catch {
      continue; // released between the mkdir and the stat — try again now
    }
    if (opts.now() - mtimeMs > lock.staleMs) {
      try {
        fs.rmSync(lock.path, { recursive: true, force: true });
      } catch {
        /* someone else took it over first — the next mkdir decides */
      }
      continue;
    }
    if (opts.now() >= deadline) throw new CliLockTimeoutError(lock.path);
    await opts.sleep(wait);
    wait = Math.min(wait * 2, 500);
  }
}

function release(lock: CliLock): void {
  try {
    fs.rmSync(lock.path, { recursive: true, force: true });
  } catch (err) {
    console.error(`[ClaudeAccounts] could not release ${lock.path}:`, err);
  }
}

/**
 * Run `fn` holding every lock in `locks`, taken in order and released in
 * reverse. Pass them in one consistent order everywhere (the pool takes
 * vault locks before live ones) so two holders never wait on each other.
 */
export async function withCliLocks<T>(locks: readonly CliLock[], fn: () => Promise<T> | T, options: CliLockOptions = {}): Promise<T> {
  const opts: Required<CliLockOptions> = {
    timeoutMs: options.timeoutMs ?? 15_000,
    now: options.now ?? Date.now,
    sleep: options.sleep ?? sleepMs,
  };
  const held: CliLock[] = [];
  try {
    for (const lock of locks) {
      await acquire(lock, opts);
      held.push(lock);
    }
    return await fn();
  } finally {
    for (const lock of held.reverse()) release(lock);
  }
}
