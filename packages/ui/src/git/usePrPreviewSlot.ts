import { useCallback, useEffect, useRef, useState } from 'react';
import type { PrPreviewStatePayload } from '@runhq/server-protocol';
import { fetchPrPreviewState } from './prPreviewApi';
import { serverBridge } from '../api/bridge';

/**
 * The workspace's single PR-preview slot.
 *
 * A workspace server runs at most one PR preview (PrPreviewService caps it at
 * one) and a workspace is team-shared — so "which worktree is being previewed"
 * has exactly one answer at a time, and every preview control needs it, not
 * just the control for the branch that happens to hold it. The previous
 * per-branch state in PrPreviewButton discarded every payload for another
 * branch, which is precisely why taking the slot looked like nothing happened.
 *
 * The slot is workspace-wide, NOT per-project: `PrPreviewService` holds one
 * `current` across every project on the server, and `GET /projects/:id/
 * pr-preview` returns that global state regardless of the id in the path. So
 * this hook deliberately does not filter by project — a preview held by
 * another project still occupies the slot and starting one here still tears it
 * down, which is exactly the thing that must be visible. Everything is keyed
 * on BOTH projectId and branch, because branch names collide across projects
 * (`main` is not unique) and branch alone would alias.
 *
 * More than one control can be mounted at once (the Pull Requests tab, the job
 * header, and the task detail panel — the last two can even be on screen
 * together, the task modal sitting over its job), so more than one instance of
 * this hook can exist. That is deliberately left as independent subscriptions:
 * each is one GET plus one websocket listener, and they converge on the same
 * reduced state. If the control ever becomes per-row, share the subscription
 * here rather than at the call sites.
 */
export interface SlotState {
  /** The live preview, or null when the slot is free. May belong to any project. */
  active: PrPreviewStatePayload | null;
  /**
   * The most recent still-current displacement, or null. `byProjectId` is null
   * when the server did not report it (older build) — the successor is then
   * matched on branch alone.
   */
  displaced: { projectId: string; branch: string | null; by: string; byProjectId: string | null } | null;
}

export interface PrPreviewSlot extends SlotState {
  /**
   * Fold a locally-observed transition (a start REST response) into the slot.
   * The websocket normally delivers these, but REST can succeed while the
   * socket is reconnecting — without this the UI would silently ignore a
   * successful action until something forced a remount.
   *
   * `since` is a `liveSeq()` snapshot taken before the request: the response is
   * dropped only if a websocket payload for the SAME slot arrived while it was
   * in flight (that payload is strictly newer). Traffic about other slots must
   * not discard it — doing so would leave a successful start invisible.
   */
  apply: (payload: PrPreviewStatePayload, since?: number) => void;
  /**
   * Free the slot after a successful Stop, but only if it is still held by the
   * preview the caller meant to stop. Identity rather than a race token: if
   * someone else took the slot meanwhile theirs must not be erased, and if
   * nothing newer arrived the stop must still take effect even when the socket
   * has gone quiet.
   */
  clearIfCurrent: (projectId: string, branch: string | null) => void;
  /** Snapshot of the live-update counter; pass back to `apply` as `since`. */
  liveSeq: () => number;
}

const EMPTY: SlotState = { active: null, displaced: null };

/**
 * Slot identity. Branch alone aliases across projects.
 *
 * JSON-encoded rather than joined by a separator: it is injective for any
 * input without having to argue about which delimiter can never occur in a
 * project id or a ref name. A NUL was used here originally, which made git
 * classify this entire file as binary and silently hid it from code review.
 */
function slotKey(projectId: string, branch: string | null): string {
  return JSON.stringify([projectId, branch]);
}

/** True when `p` names the preview `cur` believes holds the slot. */
function isOccupant(
  cur: PrPreviewStatePayload | null,
  p: { projectId: string; branch: string | null },
): boolean {
  return !!cur && cur.projectId === p.projectId && cur.branch === p.branch;
}

/**
 * Does `candidate` match the successor recorded in a displacement?
 *
 * `byProjectId` is absent on payloads from a server built before it was added,
 * in which case this degrades to a branch-only match rather than never
 * matching — which would silently drop every notice during a rolling deploy.
 */
function isSuccessor(
  displaced: SlotState['displaced'],
  candidate: { projectId: string; branch: string | null },
): boolean {
  if (!displaced) return false;
  if (displaced.by !== candidate.branch) return false;
  return displaced.byProjectId == null || displaced.byProjectId === candidate.projectId;
}

