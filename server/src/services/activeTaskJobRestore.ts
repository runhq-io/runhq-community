/**
 * Keeps work that is HAPPENING from having its job hidden. Two observations of
 * the same invariant, because two different things can say work is happening:
 *
 *   task status is `in_progress`  ⟹  the job it points at is not archived
 *   the job's session is `working` ⟹  that job is not archived
 *
 * Why this exists. `jobs.archived_at` is written by the deployed-jobs reaper
 * (`AutoCloseDeployedJobsService`) and by the post-deploy fully-merged
 * auto-close (`DeployService`). Both fire for the same reason — the task
 * shipped — and both used to be one-way: nothing ever cleared the flag. But a
 * task does not stay shipped. It is reopened to `in_progress` when someone
 * resumes its session and the round does real work (`resumedRoundTicketSync`),
 * when its follow-up PR restarts the round, or by hand on the board. The execution state
 * keeps pointing at the same job through all of that, so the task came back and
 * its job did not: the Todo panel still offered "View Process", the job opened
 * from that deep link, and the Jobs list denied it existed — visible in the tab
 * that opened it, gone in every other tab and after every reload.
 *
 * Why only `in_progress` on the task side. That rule has to separate "work is
 * happening again" from "work is finished and the row is meant to be out of the
 * way", and the status is the only thing that says which. `done` / `reviewed` /
 * `merged` are finished work awaiting review or a ship; their jobs are at rest
 * and belong in the archive — a workspace that has been running since the
 * retired idle-time archiver (`JobArchiveService`, since replaced) holds
 * hundreds of such rows, and restoring them would bury the list this is trying
 * to fix. Terminal statuses (deployed / cancelled) are why the job was archived
 * in the first place.
 *
 * Why the job's own session is the second observation. A shipped task is
 * demoted to `in_progress` only once its resumed round has done real work
 * (`resumedRoundTicketSync`: a stray file edit may not destroy a shipping
 * fact), so the task status cannot be the only thing that un-hides a job —
 * otherwise resuming a deployed ticket's session would leave that session's own
 * job filtered out of every list until the agent had written enough code. A `working` job is the more direct statement
 * anyway: whatever its task says, a job with a live session is not at rest, and
 * unlike the task status it says so about exactly one row. The other job
 * statuses (`idle`, `completed`, `needs_help`) say nothing of the kind and
 * leave the archive alone — `needs_help` in particular is a job the watchdog
 * can resurrect long after it shipped, which must not drag hundreds of archived
 * rows back into the list.
 *
 * A job a PERSON archived (`archiveReason.kind === 'manual'`) is exempt from
 * the task-side observation: that archive was made with the task's status in
 * plain view, and only the person takes it back (see
 * {@link restoreArchivedJobForTask}).
 *
 * Reconciled at the `todo:change` and `job:change` seams — every status path
 * crosses one of them, and `todo:change` is where the deploy anchor is already
 * kept honest (`deployedAnchorSync`) — plus one pass at boot ({@link
 * reconcileActiveTaskJobs}) for tasks that were reopened while the rule did not
 * yet exist. Every write is conditional, so an already-consistent row is not
 * touched.
 */
import type { Job, Todo } from '@runhq/server-protocol';
import type { ServerEventBus } from '../events/ServerEventBus.js';

/**
 * The task status under which a job must never be archived. A single constant
 * rather than a set: see the module comment for why every other status leaves
 * the archive alone.
 */
export const ACTIVE_TASK_STATUS = 'in_progress';

/**
 * The job status under which a job must never be archived — a session that is
 * running right now. See the module comment for why the resting statuses are
 * deliberately not here.
 */
export const ACTIVE_JOB_STATUS = 'working';

/** The slice of the surrounding services this needs. */
export interface ActiveTaskJobRestoreDeps {
  /** The job row, or null/undefined when it no longer exists. */
  getJob(jobId: string): Job | null | undefined;
  /** {@link JobService.unarchive} — true when this call cleared the flag. */
  unarchiveJob(jobId: string): boolean;
  /**
   * Announce the restored row. Clients hold the job list in a store keyed by
   * id, so without this the row only reappears on the next full load.
   */
  onRestored(job: Job): void;
}

