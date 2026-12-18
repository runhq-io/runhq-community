import { useState, useEffect, useCallback } from 'react';
import type { GithubLinkHealth } from '@runhq/server-protocol';
import { fetchProjectGithubHealth } from '../api/githubApi';

/**
 * Live health of a project's GitHub link — whether it can actually push and open
 * pull requests right now, versus merely having a stored link row. Surfaces the
 * "link is broken — reconnect" state so a silently-broken connection (e.g. a repo
 * that lost its git-token grant) stops masquerading as "Connected" while finished
 * jobs quietly fail to open PRs.
 *
 * Pass `enabled=false` (e.g. when the project isn't linked) to skip the check.
 * `health` stays null until the first check settles or while disabled — callers
 * should treat null as "unknown", not "broken", so the banner never flashes on
 * open or on a transient error.
 */
export function useProjectGithubHealth(
  projectId: string,
  enabled: boolean,
): { health: GithubLinkHealth | null; refresh: () => void } {
  const [health, setHealth] = useState<GithubLinkHealth | null>(null);
  const [nonce, setNonce] = useState(0);
  const refresh = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    if (!enabled) { setHealth(null); return; }
    let cancelled = false;
    fetchProjectGithubHealth(projectId)
      .then((h) => { if (!cancelled) setHealth(h ?? null); })
      // A transport/permission error is not evidence the link is broken — keep
      // it "unknown" rather than alarming the user.
      .catch(() => { if (!cancelled) setHealth(null); });
    return () => { cancelled = true; };
  }, [projectId, enabled, nonce]);

  return { health, refresh };
}