/**
 * Fold one status payload into the slot.
 *
 * Pure and total so every interleaving is testable without a component. Both
 * fields move together in one reduction — computing them in two independent
 * `setState` calls left the displacement decision unable to see the new
 * `active`. Every transition is validated against what we currently believe
 * rather than applied blindly.
 */
export function reduceSlot(cur: SlotState, p: PrPreviewStatePayload): SlotState {
  if (p.status === 'stopped') {
    // Only free the slot if this teardown is about the preview we believe holds
    // it; a late `stopped` for an already-replaced branch must not evict its
    // successor.
    const active = isOccupant(cur.active, p) ? null : cur.active;

    if (p.stoppedReason === 'replaced' && p.replacedByBranch) {
      const successorHoldsIt =
        !!active &&
        active.branch === p.replacedByBranch &&
        (p.replacedByProjectId == null || active.projectId === p.replacedByProjectId);
      // `active === null` covers both "we just freed it" and "we mounted after
      // the swap began". Accepting the latter is deliberate: `pr-preview:status`
      // has no replay buffer (unlike claude-code sessions and terminal resizes)
      // and rides one ordered socket, so a teardown cannot arrive long stale.
      if (active === null || successorHoldsIt) {
        return {
          active,
          displaced: {
            projectId: p.projectId,
            branch: p.branch,
            by: p.replacedByBranch,
            byProjectId: p.replacedByProjectId ?? null,
          },
        };
      }
    }

    // The notice explains who holds the slot; once the successor itself stops,
    // it no longer explains anything current.
    return { active, displaced: isSuccessor(cur.displaced, p) ? null : cur.displaced };
  }

  // A displacement record only explains the CURRENT occupant: "A was replaced
  // by B" is worth showing exactly while B still holds the slot. Once anyone
  // else takes it — including A itself coming back — the record is stale.
  return { active: p, displaced: isSuccessor(cur.displaced, p) ? cur.displaced : null };
}

export function usePrPreviewSlot(projectId: string): PrPreviewSlot {
  const [state, setState] = useState<SlotState>(EMPTY);
  // The initial GET and the websocket race: a slow GET must never overwrite a
  // transition that already arrived on the socket (or one we applied locally).
  const sawLiveUpdate = useRef(false);
  // Live-update counter, plus the counter value at which each slot last
  // changed. Only same-slot traffic supersedes a REST response.
  const seq = useRef(0);
  const lastSeqByKey = useRef(new Map<string, number>());
  const liveSeq = useCallback(() => seq.current, []);

  const apply = useCallback((payload: PrPreviewStatePayload, since?: number) => {
    if (since !== undefined) {
      const last = lastSeqByKey.current.get(slotKey(payload.projectId, payload.branch)) ?? 0;
      if (last > since) return; // a newer event for this same slot already landed
    }
    sawLiveUpdate.current = true;
    setState((cur) => reduceSlot(cur, payload));
  }, []);

  const clearIfCurrent = useCallback((ownerProjectId: string, branch: string | null) => {
    sawLiveUpdate.current = true;
    setState((cur) => {
      const target = { projectId: ownerProjectId, branch };
      const holdsIt = isOccupant(cur.active, target);
      const wasSuccessor = isSuccessor(cur.displaced, target);
      if (!holdsIt && !wasSuccessor) return cur;
      return {
        active: holdsIt ? null : cur.active,
        // Same rule as a `stopped` event: a notice whose successor just stopped
        // no longer explains anything.
        displaced: wasSuccessor ? null : cur.displaced,
      };
    });
  }, []);

  useEffect(() => {
    let alive = true;
    sawLiveUpdate.current = false;
    lastSeqByKey.current.clear();
    setState(EMPTY);

    fetchPrPreviewState(projectId)
      .then((s) => {
        if (!alive || sawLiveUpdate.current || !s) return;
        setState((cur) => reduceSlot(cur, s));
      })
      .catch(() => {
        /* the controls just render as idle */
      });

    const unsub = serverBridge()?.github?.onPrPreviewStatus?.((payload) => {
      if (!alive) return;
      sawLiveUpdate.current = true;
      seq.current += 1;
      lastSeqByKey.current.set(slotKey(payload.projectId, payload.branch), seq.current);
      setState((cur) => reduceSlot(cur, payload));
    });

    return () => {
      alive = false;
      unsub?.();
    };
    // `projectId` only selects which server the GET addresses; the slot itself
    // is workspace-wide, so payloads are never filtered by it.
  }, [projectId]);

  return { active: state.active, displaced: state.displaced, apply, clearIfCurrent, liveSeq };
}
