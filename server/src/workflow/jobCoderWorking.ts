/**
 * "This job's coder is now working" — said in one place, by everything that
 * puts a coder to work.
 *
 * `jobs.status` is what the Jobs list draws its live-state glyph from, and it
 * is a CACHE: nothing derives it, somebody writes it. Every path that STARTS a
 * job wrote it (`POST /jobs` marks `working` before firing the job-started
 * trigger; a chat message marks it on the way in) — but the paths that RESUME
 * one did not, and resuming is most of a job's life. A job that reached
 * `completed` through `runhq ready-for-review` and was then resumed kept
 * drawing the green "Completed" tick, with the summary of the round that ended
 * in its tooltip, for the whole of the next round: the row said the work was
 * finished while the coder was visibly mid-turn in the pane beside it.
 *
 * The gap was not that a rule was missing — `driveJobMessage` already
 * documents the contract, "the job is reopened optimistically because the run
 * that follows is what drives it back to `working`" — but that nothing
 * implemented it. So here it is, hung on the truest available seam.
 *
 * WHY THE CODER AND NOT THE RUN. A workflow run is not evidence that a job is
 * working: a graph can be a cron that posts a message, and marking the job
 * `working` for that would leave it stuck there forever, since nothing ends a
 * run by moving the job back. A coder IS: it is launched, resumed or handed a
 * message, it works until it says otherwise, and `ready-for-review`/close is
 * what ends it. That closes the loop with no leak. The call therefore sits
 * beside `markCoderLaunched` and the live-message delivery branches — the
 * exact instants at which a coder is given work in a job's terminal.
 *
 * Best-effort on purpose: a status write must never take down the launch it is
 * describing.
 */

import type { JobStatus } from '@runhq/server-protocol';

/**
 * The slice of `JobService` this needs. `get` is part of it because the write
 * is CONDITIONAL on what the job is now (see {@link NOT_OURS_TO_OVERWRITE}) —
 * a caller that cannot answer that must not write blind, which is why the
 * deps below silently make no note rather than writing without it.
 */
export interface JobCoderWorkingJobService {
  get(id: string): { status: JobStatus } | null | undefined;
  updateStatus(
    id: string,
    status: JobStatus,
    fields?: { statusSummary?: string | null },
  ): unknown;
}

export interface JobCoderWorkingDeps {
  /**
   * Absent in headless/test wirings — the note is then simply not made.
   *
   * `Partial` because the node executors that call this were already carrying
   * a NARROWER `jobService` for the sandbox-refusal write (`updateStatus`
   * alone, see `LiveCoderRefusalDeps`). Widening that shared slice would ripple
   * through every wiring and every test double of it for no gain, so the one
   * place that needs more asks for it here and stays silent when it is not
   * there — the same best-effort contract as the refusal write itself.
   */
  jobService?: Partial<JobCoderWorkingJobService>;
  /** Broadcasts the resulting `job:change` so open clients repaint at once. */
  eventBus?: { emit(event: string, ...args: unknown[]): unknown };
}

/**
 * Statuses this does NOT overwrite, because something else owns the job while
 * it is in them:
 *
 * - `working` — already said. Skipping is not just an optimisation: a
 *   live-coder node fires on EVERY message to the job, and a redundant write
 *   would bump `lastSeen`/`updatedAt` and broadcast a `job:change` per
 *   keystroke-injected message.
 * - `closing` — teardown, mid-flight, and the status the deployed-jobs reaper
 *   drives a session through on its way to archiving it. A coder command that
 *   races that must not pull the job back out of it.
 * - `queued` — the admission controller holds the job AND a serialized start
 *   descriptor (`jobs.queued_start`) it will replay. Its status is queue
 *   bookkeeping, and only the controller may retire it.
 */
const NOT_OURS_TO_OVERWRITE: ReadonlySet<JobStatus> = new Set<JobStatus>(['working', 'closing', 'queued']);

/**
 * Record that a coder has just been given work in `jobId`, and tell the
 * clients.
 *
 * Clears `statusSummary` along with the status: the summary is the sentence
 * the row's tooltip shows beside the status badge, and the one left behind is
 * the PREVIOUS round's sign-off ("Refactoring complete: fixes pushed…").
 * Leaving it would swap one stale claim for another. `result`/`error` are
 * separate records with their own retirement (see `JobService.clearError`) and
 * are deliberately untouched.
 */
export function noteJobCoderWorking(deps: JobCoderWorkingDeps, jobId: string): void {
  const { jobService, eventBus } = deps;
  if (typeof jobService?.get !== 'function' || typeof jobService.updateStatus !== 'function') return;
  try {
    const job = jobService.get(jobId);
    if (!job || NOT_OURS_TO_OVERWRITE.has(job.status)) return;
    const updated = jobService.updateStatus(jobId, 'working', { statusSummary: null });
    if (updated) eventBus?.emit('job:change', updated, 'updated');
  } catch (err) {
    // The coder is running either way; a failed bookkeeping write must not
    // propagate into the node that launched it.
    console.error(`[jobCoderWorking] Failed to mark job ${jobId} working:`, err);
  }
}
