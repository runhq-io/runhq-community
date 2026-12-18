import { useEffect, useState } from 'react';
import { IS_COMMUNITY } from '@runhq/ui/edition/edition';
import { fetchServerActivity, type ServerActivity } from '@/api/serverActivityApi';

/**
 * How often the rail re-reads its badges. Matches the BE's machine-state
 * cache freshness (15 s), so a poll never asks for state fresher than the
 * cache can give.
 */
export const SERVER_ACTIVITY_POLL_MS = 15_000;

/**
 * Live per-server badges for the rail (online, deploying, agents working),
 * keyed by server id. Polls while the tab is visible and re-reads the moment
 * it becomes visible again; a failed poll keeps the last answer on screen.
 * Empty until the first answer lands — the rail falls back to the server
 * list's own status meanwhile. `enabled: false` (no rail on screen) stops polling. Community: never polls (no cloud API).
 */
export function useServerActivity(enabled: boolean): ReadonlyMap<string, ServerActivity> {
  const [activity, setActivity] = useState<ReadonlyMap<string, ServerActivity>>(() => new Map());

  useEffect(() => {
    // The badges are the cloud API's (cloud-DB mirrors); Community has none, and its one server's status is its own.
    if (!enabled || IS_COMMUNITY) return;
    let cancelled = false;
    let inFlight = false;
    const load = async () => {
      if (inFlight || document.visibilityState !== 'visible') return;
      inFlight = true;
      try {
        const rows = await fetchServerActivity();
        if (!cancelled) setActivity(new Map(rows.map((r) => [r.serverId, r])));
      } catch (err) {
        console.warn('[ServerRail] Could not refresh server activity:', err);
      } finally {
        inFlight = false;
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), SERVER_ACTIVITY_POLL_MS);
    const onVisible = () => void load();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [enabled]);

  return activity;
}
