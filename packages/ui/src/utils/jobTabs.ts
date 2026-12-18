/**
 * Which tab of the Jobs tool a piece of work belongs in.
 *
 * The product has one noun: a job. Underneath it is two records with different
 * lives — the task (cloud: votes, comments, the public copy; alive while the
 * workspace sleeps) and the agent run (workspace: conversation, branch). Started
 * means a live run exists; Not started means only the task is waiting. Every
 * task lands in exactly one tab, which is what lets the To-do tool go away
 * without losing sight of anything.
 *
 * "Has a job id" is not the test. A closed job can leave its id on the task for
 * good, so only a LIVE job in the store — one the list would draw — counts.
 */
import type { Job, Todo } from '@runhq/server-protocol';

export type JobTab = 'started' | 'not_started' | 'archived';

export const JOB_TABS: readonly JobTab[] = ['started', 'not_started', 'archived'];

export function isJobTab(value: unknown): value is JobTab {
  return value === 'started' || value === 'not_started' || value === 'archived';
}

type TaskFacts = Pick<Todo, 'status' | 'isArchived' | 'jobId'>;

/**
 * Only `pending` and `planned` wait to be started. An `in_progress` task with no
 * live job is left over from a run that ended: measured on a real workspace, 43
 * of them, none touched in six months, none with a vote. It stays findable under
 * Archived rather than burying the work that is actually waiting.
 */
export function taskJobTab(task: TaskFacts, liveJobIds: ReadonlySet<string>): JobTab {
  if (task.jobId && liveJobIds.has(task.jobId)) return 'started';
  if (task.isArchived) return 'archived';
  return task.status === 'pending' || task.status === 'planned' ? 'not_started' : 'archived';
}

/** Most votes first, then newest: public demand rises without anyone triaging. */
export function compareNotStarted(
  a: Pick<Todo, 'upvotes' | 'createdAt'>,
  b: Pick<Todo, 'upvotes' | 'createdAt'>,
): number {
  return b.upvotes - a.upvotes || b.createdAt - a.createdAt;
}

export function notStartedTasks<T extends TaskFacts & Pick<Todo, 'upvotes' | 'createdAt'>>(
  tasks: readonly T[],
  liveJobIds: ReadonlySet<string>,
): T[] {
  return tasks.filter((t) => taskJobTab(t, liveJobIds) === 'not_started').sort(compareNotStarted);
}

export type ArchivedRow<J, T> =
  | { kind: 'job'; id: string; at: number; job: J }
  | { kind: 'task'; id: string; at: number; task: T };

/**
 * The Archived tab: archived jobs, and the tasks with no job left to stand for
 * them, newest first. One piece of work is one row:
 *   - a task whose archived job is listed is that job's row, not a second one;
 *   - an archived job whose task went back to waiting is shown in Not started.
 */
export function archivedTabRows<
  J extends Pick<Job, 'id' | 'todoId' | 'archivedAt' | 'createdAt'>,
  T extends TaskFacts & Pick<Todo, 'id' | 'updatedAt'>,
>(
  archivedJobs: readonly J[],
  tasks: readonly T[],
  liveJobIds: ReadonlySet<string>,
): Array<ArchivedRow<J, T>> {
  const waiting = new Set<string>();
  const waitingJobs = new Set<string>();
  for (const t of tasks) {
    if (taskJobTab(t, liveJobIds) !== 'not_started') continue;
    waiting.add(t.id);
    if (t.jobId) waitingJobs.add(t.jobId);
  }
  const jobs = archivedJobs.filter((j) => !waitingJobs.has(j.id) && !(j.todoId && waiting.has(j.todoId)));
  const jobIds = new Set(jobs.map((j) => j.id));
  const jobTaskIds = new Set(jobs.flatMap((j) => (j.todoId ? [j.todoId] : [])));
  const rows: Array<ArchivedRow<J, T>> = jobs.map((job) => ({
    kind: 'job', id: job.id, at: job.archivedAt ?? job.createdAt, job,
  }));
  for (const task of tasks) {
    if (taskJobTab(task, liveJobIds) !== 'archived') continue;
    if ((task.jobId && jobIds.has(task.jobId)) || jobTaskIds.has(task.id)) continue;
    rows.push({ kind: 'task', id: task.id, at: task.updatedAt, task });
  }
  return rows.sort((a, b) => b.at - a.at);
}
