import { isTodoStatus, todoStatusRank, type ResumedRoundWork, type TodoStatus } from '@runhq/server-protocol';

/**
 * Keep a ticket's status honest while its job session runs a NEW round of work
 * on code that already finished.
 *
 * A job outlives the round that created it. The user resumes a session on a
 * ticket that shipped weeks ago, gives it a new instruction, and the agent
 * starts editing — but the ticket still reads `Merged`, because nothing between
 * "the agent is typing" and "a pull request appeared" ever moved it. This
 * module owns that gap, in both directions:
 *
 *   - **reopen** — a resumed round that has produced real work sends the ticket
 *     back to `in_progress`, which is what is true of it now.
 *   - **restore** — if that round evaporates (the edits are thrown away and
 *     nothing was published), the exact status it fell out of is put back.
 *
 * ## Why restore is not optional
 *
 * `reviewed` / `merged` / `deployed:<env>` are not claims about effort, they are
 * facts the system OBSERVED — a review landed, GitHub reported the merge,
 * deploy run N succeeded. Nothing re-derives them: the deploy pipeline's
 * promotion sweep only picks up tasks already at or past `merged`, so a shipped
 * ticket knocked below it is not hidden, it is destroyed.
 *
 * An earlier version of this policy demoted a shipped ticket whenever a resumed
 * worktree had ANY uncommitted file. Tickets whose code was already deployed
 * were demoted: they sat in the Jobs list as unfinished work and no deploy could
 * ever correct them. One trigger wasn't even a human edit — a runtime lock file
 * committed to the repo made every worktree permanently dirty (see
 * `scripts/check-tracked-runtime-state.ts`). The answer then was to forbid the
 * demotion outright.
 *
 * That was the right call for a write that could not be undone. This one can:
 * every reopen records what it fell from and the commit the branch was
 * published at ({@link ShippedReopenMarker}), so the two ways a round can end
 * are both covered —
 *
 *   - it LANDS: the push opens a follow-up PR and the PR lifecycle owns the
 *     ticket from there (`githubRoutes.taskStatusForPrStep` — opened → `done`,
 *     merged → `merged`, and the next deploy promotes it). The marker is
 *     dropped, because something else is now the authority.
 *   - it EVAPORATES: the working tree comes back clean with the published tip
 *     untouched, which means nothing about the shipped code ever changed, and
 *     the recorded status goes straight back on.
 *
 * and the bar for reopening at all is a real one ({@link isSignificantRoundWork}),
 * not "a file is dirty".
 *
 * Both moves are also written to the ticket's own activity log
 * ({@link ResumeTicketDeps.recordStatusChange}), which is what keeps the fact
 * recoverable when the marker itself is not: the marker lives on one job row,
 * and a job deleted mid-round takes it with it, leaving the ticket on the
 * `in_progress` its round earned with nothing to say where it came from. The
 * log entry — the same `status_change` a deploy promotion writes — survives
 * that, so the worst case is a status someone has to move back by hand rather
 * than a fact nobody can reconstruct. (The earlier regression was unrecoverable
 * precisely because its demotions left no such trail.)
 */

/**
 * Where a ticket was before this module reopened it, recorded on the JOB whose
 * session did the reopening.
 *
 * `anchorSha` is the branch's published tip at the moment of the demotion (see
 * {@link ResumedRoundWork}). It is what makes the restore SAFE rather than a
 * guess: the status may only be put back while that commit is still the tip,
 * i.e. while nothing the round produced has been published. Once the agent
 * pushes, the anchor moves, this module stops claiming authority, and the PR
 * lifecycle takes over.
 *
 * `branch` guards the other axis: a job re-pointed at a different branch is no
 * longer looking at the code the marker describes.
 */
export interface ShippedReopenMarker {
  /** The status the ticket held before the reopen (`merged`, `deployed:<env>`, …). */
  status: TodoStatus;
  /** The job's branch at the time of the reopen. */
  branch: string | null;
  /** The branch's published tip at the time of the reopen. */
  anchorSha: string;
  /** Epoch ms of the reopen, for diagnostics. */
  at: number;
}

