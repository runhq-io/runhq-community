import { useState, useEffect } from 'react';
import { fetchProjectLink } from '../api/githubApi';

/**
 * Lightweight read-only signal for whether a project is connected to GitHub
 * (i.e. has a linked installation + repo). Unlike {@link useProjectGithub} —
 * which wires up the full set of PR/audit callbacks — this only fetches the
 * link and exposes a boolean, for UI that gates a single control on the
 * connection (e.g. the "Run on an isolated branch" checkbox, which can only
 * open a pull request when the repo is connected).
 *
 * `loading` is true until the first fetch settles; callers should treat that
 * window as "unknown" rather than "not connected" so a connected project's
 * control isn't briefly disabled on open.
 *
 * `reread`: a value whose change reads the link again — a kept-alive surface
 * passes something that changes when it comes back on screen, since the link
 * may have been made in Settings meanwhile. A re-read keeps the answer held
 * until the new one is in; only a different project starts over at `loading`.
 */
export function useProjectGithubLinked(projectId: string, reread?: unknown): { linked: boolean; loading: boolean } {
  const [linked, setLinked] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setLinked(false);
    setLoading(true);
  }, [projectId]);

  useEffect(() => {
    let cancelled = false;
    fetchProjectLink(projectId)
      .then((link) => { if (!cancelled) setLinked(!!link); })
      .catch(() => { if (!cancelled) setLinked(false); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [projectId, reread]);

  return { linked, loading };
}
