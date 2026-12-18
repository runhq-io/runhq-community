import { create } from 'zustand';
import type { AutoMergeStatus } from '@runhq/server-protocol';
import { githubCall } from './githubApi';
import { serverBridge } from '../api/bridge';

/**
 * What "Merge when ready" (the workspace's AutoMergeService) is doing with each
 * branch, in the server's own words.
 *
 * The job header used to re-derive this from its own copies of the project
 * link, the job and the task — and when one of those copies was off, it said
 * nothing at all while a job sat "Done" beside a Merge button for the length of
 * an audit, a fix round and a re-audit. The server is the one deciding, so the
 * header shows what it decided ({@link AutoMergeStatus}), not a guess at it.
 *
 * Freshness: the server pushes `auto-merge:status` whenever its conclusion
 * changes; `ensure` reads it once per branch (and again after
 * {@link STATUS_TTL_MS}, to backstop a push missed while disconnected). A push
 * and a read that cross are settled by `since` — the later conclusion wins.
 */

/** How long a branch's status is served without re-reading on `ensure`. */
const STATUS_TTL_MS = 30_000;

interface StatusEntry {
  /** null when auto-merge has nothing to say (not running on this workspace). */
  status: AutoMergeStatus | null;
  /** null until the first read lands. */
  fetchedAt: number | null;
}

interface AutoMergeStatusState {
  /** `${projectId}\0${branch}` → what auto-merge last said about it. */
  byBranch: Map<string, StatusEntry>;
  /** Read a branch's status if missing or stale; dedupes concurrent callers. */
  ensure: (projectId: string, branch: string, opts?: { force?: boolean }) => Promise<void>;
  /** Ask auto-merge to try again now, with a fresh budget (after GitHub refused). */
  retry: (projectId: string, branch: string) => Promise<void>;
  /** Apply the server's `auto-merge:status` push. */
  apply: (status: AutoMergeStatus) => void;
  /** Subscribe to the server push. Idempotent; returns a teardown. */
  setupListeners: () => () => void;
  /** Drop everything (sign-out / workspace switch). */
  clearAll: () => void;
}

export const autoMergeStatusKey = (projectId: string, branch: string): string => `${projectId}\u0000${branch}`;

const inFlight = new Map<string, Promise<void>>();
/** Bumped by clearAll: a read issued before a workspace switch must not land after it. */
let generation = 0;
let listenersInitialized = false;
let unsubscribers: Array<() => void> = [];

/** The later conclusion wins, whichever arrived last. */
function newer(held: AutoMergeStatus | null | undefined, incoming: AutoMergeStatus | null): AutoMergeStatus | null {
  if (!held || !incoming) return incoming ?? held ?? null;
  return incoming.since >= held.since ? incoming : held;
}

export const useAutoMergeStatusStore = create<AutoMergeStatusState>((set, get) => ({
  byBranch: new Map(),

  ensure: async (projectId, branch, opts) => {
    if (!projectId || !branch) return;
    const key = autoMergeStatusKey(projectId, branch);
    const entry = get().byBranch.get(key);
    const fresh = entry?.fetchedAt != null && Date.now() - entry.fetchedAt < STATUS_TTL_MS;
    if (fresh && !opts?.force) return;
    const existing = inFlight.get(key);
    if (existing) return existing;

    const issuedAt = generation;
    const slot: { promise?: Promise<void> } = {};
    const run = (async () => {
      try {
        const status = await githubCall<AutoMergeStatus | null>(
          'GET', `/api/projects/${projectId}/github/auto-merge?branch=${encodeURIComponent(branch)}`,
        );
        if (issuedAt !== generation) return;
        set((s) => {
          const byBranch = new Map(s.byBranch);
          byBranch.set(key, { status: newer(s.byBranch.get(key)?.status, status ?? null), fetchedAt: Date.now() });
          return { byBranch };
        });
      } catch {
        // An older workspace without the route, or a transient failure: keep what
        // we hold. Settle a first read as "nothing to say" so it isn't retried
        // on every render; the TTL brings the next attempt.
        if (issuedAt !== generation) return;
        set((s) => {
          const byBranch = new Map(s.byBranch);
          byBranch.set(key, { status: s.byBranch.get(key)?.status ?? null, fetchedAt: Date.now() });
          return { byBranch };
        });
      } finally {
        if (inFlight.get(key) === slot.promise) inFlight.delete(key);
      }
    })();
    slot.promise = run;
    inFlight.set(key, run);
    return run;
  },

  retry: async (projectId, branch) => {
    const issuedAt = generation;
    const status = await githubCall<AutoMergeStatus | null>(
      'POST', `/api/projects/${projectId}/github/auto-merge/retry`, { branch },
    );
    if (issuedAt !== generation || !status) return;
    get().apply(status);
  },

  apply: (status) => {
    if (!status?.projectId || !status.branch) return;
    const key = autoMergeStatusKey(status.projectId, status.branch);
    set((s) => {
      const byBranch = new Map(s.byBranch);
      const held = s.byBranch.get(key);
      // A push is the whole truth for its branch: no read is needed to trust it.
      byBranch.set(key, { status: newer(held?.status, status), fetchedAt: held?.fetchedAt ?? Date.now() });
      return { byBranch };
    });
  },

  setupListeners: () => {
    if (listenersInitialized) return () => undefined;
    listenersInitialized = true;
    const github = serverBridge()?.github as { onAutoMergeStatus?: (cb: (p: { status: AutoMergeStatus }) => void) => () => void } | undefined;
    const unsub = github?.onAutoMergeStatus?.(({ status }: { status: AutoMergeStatus }) => get().apply(status));
    if (unsub) unsubscribers.push(unsub);
    // A socket that was down missed pushes: re-read on the next `ensure`.
    set((s) => ({
      byBranch: new Map([...s.byBranch].map(([k, e]) => [k, { ...e, fetchedAt: null }])),
    }));
    return () => {
      unsubscribers.forEach((u) => u());
      unsubscribers = [];
      listenersInitialized = false;
    };
  },

  clearAll: () => {
    generation += 1;
    inFlight.clear();
    set({ byBranch: new Map() });
  },
}));