/**
 * Read a stored marker back into its type. The column is written only by this
 * module, but a row hand-edited to nonsense must not take the job list down —
 * anything that will not parse degrades to "no marker", which is also what
 * every row written before the column existed holds.
 *
 * `status` is checked against the real lifecycle vocabulary, not merely for
 * being a string, because this value is WRITTEN BACK onto the ticket by the
 * restore path — and nothing downstream would stop it. The cloud API stores
 * `status` as free text (`WorkspaceTaskService.updateTask` assigns whatever it
 * is given), so a corrupted `{ status: 'garbage' }` would not bounce off a
 * validator; it would land on the ticket permanently, ranked below `pending`
 * by every reader. A marker that cannot name a real status is corruption, and
 * the safe reading of corruption is "there is no marker": the ticket then
 * keeps the `in_progress` its round earned and the PR lifecycle still owns it.
 */
export function parseShippedReopenMarker(raw: string | null | undefined): ShippedReopenMarker | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as ShippedReopenMarker;
    if (!parsed || typeof parsed !== 'object') return null;
    if (!isTodoStatus(parsed.status) || typeof parsed.anchorSha !== 'string' || !parsed.anchorSha) return null;
    return {
      status: parsed.status,
      branch: typeof parsed.branch === 'string' ? parsed.branch : null,
      anchorSha: parsed.anchorSha,
      at: typeof parsed.at === 'number' ? parsed.at : 0,
    };
  } catch {
    return null;
  }
}

/**
 * How many changed lines make a resumed round "a new round of work" rather than
 * incidental movement in the worktree.
 *
 * The number exists because the alternative — any change at all — is the rule
 * that un-shipped six production tickets. Something has to separate an agent
 * rewriting a module from a tool touching a config line, a formatter, or a
 * scratch note, and lines of diff is the measure that maps onto what a person
 * means by "significant code changes".
 *
 * It is deliberately low. The cost of reopening a ticket that is about to be
 * worked on anyway is a status that self-corrects the moment the round ends;
 * the cost of missing one is the screenshot in the bug report — an agent
 * visibly rewriting a file under a header that reads "Merged".
 */
export const SIGNIFICANT_CHANGE_LINES = 20;

/**
 * Has this resumed round produced enough to say the ticket is being worked on
 * again?
 *
 * A commit settles it on its own, whatever its size: committing is a deliberate
 * act, it is durable, and a branch that grew a commit past its published tip is
 * unambiguously in a new round. Short of that the diff has to clear
 * {@link SIGNIFICANT_CHANGE_LINES}.
 */
export function isSignificantRoundWork(work: ResumedRoundWork): boolean {
  return work.commitsAhead > 0 || work.changedLines >= SIGNIFICANT_CHANGE_LINES;
}

/** Has a round left any trace at all in the worktree? The bar for a `done` ticket. */
export function hasAnyRoundWork(work: ResumedRoundWork): boolean {
  return work.commitsAhead > 0 || work.changedFiles > 0;
}

/**
 * Is there nothing left of the round this marker was written for — and nothing
 * published since?
 *
 * Both halves matter. A clean tree alone would also describe "the agent
 * committed and pushed everything", which is the opposite situation: there the
 * work is real, it is on the remote, and a follow-up PR is about to claim the
 * ticket. Requiring the anchor to be the same commit the marker recorded is
 * what tells the two apart.
 */
export function hasRoundEvaporated(marker: ShippedReopenMarker, work: ResumedRoundWork): boolean {
  if (marker.branch && marker.branch !== work.branch) return false;
  if (marker.anchorSha !== work.anchorSha) return false;
  return work.commitsAhead === 0 && work.changedFiles === 0;
}

/** What triggered the re-evaluation: the session went `working`, or a turn `completed`. */
export type ResumeTrigger = 'working' | 'completed';

/**
 * What this module should do about a ticket, before its worktree is read.
 *
 * - `never`          — nothing to do; the worktree is not even read.
 * - `if-changed`     — reopen a `done` ticket when the round left any trace.
 * - `if-significant` — reopen a SHIPPED ticket when the round is a real one.
 * - `if-evaporated`  — a reopen of ours is outstanding; restore it if nothing is left.
 * - `forget`         — a reopen of ours is outstanding but someone else now owns
 *                      the status; drop the marker without touching the ticket.
 */