/** What a task has to look like for the rule to apply to it. */
type TaskView = Pick<Todo, 'id' | 'status' | 'jobId'>;

/**
 * Bring this task's job back if the task is being worked on and the job is
 * archived. Returns whether a row was actually restored.
 */
export function restoreArchivedJobForTask(deps: ActiveTaskJobRestoreDeps, task: TaskView): boolean {
  if (task.status !== ACTIVE_TASK_STATUS) return false;
  const jobId = task.jobId;
  if (!jobId) return false;
  // Read before writing: the common case is a task whose job was never
  // archived, and it must cost one SELECT, not an UPDATE against every row.
  const job = deps.getJob(jobId);
  if (!job || job.archivedAt == null) return false;
  // A person's archive is not a verdict this rule can overrule. `in_progress`
  // is a STANDING status, not an event: a job whose coder finished without
  // declaring the ticket ready keeps its task `in_progress` indefinitely, so
  // whoever archived that job saw the status and hid it anyway. Undoing that
  // on the task's next `todo:change` — and on every boot — sent a finished
  // job back into the list over and over. Only a sweep's archive yields to
  // the task being worked on; a person takes theirs back with Unarchive
  // (the same rule `JobService.updateStatus` applies to the job's own status).
  if (job.archiveReason?.kind === 'manual') return false;
  if (!deps.unarchiveJob(jobId)) return false;

  const restored = deps.getJob(jobId);
  if (restored) deps.onRestored(restored);
  console.log(
    `[activeTaskJobRestore] Restored archived job ${jobId} — task ${task.id} is ${ACTIVE_TASK_STATUS}`,
  );
  return true;
}

/**
 * Bring this job back if its session is running and the row is archived.
 * Returns whether a row was actually restored.
 */
export function restoreArchivedWorkingJob(deps: ActiveTaskJobRestoreDeps, job: Pick<Job, 'id' | 'status' | 'archivedAt'>): boolean {
  if (job.status !== ACTIVE_JOB_STATUS) return false;
  // The event carries a snapshot; the archive flag is read from the row so a
  // stale payload cannot make this write (or skip) against the wrong state.
  const current = deps.getJob(job.id);
  if (!current || current.archivedAt == null) return false;
  if (!deps.unarchiveJob(job.id)) return false;

  const restored = deps.getJob(job.id);
  if (restored) deps.onRestored(restored);
  console.log(
    `[activeTaskJobRestore] Restored archived job ${job.id} — its session is ${ACTIVE_JOB_STATUS}`,
  );
  return true;
}

/**
 * One reconciliation pass over a list of tasks. Used at boot, where the rule
 * has to catch up with tasks reopened before it existed: `todo:change` fires on
 * a CHANGE, and a task that was reopened last week and has sat still since
 * would otherwise stay broken forever. Returns how many rows were restored.
 */
export function reconcileActiveTaskJobs(deps: ActiveTaskJobRestoreDeps, tasks: readonly TaskView[]): number {
  let restored = 0;
  for (const task of tasks) {
    try {
      if (restoreArchivedJobForTask(deps, task)) restored++;
    } catch (error) {
      console.warn(`[activeTaskJobRestore] Failed to reconcile task ${task.id}:`, error);
    }
  }
  return restored;
}

/** Subscribe the rule to every task-status and job-status observation. */
export function wireActiveTaskJobRestore(eventBus: ServerEventBus, deps: ActiveTaskJobRestoreDeps): void {
  eventBus.on('todo:change', (todo, action) => {
    if (action === 'deleted') return;
    try {
      restoreArchivedJobForTask(deps, todo);
    } catch (error) {
      console.warn(`[activeTaskJobRestore] Failed to restore the job of todo ${todo.id}:`, error);
    }
  });
  eventBus.on('job:change', (job, action) => {
    if (action === 'deleted') return;
    try {
      restoreArchivedWorkingJob(deps, job);
    } catch (error) {
      console.warn(`[activeTaskJobRestore] Failed to restore working job ${job.id}:`, error);
    }
  });
}
