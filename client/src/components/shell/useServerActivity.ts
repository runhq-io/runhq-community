import { useCallback, useState } from 'react';
import { IS_COMMUNITY } from '@runhq/ui/edition/edition';
import { fetchServerActivity, type ServerActivity } from '@/api/serverActivityApi';
import { useOnScreenPoll } from '@/hooks/useOnScreenPoll';

/**
 * How often the rail re-reads its badges: the pace of what they show (a
 * deploy starting, an agent picking up a job). The machine state behind the
 * online dot is kept current on the BE by the workspace's own heartbeats
 * (be providerFactsCache.ts), so this poll never makes the BE ask Fly.
 */
export const SERVER_ACTIVITY_POLL_MS = 15_000;

/**
 * Live per-server badges for the rail (online, deploying, agents working),
 * keyed by server id. Polls only while this copy of the app is on screen
 * (useOnScreenPoll) and re-reads the moment it is again; a failed poll keeps
 * the last answer on screen. Empty until the first answer lands — the rail
 * falls back to the server list's own status meanwhile. `enabled: false` (no
 * rail on screen) stops polling. Community: never polls (no cloud API).
 */
export function useServerActivity(enabled: boolean): ReadonlyMap<string, ServerActivity> {
  const [activity, setActivity] = useState<ReadonlyMap<string, ServerActivity>>(() => new Map());

  const load = useCallback(async () => {
    try {
      const rows = await fetchServerActivity();
      setActivity(new Map(rows.map((r) => [r.serverId, r])));
    } catch (err) {
      console.warn('[ServerRail] Could not refresh server activity:', err);
    }
  }, []);
  // The badges are the cloud API's (cloud-DB mirrors); Community has none, and its one server's status is its own.
  useOnScreenPoll(load, SERVER_ACTIVITY_POLL_MS, enabled && !IS_COMMUNITY);

  return activity;
}