export type ResumeTicketPolicy = 'never' | 'if-changed' | 'if-significant' | 'if-evaporated' | 'forget';

/** The minimal linked-ticket shape the decision needs. */
export interface ResumeTicket {
  id: string;
  status: TodoStatus;
  canonicalTaskId?: string | null;
}

/**
 * Decide what to do about a resumed ticket, given only what is already in hand.
 *
 * The rule depends on how finished the ticket is:
 *
 * - `pending` / `planned` / `in_progress` — not finished; nothing to reopen.
 * - `cancelled` — terminal/abandoned; never auto-reopened.
 * - `done` — work complete, awaiting review, but NOT shipped. Reopens on any
 *   real change, and only on a change: the coder CLI keeps streaming its
 *   wrap-up (final summary, memory writes) for a while AFTER
 *   `runhq ready-for-review` has already set the ticket `done`, and that
 *   trailing output unlatches the job back to `working` within seconds. An
 *   unconditional reopen there silently reverted every just-finished ticket to
 *   `in_progress` — and when the session then settled to `needs_help` (which
 *   owns no task status) nothing ever restored `done`, so the ticket's open PR
 *   never surfaced in the Home merge queue. At turn-end (`completed`) it stays
 *   `done`: the dedicated completed→done sync owns that state.
 * - `reviewed` / `merged` / `deployed(:env)` — shipped. Reopened only by a round
 *   that clears {@link isSignificantRoundWork}, and only with the marker that
 *   makes the reopen reversible (see the module doc). Asked at turn-end too,
 *   because the completed→done sync does not apply above `done` and a round
 *   can begin and end between two of the caller's periodic observations.
 *
 * An outstanding marker outranks all of it: while one is set, this module's own
 * earlier write is the only thing in question.
 */
export function resumeTicketPolicy(
  ticket: Pick<ResumeTicket, 'status'>,
  marker: ShippedReopenMarker | null,
  trigger: ResumeTrigger,
): ResumeTicketPolicy {
  if (marker) {
    // `in_progress` is what we wrote. Anything else means the PR lifecycle, a
    // deploy or a person has moved the ticket since, and their answer stands.
    return ticket.status === 'in_progress' ? 'if-evaporated' : 'forget';
  }
  const rank = todoStatusRank(ticket.status);
  // pending(0)/planned(1)/in_progress(2) and cancelled(-1) are at or below
  // in_progress — there is nothing to fall back to.
  if (rank <= todoStatusRank('in_progress')) return 'never';
  // reviewed/merged/deployed(:env) all rank strictly above `done`. Turn-end
  // counts for them: the completed→done sync that owns turn-end is a no-op
  // above `done`, so nothing else would ever look at a round that started and
  // finished between two observations.
  if (rank > todoStatusRank('done')) return 'if-significant';
  // `done` at turn-end is the completed→done sync's business, not ours.
  return trigger === 'working' ? 'if-changed' : 'never';
}

/** What {@link syncTicketToResumedRound} actually did. */
export type ResumeTicketOutcome = 'none' | 'reopened' | 'restored' | 'forgot';

