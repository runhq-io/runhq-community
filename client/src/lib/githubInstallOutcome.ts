/**
 * Cross-window channel for the outcome of a GitHub App install popup.
 *
 * The popup navigates through github.com, whose COOP:same-origin severs
 * `window.opener` — so the page that opened it (GithubRepoPicker) cannot be
 * called back directly and instead polls the server for a new account. That poll
 * can only ever observe SUCCESS: when GitHub files an installation *request* for
 * an org owner to approve, no account will ever appear, and the picker used to
 * conclude "didn't complete" — the same false failure the landing page showed.
 *
 * The popup's landing page (/github/installed) is same-origin with the opener,
 * so it publishes the real outcome here and the picker reads it on each poll
 * tick. localStorage (rather than postMessage/BroadcastChannel) because it
 * survives the opener being severed, needs no live handle to either window, and
 * is readable by a poll that is already running.
 */

export type GithubInstallOutcome = 'installed' | 'pending' | 'error';

const KEY = 'runhq.github.installOutcome';

interface StoredOutcome {
  outcome: GithubInstallOutcome;
  /** When the popup published it — lets a reader ignore a previous run's result. */
  at: number;
}

function isOutcome(v: unknown): v is GithubInstallOutcome {
  return v === 'installed' || v === 'pending' || v === 'error';
}

/** Called by the popup's landing page to report how the install flow ended. */
export function publishInstallOutcome(outcome: GithubInstallOutcome): void {
  try {
    const payload: StoredOutcome = { outcome, at: Date.now() };
    window.localStorage.setItem(KEY, JSON.stringify(payload));
  } catch {
    // Storage disabled/full (e.g. Safari private mode). The opener falls back to
    // its own timeout, which is exactly the pre-existing behaviour.
  }
}

/**
 * Read an outcome published at or after `since` (the moment the popup was
 * opened), so a stale result from an earlier attempt is never mistaken for this
 * one. Returns null when there's nothing fresh to report.
 */
export function readInstallOutcome(since: number): GithubInstallOutcome | null {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredOutcome>;
    if (!isOutcome(parsed?.outcome) || typeof parsed.at !== 'number') return null;
    return parsed.at >= since ? parsed.outcome : null;
  } catch {
    return null;
  }
}

/** Drop any recorded outcome (called before opening a popup, and once consumed). */
export function clearInstallOutcome(): void {
  try {
    window.localStorage.removeItem(KEY);
  } catch {
    // Nothing to clean up if storage is unavailable.
  }
}
