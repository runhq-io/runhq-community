import { useMemo } from 'react';
import { create } from 'zustand';
import type { PrMergeInFlight } from '@runhq/server-protocol';
import { useAuthStore } from '../stores/authStore';

/**
 * Who is merging, and did it fail — keyed by the PULL REQUEST, not by the view
 * that started it.
 *
 * A merge is a property of the pull request: it takes seconds to tens of seconds
 * (GitHub's merge round-trip plus the workspace's local base-branch
 * fast-forward, which fetches from origin), and while it runs the same PR is on
 * screen in several places at once — the job header, the task panel, the Git
 * tab's PR list, the ship cockpit row. Every one of those surfaces used to hold
 * its OWN `useState` in-flight flag, and `JobView` / `TodoDetailPanel` went
 * further and *reset* theirs whenever the viewed job/task changed. So switching
 * jobs mid-merge and coming back showed a fresh, enabled "Merge" button for a
 * pull request that was still merging — the spinner vanished, the button invited
 * a second click that GitHub could only refuse, and the PR silently flipped to
 * "Merged" a while later when the broadcast landed. The button was lying about
 * whether it was processing.
 *
 * Holding that state here fixes it at the source: the flag outlives any view, so
 * it survives a job switch, a tab switch, and an unmount, and every surface
 * showing the PR agrees. {@link runPrMerge} is the only way to start one, which
 * also makes double-merging structurally impossible rather than merely unlikely.
 *
 * Scope note: this is session state, so a full page reload still drops an
 * in-flight merge. The server closes that window on its own — it broadcasts
 * `pr:linked {state:'merged'}` and `branch-status:invalidated` the moment the
 * merge lands, so a reloaded client converges on the truth within a poll.
 */

/** Identity of the pull request a merge belongs to. */
export interface PrMergeRef {
  /** The workspace the project lives in — the ship cockpit shows several at once. */
  serverId: string | null;
  projectId: string;
  prNumber: number;
}

export interface PrMergeState {
  /** OUR merge, started in this browser. Drives the instant optimistic spinner. */
  localMerging: boolean;
  /**
   * A merge the SERVER says is running — ours echoed back, or somebody else's.
   * This is what survives a page reload and what makes another user's merge
   * visible here.
   */
  serverInFlight: { userId: string | null; userName: string | null } | null;
  /** Why the last attempt failed, or null. Cleared when a new attempt starts. */
  error: string | null;
  /**
   * The server's machine-readable code for that failure, when it sent one —
   * e.g. `MERGE_UNCONFIRMED_CODE`, which tells a GitHub outage apart from a
   * refusal. Always null alongside a null `error`.
   */
  errorCode: string | null;
}

/** What components read: the two sources of truth already reconciled. */
export interface PrMergeView {
  /** Busy if either we or the server says so — ours shows before the echo. */
  merging: boolean;
  /** Who the server says is merging. null when unattributed or nobody is. */
  mergedBy: { userId: string | null; userName: string | null } | null;
  error: string | null;
  errorCode: string | null;
}

/** The outcome of {@link runPrMerge}, so callers never guess what happened. */
export type PrMergeOutcome<T> =
  | { status: 'merged'; result: T }
  | { status: 'failed'; error: Error }
  /** Another surface is already merging this PR — nothing was sent. */
  | { status: 'busy' };

const IDLE_VIEW: PrMergeView = { merging: false, mergedBy: null, error: null, errorCode: null };

/**
 * NUL separator, matching `branchStatusStore`'s `KEY_SEP`: no serverId,
 * projectId or PR number can contain it, so two different refs can never
 * collide on a shared key. Written as the ESCAPE SEQUENCE, never as a literal
 * NUL byte — a raw NUL makes git classify the whole source file as binary, and
 * a binary file shows up in a diff/PR review as no content at all.
 */
const KEY_SEP = '\u0000';