/** Side-effecting dependencies, injected so the decision path is testable. */
export interface ResumeTicketDeps {
  /** Load the current linked ticket, or null if it's gone / not linked. */
  getTicket: () => Promise<ResumeTicket | null>;
  /** The outstanding reopen marker for this job, if any. */
  getMarker: () => ShippedReopenMarker | null;
  /**
   * Measure the job's worktree ({@link WorktreeManager.getResumedRoundWork}).
   * Null when the job has no worktree or git could not answer — an unreadable
   * worktree is never evidence for a status change in either direction.
   */
  getRoundWork: () => Promise<ResumedRoundWork | null>;
  /** Persist a status on the canonical task. */
  setStatus: (canonicalTaskId: string, status: TodoStatus) => Promise<void>;
  /**
   * Record a status move on the ticket's OWN activity log — the same
   * `status_change` entry a deploy promotion or a hand-made change writes.
   *
   * This is what keeps the shipping fact recoverable when the marker cannot
   * be. The marker lives on one job row: delete the job, or fail to write the
   * restore often enough that someone intervenes, and the only record of what
   * the ticket fell out of is gone. An activity entry is durable, lives with
   * the ticket, and is already how every other automatic status change in the
   * system explains itself.
   *
   * Best-effort by contract: {@link syncTicketToResumedRound} swallows its
   * failures, because a log that cannot be written must never undo the status
   * change it describes.
   */
  recordStatusChange: (canonicalTaskId: string, from: TodoStatus, to: TodoStatus) => Promise<void>;
  /** Persist (or clear) this job's reopen marker. */
  setMarker: (marker: ShippedReopenMarker | null) => Promise<void>;
  /** Notify listeners after a write (re-read + emit change). */
  onChanged: (ticketId: string) => Promise<void>;
}

/**
 * Bring a resumed ticket's status in line with what its worktree holds.
 *
 * The worktree is read only when the policy's answer depends on it, so a
 * ticket that can't move costs no git.
 *
 * Writes are ordered marker-first on the way down and status-first on the way
 * back up, so every interruption leaves a state this function corrects on its
 * next run rather than one it can't explain: a marker whose status write never
 * happened reads as `forget` (the ticket is still shipped, so we are not its
 * author), and a restored status whose marker was never cleared reads as
 * `forget` too.
 */
export async function syncTicketToResumedRound(
  trigger: ResumeTrigger,
  deps: ResumeTicketDeps,
): Promise<ResumeTicketOutcome> {
  const ticket = await deps.getTicket();
  if (!ticket || !ticket.canonicalTaskId) return 'none';

  const marker = deps.getMarker();
  const policy = resumeTicketPolicy(ticket, marker, trigger);
  if (policy === 'never') return 'none';

  if (policy === 'forget') {
    await deps.setMarker(null);
    return 'forgot';
  }

  const work = await deps.getRoundWork();
  if (!work) return 'none';

  if (policy === 'if-evaporated') {
    if (!marker || !hasRoundEvaporated(marker, work)) return 'none';
    await deps.setStatus(ticket.canonicalTaskId, marker.status);
    await logStatusChange(deps, ticket.canonicalTaskId, ticket.status, marker.status);
    await deps.setMarker(null);
    await deps.onChanged(ticket.id);
    return 'restored';
  }

  const enough = policy === 'if-significant' ? isSignificantRoundWork(work) : hasAnyRoundWork(work);
  if (!enough) return 'none';

  // Only a shipped ticket needs a way back: `done` is re-derived by the
  // completed→done sync, so marking it would just be state nobody reads.
  if (policy === 'if-significant') {
    await deps.setMarker({
      status: ticket.status,
      branch: work.branch,
      anchorSha: work.anchorSha,
      at: Date.now(),
    });
  }
  await deps.setStatus(ticket.canonicalTaskId, 'in_progress');
  // Only a SHIPPED ticket's demotion is worth a log entry: it is the one that
  // throws away a fact nothing re-derives. A `done` ticket reopening is
  // re-derived by the completed→done sync and would only add noise.
  if (policy === 'if-significant') {
    await logStatusChange(deps, ticket.canonicalTaskId, ticket.status, 'in_progress');
  }
  await deps.onChanged(ticket.id);
  return 'reopened';
}

/**
 * Write the activity entry, swallowing failure. The entry explains a status
 * change that has ALREADY happened; letting its failure propagate would abort
 * the rest of the sequence (clearing the marker, telling listeners) over
 * bookkeeping, and leave a half-applied move behind.
 */
async function logStatusChange(
  deps: ResumeTicketDeps,
  canonicalTaskId: string,
  from: TodoStatus,
  to: TodoStatus,
): Promise<void> {
  try {
    await deps.recordStatusChange(canonicalTaskId, from, to);
  } catch (err) {
    console.warn(`[resumedRoundTicketSync] failed to log ${from} → ${to} on task ${canonicalTaskId}:`, err);
  }
}
