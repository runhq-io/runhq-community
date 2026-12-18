/**
 * PreviewNotificationService — who to tell about preview-slot transitions.
 *
 * Two events leave the workspace here, both delivered through the BE's
 * cross-server notification platform (bell, browser popup, mobile push —
 * gated by each recipient's own preferences; the BE emits no email for
 * preview events, they go stale within the hour):
 *
 *  - `preview_taken`  — a teammate's start displaced the recipient's running
 *    preview. Sent to the displaced preview's starter, never to someone who
 *    displaced themselves.
 *  - `preview_freed`  — the workspace's worktree-preview capacity returned to
 *    rest. Sent to every user who pressed "Notify me when it's free", except
 *    the user whose own action freed it.
 *  - `preview_waiting` — a teammate just started waiting on the recipient's
 *    running preview. Previews never die on a timer, so the occupant must
 *    be able to feel the queue forming behind them.
 *
 * Watches are persisted (`preview_slot_watches`) rather than held in memory:
 * a server restart tears every preview down — which IS the slot becoming
 * free — so pending watches must survive it and fire on boot
 * (`fireBootPending`).
 *
 * Consumption is SYNCHRONOUS with the freed transition: the row is deleted
 * before anything awaits, so no client refetch and no second freed event can
 * ever observe a watch that is mid-consumption — the race family that an
 * async consume breeds (sticky "Watching" under a slow BE, double-send
 * dedupe, missed-event replay) has no state to live in. A FAILED send
 * compensates by restoring the row, but only while the user's watch EPOCH is
 * unchanged since the consumption (see `watchEpoch`) — a restore landing
 * after the user re-watched, cancelled, or was consumed by a later
 * transition would resurrect a dead intent. A BE outage therefore still
 * retries on the next freed transition. Accepted narrow window: a process
 * crash between the delete and the send loses that one ping.
 *
 * Sending is strictly best-effort: every BE call is caught and logged. A
 * notification outage must never fail a preview start or stop.
 */

import { eq } from 'drizzle-orm';
import type { PrPreviewStopReason } from '@runhq/server-protocol';
import type { DrizzleDb } from '../../db/index.js';
import { previewSlotWatches } from '../../db/schema.js';

/** What the BE needs to mint one preview notification. */
export interface PreviewNotificationInput {
  /** Recipient. Must be a member of this workspace server (BE re-checks). */
  userId: string;
  eventType: 'preview_freed' | 'preview_taken' | 'preview_waiting';
  /** Subject line shown as the notification's main text. */
  title: string;
  projectId: string;
  projectName: string;
  /** Deep-link target job, when the event has one. */
  jobId: string | null;
}

export interface PreviewTakenEvent {
  /** Starter of the preview that was displaced — the recipient. */
  userId: string;
  projectId: string;
  jobId: string | null;
  branch: string;
  byBranch: string;
  /** Job behind {@link byBranch}, for a human title in the copy. */
  byJobId: string | null;
  /** Display name of whoever took the slot; null when unknown. */
  byUserName: string | null;
  /** User who took the slot — suppresses self-notification. */
  byUserId: string | null;
}

export interface SlotFreedEvent {
  /** Project whose occupant ended (context for the freed message). */
  projectId: string;
  /** Branch that just ended; null when unknown (boot-pending flush). */
  endedBranch: string | null;
  /** Job that just ended, for a human title in the copy. */
  endedJobId: string | null;
  /** WHY it ended — words the notification honestly. Null on the boot flush. */
  reason: PrPreviewStopReason | null;
  /** User whose action freed the slot, if any — excluded from recipients. */
  actorUserId: string | null;
  /**
   * Starter of the preview that just ended — also excluded: your own preview
   * ending is not news about slot availability you were waiting on.
   */
  endedStartedByUserId: string | null;
}

/**
 * Honest one-clause endings per stop reason — "finished" would misstate most.
 * Shared with the preview page's occupancy popup (previewOccupancy.ts) so a
 * notification and the page tell the same story about the same ending.
 */
export function freedDetail(branch: string, reason: PrPreviewStopReason | null): string {
  switch (reason) {
    case 'manual':           return `${branch} was stopped`;
    case 'idle':             return `${branch} went idle`;
    case 'ttl':              return `${branch} reached its time limit`;
    case 'pr_closed':        return `${branch}'s PR was merged or closed`;
    case 'worktree_deleted': return `${branch}'s worktree was removed`;
    default:                 return `${branch} ended`;
  }
}

export interface PreviewNotificationServiceDeps {
  db: DrizzleDb;
  /** Ships one notification to the BE. Implemented by CanonicalTaskApiClient. */
  send: (input: PreviewNotificationInput) => Promise<void>;
  /** Resolves a project's human-readable name for the notification context line. */
  projectName: (projectId: string) => string | null;
  /**
   * Human label for a job — its ticket/job title. Branch names like
   * `ticket-e0000053` are illegible in notification copy; the title is what
   * a teammate recognises. Null → the caller falls back to the branch.
   */
  jobLabel?: (jobId: string) => string | null;
  now?: () => number;
}

