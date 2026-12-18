/**
 * Which coding agents this workspace is signed in to — read from the same
 * server-scope sign-in routes the chat dock's agent picker signs them in with
 * (`/api/coders/{claude,codex}/status`, through `claudeLoginAdapter('server')`
 * / `codexLoginAdapter('server')`). Server scope is the right one: a job's
 * coder runs on the workspace's login, not on any chat's.
 *
 * "Signed in" is the CLI's own `loggedIn` answer, never the fact a request
 * returned; a request that failed (not connected, refused for a member
 * without `manage_agent`, an older server) is `unknown`, not signed out.
 *
 * Asked on mount and again on `refresh()` — sign-in can change under an open
 * page (the person signs Codex in from a job, or in another tab), so a caller
 * re-asks at the moment it shows the answer. A refresh keeps the last answer
 * on screen rather than flashing back to "checking"; only the newest answer
 * is ever applied.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { claudeLoginAdapter, codexLoginAdapter, type CoderLoginResult } from '@runhq/ui';
import { BUILD_CODERS, type BuildCoderId } from './coders';
import { uniformAvailability, type CoderAvailability, type CoderSignIn } from './coderAvailability';

type StatusCall = () => Promise<CoderLoginResult<{ loggedIn: boolean }, unknown>>;

/**
 * Each roster coder's status call. A `Record` over `BuildCoderId`, so a coder
 * added to the roster without a way to ask its sign-in does not compile. The
 * adapters read the bridge at call time, so building them once is safe.
 */
const STATUS_CALLS: Record<BuildCoderId, StatusCall> = {
  'claude-code': claudeLoginAdapter('server').status,
  codex: codexLoginAdapter('server').status,
};

export function signInFromResult(result: CoderLoginResult<{ loggedIn: boolean }, unknown> | undefined): CoderSignIn {
  if (!result?.success || !result.status) return 'unknown';
  return result.status.loggedIn ? 'signed-in' : 'signed-out';
}

async function readSignIn(coder: BuildCoderId): Promise<CoderSignIn> {
  try {
    return signInFromResult(await STATUS_CALLS[coder]());
  } catch {
    return 'unknown';
  }
}

/** Every roster coder's sign-in, read now, once. */
export async function readCoderAvailability(): Promise<CoderAvailability> {
  const entries = await Promise.all(BUILD_CODERS.map(async ({ id }) => [id, await readSignIn(id)] as const));
  return Object.fromEntries(entries) as Record<BuildCoderId, CoderSignIn>;
}

export interface CoderAvailabilityState {
  availability: CoderAvailability;
  /** Re-ask every coder's sign-in. */
  refresh(): void;
}

export function useCoderAvailability(): CoderAvailabilityState {
  const [availability, setAvailability] = useState<CoderAvailability>(() => uniformAvailability('checking'));
  // The newest read per coder: an older answer landing after a newer one is
  // dropped, so a slow first read can never overwrite a fresh re-check.
  const latest = useRef<Partial<Record<BuildCoderId, number>>>({});
  const mounted = useRef(true);

  const refresh = useCallback(() => {
    for (const { id } of BUILD_CODERS) {
      const seq = (latest.current[id] ?? 0) + 1;
      latest.current[id] = seq;
      void readSignIn(id).then((signIn) => {
        if (!mounted.current || latest.current[id] !== seq) return;
        setAvailability((prev) => (prev[id] === signIn ? prev : { ...prev, [id]: signIn }));
      });
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    refresh();
    return () => {
      mounted.current = false;
    };
  }, [refresh]);

  return { availability, refresh };
}