export function prMergeKey(ref: PrMergeRef): string {
  // Project ids are per-workspace, so the workspace has to be part of the key —
  // the ship cockpit renders tickets from several workspaces side by side.
  return `${ref.serverId ?? 'local'}${KEY_SEP}${ref.projectId}${KEY_SEP}${ref.prNumber}`;
}

interface PrMergeStore {
  /** prMergeKey → state, present only while a merge is running or has failed. */
  merges: Map<string, PrMergeState>;
  /**
   * Claim the PR for a merge. Returns false when one is already running —
   * whether that is our own merge or one the SERVER told us about, so another
   * user's merge gates ours too.
   */
  begin(ref: PrMergeRef): boolean;
  /**
   * Apply what the server says about this PR: from the `pr-merge:change` event,
   * and from `pr.mergeInFlight` when a PR list loads (which is what repaints a
   * reloaded page).
   *
   * `undefined` means the SOURCE doesn't report in-flight merges — the BE's
   * cross-server PR listings don't — and must be treated as no information.
   * Clearing on it would wipe a real spinner every time a cockpit-sourced PR
   * landed in the store.
   */
  applyServerState(ref: PrMergeRef, inFlight: PrMergeInFlight | null | undefined): void;
  /** Finish a merge: `null` on success (the entry is dropped), else the reason and the server's code for it. */
  settle(ref: PrMergeRef, error: string | null, errorCode?: string | null): void;
  /**
   * Record (or, with `null`, clear) a merge-related failure without starting or
   * ending a merge — e.g. the "resolve conflicts in a job" dispatch that the
   * merge-failure chip offers, whose own failure belongs in the same place.
   */
  setError(ref: PrMergeRef, message: string | null): void;
}

/** Map setter returning a fresh Map so Zustand's identity check fires. */
function withEntry(map: Map<string, PrMergeState>, key: string, value: PrMergeState | null): Map<string, PrMergeState> {
  const next = new Map(map);
  if (value === null) next.delete(key);
  else next.set(key, value);
  return next;
}

export const usePrMergeStore = create<PrMergeStore>((set, get) => ({
  merges: new Map(),

  begin: (ref) => {
    const key = prMergeKey(ref);
    const cur = get().merges.get(key);
    // Gates on OUR OWN request only, deliberately. The server is the authority
    // on concurrent merges and refuses them with an honest 409 naming the
    // holder, so gating here on somebody else's flag too would buy nothing —
    // and would let one lost release event refuse every retry until the next
    // poll. The BUTTON is still disabled while anyone is merging (see the
    // `merging` view); this is only the last-ditch guard behind it.
    if (cur?.localMerging) return false;
    // A fresh attempt clears the previous failure — the chip must not outlive the
    // attempt it described.
    set((s) => ({ merges: withEntry(s.merges, key, { localMerging: true, serverInFlight: null, error: null, errorCode: null }) }));
    return true;
  },

  applyServerState: (ref, inFlight) => {
    if (inFlight === undefined) return;
    const key = prMergeKey(ref);
    const cur = get().merges.get(key);
    const serverInFlight = inFlight ? { userId: inFlight.userId, userName: inFlight.userName } : null;
    const localMerging = cur?.localMerging ?? false;
    const error = cur?.error ?? null;
    const errorCode = cur?.errorCode ?? null;
    // Nothing left worth remembering — drop the entry rather than keep an idle one.
    if (!localMerging && !serverInFlight && !error) {
      if (cur) set((s) => ({ merges: withEntry(s.merges, key, null) }));
      return;
    }
    set((s) => ({ merges: withEntry(s.merges, key, { localMerging, serverInFlight, error, errorCode }) }));
  },

  settle: (ref, error, errorCode = null) => {
    const key = prMergeKey(ref);
    const cur = get().merges.get(key);
    // Our own request ended — that is all we know. `serverInFlight` is the
    // SERVER's opinion and is left strictly alone, because we are not always in
    // a position to have learned anything about it: this same path runs when the
    // request died with NO response at all (a dropped connection on a merge that
    // can legitimately take 75s), where the server is very probably still
    // merging. Inferring a release there would re-enable the button and assert a
    // failure for a merge about to succeed — and, when somebody else has claimed
    // the PR in the meantime, would wipe their claim off every surface here.
    // The release arrives as an event, or as `mergeInFlight: null` on the next
    // PR read; either way it comes from the server.
    const serverInFlight = cur?.serverInFlight ?? null;
    if (error === null && !serverInFlight) {
      set((s) => ({ merges: withEntry(s.merges, key, null) }));
      return;
    }
    set((s) => ({ merges: withEntry(s.merges, key, { localMerging: false, serverInFlight, error, errorCode: error === null ? null : errorCode }) }));
  },

  setError: (ref, message) => {
    const key = prMergeKey(ref);
    const cur = get().merges.get(key);
    const localMerging = cur?.localMerging ?? false;
    const serverInFlight = cur?.serverInFlight ?? null;
    if (message === null && !localMerging && !serverInFlight) {
      // Dropping the error clears the entry unless a merge is still running.
      if (cur) set((s) => ({ merges: withEntry(s.merges, key, null) }));
      return;
    }
    set((s) => ({ merges: withEntry(s.merges, key, { localMerging, serverInFlight, error: message, errorCode: null }) }));
  },
}));

