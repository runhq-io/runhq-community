/**
 * Which job a click on a task opens, if any.
 *
 * A task with a job is looked at through its job almost every time: the job
 * is where the work happens, and its header already carries the task's
 * status, the pull request and the merge controls. Opening the task first and
 * then "View process" was a detour on nearly every click, so a task whose job
 * can be opened opens ON the job. The task itself stays one click away — the
 * row's ticket button here, the job's ⋯ › View task there.
 *
 * "Can be opened" is the job store's word, not the task's: the store holds the
 * jobs the server lets this member see, so a teammate's job they may not read,
 * or one not loaded yet, is simply absent and the click opens the task as
 * before. An archived job is done with — its task is what is left to read.
 */
import type { Job, Todo } from '@runhq/server-protocol';
import { useJobStore } from '@runhq/ui';

export function taskJobToOpen(
  todo: Pick<Todo, 'jobId'>,
  job: Pick<Job, 'id' | 'archivedAt'> | undefined,
): string | null {
  if (!todo.jobId || !job || job.id !== todo.jobId) return null;
  return job.archivedAt == null ? job.id : null;
}

/** {@link taskJobToOpen}, live: re-renders only when this task's job changes. */
export function useTaskJobToOpen(todo: Pick<Todo, 'jobId'>): string | null {
  const job = useJobStore((s) => (todo.jobId ? s.jobs.get(todo.jobId) : undefined));
  return taskJobToOpen(todo, job);
}
