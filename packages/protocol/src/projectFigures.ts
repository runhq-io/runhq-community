/**
 * A project's headline figures — open/total tasks, tasks awaiting a human,
 * active jobs and jobs needing help — counted ONCE, here, for everyone who
 * shows or reads them: the Server Dashboard's project tiles, a project's
 * Overview tab, the pane's Todo badge and the assistant's `get_project_metrics`.
 * A number the assistant reports must be the number the user sees on screen,
 * so the predicates and the counting live in the protocol, not in a client
 * helper the server cannot import.
 *
 * Pure: rows in (already scoped to one project), figures out. Callers do the
 * bucketing (which project a todo belongs to is a channel→project lookup the
 * client and server each do their own way); this module only decides what
 * counts.
 */
import type { Job, JobStatus, Todo } from './index.js';
import { isOpenStatus } from './index.js';

export interface ProjectFigures {
  /** Tasks not yet terminal — `done`/`reviewed`/`merged` are still open; only cancelled and deployed close. */
  todoOpen: number;
  /** Every live (not archived, not deleted) task. */
  todoTotal: number;
  /** Finished work awaiting a merge decision — see {@link isTodoAwaitingHuman}. */
  inReview: number;
  /** Jobs still running in any sense — see {@link isJobActive}. */
  jobsActive: number;
  /** The subset of active jobs blocked on a person. */
  jobsNeedHelp: number;
}

/** The fields a todo is counted by — satisfied by a full row and by an index entry. */
export type CountableTodo = Pick<Todo, 'status' | 'isArchived' | 'isDeleted' | 'gitBranch'>;
/** The one field a job is counted by. */
export type CountableJob = Pick<Job, 'status'>;

/**
 * Awaiting a human: at `done` (PR up, awaiting review) or `reviewed` (approved,
 * awaiting merge) WITH a branch to review and merge. A ticket that reached
 * `done` without one — work committed straight to base, or finished before
 * tickets ran through pull requests — is simply finished: nothing is waiting,
 * and no action would ever clear it. One definition for the pane's Todo badge,
 * the Dashboard's "in review", the "Awaiting review" view and the assistant.
 */
export function isTodoAwaitingHuman(todo: Pick<Todo, 'status' | 'isArchived' | 'gitBranch'>): boolean {
  return !todo.isArchived && !!todo.gitBranch && (todo.status === 'done' || todo.status === 'reviewed');
}

/**
 * Active = anything that has not wound down. `needs_help` is active: the job
 * is alive and waiting on a person, which is exactly when it must stay on the
 * board rather than disappear into "completed".
 */
export function isJobActive(status: JobStatus): boolean {
  return status !== 'completed' && status !== 'closing';
}

/**
 * Actively WORKING: an agent is executing right now. The narrower half of
 * {@link isJobActive}, which also counts a job that is merely alive — parked
 * at `idle`, waiting its turn at `queued`, or blocked on a person at
 * `needs_help`. None of those is anyone doing anything.
 *
 * This is what the Jobs tab's "(3 working)" counts: the honest answer to
 * "how much is running for me at this moment", which is why it must not
 * quietly include the jobs that are standing still.
 */
export function isJobWorking(status: JobStatus): boolean {
  return status === 'working' || status === 'running';
}

/**
 * Archived and deleted todos are out of every figure: they are not on the
 * board, so they are neither "open" nor "in review" nor part of the total.
 */
function isCountedTodo(todo: Pick<Todo, 'isArchived' | 'isDeleted'>): boolean {
  return !todo.isArchived && !todo.isDeleted;
}

/** Count one project's figures from its todos and jobs (already scoped to that project). */
export function countProjectFigures(
  todos: readonly CountableTodo[],
  jobs: readonly CountableJob[],
): ProjectFigures {
  const figures: ProjectFigures = { todoOpen: 0, todoTotal: 0, inReview: 0, jobsActive: 0, jobsNeedHelp: 0 };
  for (const todo of todos) {
    if (!isCountedTodo(todo)) continue;
    figures.todoTotal += 1;
    if (isOpenStatus(todo.status)) figures.todoOpen += 1;
    if (isTodoAwaitingHuman(todo)) figures.inReview += 1;
  }
  for (const job of jobs) {
    if (!isJobActive(job.status)) continue;
    figures.jobsActive += 1;
    if (job.status === 'needs_help') figures.jobsNeedHelp += 1;
  }
  return figures;
}