/**
 * Read one PR's merge state. Safe to call with a `prNumber` of 0 / an empty
 * `projectId` (a branch with no PR yet) — it just reads as idle.
 */
export function usePrMerge(ref: PrMergeRef): PrMergeView {
  const entry = usePrMergeStore((s) => s.merges.get(prMergeKey(ref)));
  return useMemo(() => (entry ? {
    merging: entry.localMerging || !!entry.serverInFlight,
    mergedBy: entry.serverInFlight,
    error: entry.error,
    errorCode: entry.errorCode,
  } : IDLE_VIEW), [entry]);
}

/**
 * Run `merge` as THE merge for this pull request, publishing its in-flight state
 * for every surface and recording the failure reason if it throws.
 *
 * Deliberately free-standing (not a hook) and store-driven via `getState()`, so
 * it keeps running — and still records its outcome — after the view that started
 * it has unmounted, which is exactly the case that used to lose the spinner.
 * `merge` should throw when GitHub declines; a returned value counts as merged.
 */
export async function runPrMerge<T>(ref: PrMergeRef, merge: () => Promise<T>): Promise<PrMergeOutcome<T>> {
  const store = usePrMergeStore.getState();
  if (!store.begin(ref)) return { status: 'busy' };
  try {
    const result = await merge();
    usePrMergeStore.getState().settle(ref, null);
    return { status: 'merged', result };
  } catch (err) {
    const error = err instanceof Error ? err : new Error('Merge failed');
    // GithubApiError carries the server's `code`; any other throw has none.
    const code = (err as { code?: unknown } | null)?.code;
    usePrMergeStore.getState().settle(ref, error.message || 'Merge failed', typeof code === 'string' ? code : null);
    return { status: 'failed', error };
  }
}

/**
 * The Merge button's label while somebody ELSE is merging — or `undefined` when
 * the merge is ours, or nobody's, or unattributed.
 *
 * Shared so every surface showing the same pull request says the same thing: a
 * button that reads "Merging…" in one pane and "Alex is merging…" in another is
 * the same class of inconsistency this store was built to end.
 *
 * Blames a person only when it is certain: both ids present and different. A
 * server running with `authMode: 'none'` reports a merge with no user at all,
 * and guessing there would put a stranger's name on your own merge.
 */
export function useMergeBusyLabel(mergedBy: PrMergeView['mergedBy']): string | undefined {
  const currentUserId = useAuthStore((s) => s.user?.id ?? null);
  if (!mergedBy?.userName || !mergedBy.userId || !currentUserId) return undefined;
  return mergedBy.userId === currentUserId ? undefined : `${mergedBy.userName} is merging…`;
}
