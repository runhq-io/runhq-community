/**
 * useTicketMerge — merge state + action for one cockpit ticket. Merge never
 * requires workspace enrichment: the mirrored overview payload already knows
 * the open PR, and the owning server's session is minted lazily inside `run`
 * (cached instantly when the project is selected and reachable, minted on
 * demand otherwise — one server, one explicit action).
 *
 * The enriched PR list refines that baseline when it has loaded (`pullsReady`):
 * the live `pull` is then authoritative — its absence means the PR is no
 * longer open, and its draft/base/head fields drive the button. While the list
 * is absent, loading, or failed (All-projects mode, a sleeping server, a
 * GitHub hiccup) the button renders from the payload's PR state instead —
 * a read failure must never take merge away.
 *
 * On success the row flips to a local "merged" state and `onMerged` refetches
 * the overview.
 */
import { useCallback, useMemo, useState } from 'react';
import { MERGE_UNCONFIRMED_CODE, type RepoPullRequest } from '@runhq/server-protocol';
import type { ShipTicket } from '@/lib/shipOverview';
import { getWorkspaceConn } from '@/lib/serverSessions';
import { mergeProjectPull, type MergeMethod } from '@/lib/workspaceShip';
import { usePrMerge, usePrMergeStore, runPrMerge } from '@/stores/prMergeStore';

export interface TicketMerge {
  /** Whether a MergeButton should render at all. */
  available: boolean;
  busy: boolean;
  merged: boolean;
  /** Last failure message; cleared on the next attempt. */
  error: string | null;
  /** GitHub failed the merge on its side (not a refusal) — see `MERGE_UNCONFIRMED_CODE`. */
  unconfirmed: boolean;
  /** Clear the failure message — wired to the error chip's dismiss. */
  dismissError: () => void;
  run: (method: MergeMethod) => Promise<void>;
}

export function useTicketMerge(
  ticket: ShipTicket,
  target: { serverId: string; projectId: string; pull?: RepoPullRequest; pullsReady: boolean },
  onMerged: () => void,
): TicketMerge {
  const [merged, setMerged] = useState(false);

  const { serverId, projectId, pull, pullsReady } = target;
  const pr = ticket.pr;
  // In-flight + failure state lives against the PULL REQUEST, not this row, so a
  // merge started here keeps its spinner when the overview refetches (or the row
  // is re-keyed) and can't be fired twice from two surfaces — see `prMergeStore`.
  const mergeRef = useMemo(
    () => ({ serverId, projectId, prNumber: pr?.number ?? 0 }),
    [serverId, projectId, pr?.number],
  );
  const { merging: busy, error, errorCode } = usePrMerge(mergeRef);
  const available =
    !!pr &&
    (pullsReady
      ? pull?.state === 'open' // enriched list loaded: the live PR object is authoritative
      : pr.state === 'open'); // otherwise: trust the mirrored overview, mint on click

  const run = useCallback(
    async (method: MergeMethod) => {
      if (!pr) return;
      const outcome = await runPrMerge(mergeRef, async () => {
        const conn = await getWorkspaceConn(serverId);
        const res = await mergeProjectPull(conn, projectId, pr.number, method, {
          baseRef: pull?.baseRef,
          // Unenriched, the overview carries the PR's head branch as repoBranch.
          headRef: pull?.headRef ?? pr.repoBranch ?? undefined,
        });
        if (!res?.merged) throw new Error(res?.message || 'GitHub refused the merge');
        return res;
      });
      if (outcome.status !== 'merged') return;
      setMerged(true);
      onMerged();
    },
    [pr, mergeRef, serverId, projectId, pull?.baseRef, pull?.headRef, onMerged],
  );

  const dismissError = useCallback(
    () => usePrMergeStore.getState().setError(mergeRef, null),
    [mergeRef],
  );

  return { available: available && !merged, busy, merged, error, unconfirmed: errorCode === MERGE_UNCONFIRMED_CODE, dismissError, run };
}