export class PreviewNotificationService {
  private readonly now: () => number;
  /**
   * Per-user monotonic epoch, bumped on EVERY change to that user's watch
   * state (watch, unwatch — which consumption and cancellation both funnel
   * through). A failed send's compensating restore only applies while the
   * epoch it captured is still current: if the user re-watched, cancelled,
   * started a preview, or a later transition consumed a newer watch while
   * the send was in flight, the restore would resurrect a watch the world
   * has moved past — so it must not happen. In-memory is correct here: the
   * restore itself only lives within one process (a crash during the send
   * is the already-accepted lost-ping window).
   */
  private readonly watchEpoch = new Map<string, number>();
  /**
   * (watcher → occupancy) pairs already pinged with preview_waiting. One ping
   * per watcher per occupancy: toggling the bell off and on again must not
   * let anyone spam the occupant with fresh notifications. In-memory — a
   * restart also resets the occupancy itself.
   */
  private readonly waitingPinged = new Map<string, string>();

  private bumpEpoch(userId: string): number {
    const next = (this.watchEpoch.get(userId) ?? 0) + 1;
    this.watchEpoch.set(userId, next);
    return next;
  }

  constructor(private readonly deps: PreviewNotificationServiceDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  /**
   * Display label for a job: its ticket title (ellipsized so a long title
   * cannot swallow the sentence around it), else the branch fallback.
   */
  private labelFor(jobId: string | null, fallback: string): string {
    const title = jobId ? this.deps.jobLabel?.(jobId) ?? null : null;
    if (!title) return fallback;
    const trimmed = title.trim();
    return trimmed.length > 48 ? `${trimmed.slice(0, 47)}\u2026` : trimmed;
  }

  // ── watch registry ─────────────────────────────────────────────────────────

  /**
   * Register `userId` to be pinged when the slot frees. Idempotent; a repeat
   * from a new project/job context re-points the existing watch there.
   * Returns whether this created a NEW watch (vs re-pointing an existing
   * one) — a new watch is what triggers the "someone is waiting on you"
   * ping to the occupant; a re-point must not re-ping.
   */
  watch(userId: string, projectId: string, jobId: string | null, userName: string | null = null): { created: boolean } {
    const existed = this.isWatching(userId);
    this.bumpEpoch(userId);
    this.deps.db
      .insert(previewSlotWatches)
      .values({ userId, projectId, jobId, userName, createdAt: this.now() })
      .onConflictDoUpdate({
        target: previewSlotWatches.userId,
        set: { projectId, jobId, userName, createdAt: this.now() },
      })
      .run();
    return { created: !existed };
  }

  /** How many users currently have a pending watch (workspace-wide). */
  watchCount(): number {
    return this.deps.db.select().from(previewSlotWatches).all().length;
  }

  /**
   * WHO is waiting, oldest first — the occupant deserves names, not just a
   * number. `since` lets the UI say how long each has been waiting.
   */
  watchList(): Array<{ userId: string; name: string | null; since: number }> {
    return this.deps.db
      .select()
      .from(previewSlotWatches)
      .all()
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((w) => ({ userId: w.userId, name: w.userName ?? null, since: w.createdAt }));
  }

  unwatch(userId: string): void {
    this.bumpEpoch(userId);
    this.deps.db.delete(previewSlotWatches).where(eq(previewSlotWatches.userId, userId)).run();
  }

  isWatching(userId: string): boolean {
    return (
      this.deps.db
        .select({ userId: previewSlotWatches.userId })
        .from(previewSlotWatches)
        .where(eq(previewSlotWatches.userId, userId))
        .get() !== undefined
    );
  }

  // ── slot-event handlers (PreviewSlotService's previewNotifier) ─────────────

  /**
   * A user just started (or took) a preview — their own pending watch is
   * satisfied by definition, so drop it rather than pinging them later about
   * a slot they are the ones occupying.
   */
  previewStarted(userId: string): void {
    this.unwatch(userId);
  }

  /**
   * Tell the CURRENT occupant's starter that a teammate just started waiting
   * on them. This is the social pressure that replaces timer-based teardown:
   * a preview never dies on a clock any more, so the occupant must be able
   * to see there is a queue forming behind them.
   */
  previewWaiting(ev: {
    /** The occupant's starter — the recipient. */
    userId: string;
    /** Who just started waiting — dedupe key, one ping per occupancy. */
    watcherUserId: string;
    /** Display name of who just started waiting; null when unknown. */
    watcherName: string | null;
    /**
     * Identity of the occupancy being waited on (e.g. jobId#startedAt).
     * A NEW occupancy resets the dedupe: waiting on the next preview is news.
     */
    occupancyKey: string;
    /** Total watchers right now, for "(N waiting)". */
    count: number;
    /** The occupant's own context — deep-links them to their job's Stop. */
    projectId: string;
    jobId: string | null;
    branch: string;
  }): void {
    if (this.waitingPinged.get(ev.watcherUserId) === ev.occupancyKey) return;
    this.waitingPinged.set(ev.watcherUserId, ev.occupancyKey);
    void this.trySend({
      userId: ev.userId,
      eventType: 'preview_waiting',
      title:
        `${ev.watcherName ?? 'A teammate'} is waiting for your \u201c${this.labelFor(ev.jobId, ev.branch)}\u201d preview to finish` +
        (ev.count > 1 ? ` (${ev.count} waiting)` : ''),
      projectId: ev.projectId,
      projectName: this.deps.projectName(ev.projectId) ?? ev.projectId,
      jobId: ev.jobId,
    });
  }

  previewTaken(ev: PreviewTakenEvent): void {
    // Self-displacement (retry, restart, or taking your own slot back on
    // another branch) is not news.
    if (ev.byUserId !== null && ev.byUserId === ev.userId) return;
    void this.trySend({
      userId: ev.userId,
      eventType: 'preview_taken',
      title: `${ev.byUserName ?? 'A teammate'} took the preview slot: \u201c${this.labelFor(ev.byJobId, ev.byBranch)}\u201d replaced your \u201c${this.labelFor(ev.jobId, ev.branch)}\u201d`,
      projectId: ev.projectId,
      projectName: this.deps.projectName(ev.projectId) ?? ev.projectId,
      jobId: ev.jobId,
    });
  }

  slotFreed(ev: SlotFreedEvent): void {
    const watches = this.deps.db.select().from(previewSlotWatches).all();
    for (const w of watches) {
      // Every watch this event addresses is consumed HERE, synchronously with
      // the transition itself. Consuming after the async send is what bred a
      // whole family of races: a slow BE left the row visible to a NEW
      // occupancy's refetch (sticky "Watching" for a fired watch), needed an
      // in-flight set to stop double-sends, and that set needed replay
      // machinery for events it swallowed. With the row gone before anything
      // awaits, none of those states exist to race.
      this.unwatch(w.userId);
      // Two watchers hear nothing: the user whose action freed the slot, and
      // the starter of the preview that just ended — for both, "it is free" is
      // their own doing, not news.
      if (w.userId === ev.actorUserId || w.userId === ev.endedStartedByUserId) continue;
      void this.sendFreedOrRestore(w, ev, this.watchEpoch.get(w.userId) ?? 0);
    }
  }

  private async sendFreedOrRestore(
    w: { userId: string; projectId: string; jobId: string | null; createdAt: number },
    ev: SlotFreedEvent,
    /** The user's watch epoch as of this consumption — gates the restore. */
    epoch: number,
  ): Promise<void> {
    try {
      await this.deps.send({
        userId: w.userId,
        eventType: 'preview_freed',
        title: ev.endedBranch
          ? `The preview slot is free: ${freedDetail(this.labelFor(ev.endedJobId, ev.endedBranch), ev.reason)}`
          : 'The preview slot is free',
        // Deep-link back to where the user asked from, not where the ending
        // preview lived: their next action is starting THEIR preview.
        projectId: w.projectId,
        projectName: this.deps.projectName(w.projectId) ?? w.projectId,
        jobId: w.jobId,
      });
    } catch (err) {
      // Compensate: the promise was NOT kept, so put the watch back — it will
      // fire on the next freed transition. Restore ONLY while the user's
      // watch epoch is unchanged since this consumption: any intervening
      // watch/unwatch/consume means the world moved past this snapshot and
      // resurrecting it would mis-attach a later event to a dead intent.
      // onConflictDoNothing is belt-and-braces for a same-epoch conflict.
      // (Accepted narrow window: a process crash between the synchronous
      // delete and this restore loses the ping — traded for never showing a
      // consumed watch as live, which was a persistent visible wrong state.)
      try {
        const restore = (this.watchEpoch.get(w.userId) ?? 0) === epoch;
        console.warn(
          `[preview-notify] preview_freed to ${w.userId} failed (${restore ? 'watch restored for retry' : 'watch superseded meanwhile — not restored'}): ${err instanceof Error ? err.message : String(err)}`,
        );
        if (restore) {
          this.deps.db.insert(previewSlotWatches).values(w).onConflictDoNothing().run();
        }
      } catch (restoreErr) {
        console.warn(`[preview-notify] watch restore for ${w.userId} failed: ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`);
      }
    }
  }

  /**
   * Boot hook, after restoreAllMains: a restart tore every preview down, so
   * the slot is free and any watch that predates the restart must fire now.
   * (Watches created from here on are handled by the live slotFreed path.)
   */
  fireBootPending(): void {
    this.slotFreed({
      projectId: '', endedBranch: null, endedJobId: null, reason: null,
      actorUserId: null, endedStartedByUserId: null,
    });
  }

  private async trySend(input: PreviewNotificationInput): Promise<void> {
    try {
      await this.deps.send(input);
    } catch (err) {
      console.warn(
        `[preview-notify] ${input.eventType} to ${input.userId} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
