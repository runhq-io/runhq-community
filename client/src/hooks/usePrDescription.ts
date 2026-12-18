import { useCallback, useEffect, useState } from 'react';
import type { RepoPullRequest } from '@runhq/server-protocol';

/**
 * The PR description as the detail pane sees it.
 *
 * - `idle`    — nothing selected.
 * - `loading` — the single-PR fetch is in flight.
 * - `ready`   — resolved; `body` is null when GitHub has no description.
 * - `error`   — the fetch failed (offline, broker error, version-skewed server).
 */
export type PrDescriptionState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; body: string | null }
  | { status: 'error' };

/** State plus the pull request it describes — the two must move together. */
type Entry = { identity: string | null; state: PrDescriptionState };

/**
 * Which pull request an object IS, for description purposes: its number AND its
 * URL. The number alone is not enough — relinking a project to another
 * repository can land on the same number, and the fetcher's identity does not
 * change on a relink (it is keyed only by project), so #42-of-the-old-repo and
 * #42-of-the-new-repo would look identical. The URL carries owner/repo.
 *
 * The two parts are joined by a plain space — a URL contains none, so the
 * pairing stays unambiguous.
 */
const identityOf = (pull: RepoPullRequest | null): string | null =>
  pull ? `${pull.number} ${pull.url}` : null;

/** What is known about a PR's description before any fetch for it. */
const seed = (pull: RepoPullRequest | null): PrDescriptionState => {
  if (!pull) return { status: 'idle' };
  // `undefined` = this PR object never carried a description; `null` = GitHub
  // has none. Only the former needs a fetch.
  return pull.body === undefined ? { status: 'loading' } : { status: 'ready', body: pull.body };
};

/**
 * Resolves the description (markdown body) of the selected pull request.
 *
 * PR bodies are deliberately absent from the PR *list* — that endpoint crawls
 * the repository's whole PR history, and no list row renders a description (see
 * `RepoPullRequest.body`). So the detail pane fetches the one PR it is showing,
 * through the same single-PR route the `?pr=N` deep link uses.
 *
 * When the PR object already carries a body (`body !== undefined` — it came
 * from that very route, as the deep-link fast path's does) no request is made:
 * the data is already here.
 */
export function usePrDescription(
  fetchPullRequest: (n: number) => Promise<RepoPullRequest | null>,
  pull: RepoPullRequest | null,
): { state: PrDescriptionState; retry: () => void } {
  const number = pull?.number ?? null;
  const known = pull?.body;
  const identity = identityOf(pull);

  const [entry, setEntry] = useState<Entry>(() => ({ identity, state: seed(pull) }));
  const [reloadKey, setReloadKey] = useState(0);

  // Invalidate at RENDER time, not in an effect: passive effects flush after
  // paint, so an effect-only reset would let the previous pull request's
  // description show for a frame under the newly selected one's title. (Same
  // render-time-ref idiom GitView uses to invalidate PR fetches on a relink.)
  if (entry.identity !== identity) setEntry({ identity, state: seed(pull) });

  useEffect(() => {
    if (number === null || identity === null) return;
    // Only apply to the PR this effect ran for — a fetch that outlives the
    // selection (or a relink onto the same PR number) must not caption another
    // pull request with this one's description.
    const applyTo = (next: PrDescriptionState) =>
      setEntry((prev) => (prev.identity === identity ? { identity, state: next } : prev));

    if (known !== undefined) {
      applyTo({ status: 'ready', body: known });
      return;
    }
    let cancelled = false;
    // Re-resolving a PR whose description is already on screen — the list entry
    // (bodyless) replacing the deep-link object moments after it rendered —
    // keeps what is shown. Blinking it out to a spinner conveys nothing.
    setEntry((prev) => (prev.identity === identity && prev.state.status !== 'error' ? prev : { identity, state: { status: 'loading' } }));
    fetchPullRequest(number)
      .then((pr) => {
        // A server too old to send `body` resolves as "no description" rather
        // than as an error — the surface degrades to what it showed before.
        if (!cancelled) applyTo({ status: 'ready', body: pr?.body ?? null });
      })
      .catch(() => {
        // A failed REFRESH of a description already on screen keeps it; only a
        // failure with nothing to show is worth an error line.
        if (!cancelled) {
          setEntry((prev) =>
            prev.identity !== identity || prev.state.status === 'ready' ? prev : { identity, state: { status: 'error' } },
          );
        }
      });
    return () => { cancelled = true; };
  }, [fetchPullRequest, number, identity, known, reloadKey]);

  const retry = useCallback(() => setReloadKey((k) => k + 1), []);
  return { state: entry.state, retry };
}
