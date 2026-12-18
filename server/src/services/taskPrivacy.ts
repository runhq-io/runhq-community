/**
 * A task a private browser job works (services/privacy/JobPrivacy.ts) — the one rule every path that edits a task, writes
 * on it, assigns it, or reads its activity asks (`/api/todos/*`, the assistant's task actions).
 *
 * The task itself is the team's, but while a private job works it, its text, comments and attachments are
 * instructions to that job's coder driving its member's own browser: only the member may change it or write on it.
 * And what the job posted on it (`agent_update` rows, which carry the job's id in their metadata) is the job's
 * content, read only by those who may read the job. Rows that name a private job anywhere are dropped by the same
 * deny-by-default walk every WebSocket send gets (JobPrivacy.filterMessage); `agent_update` rows written before the
 * job id was recorded cannot be told apart, so on a task a private job works they are dropped (fail closed).
 */
import type { ActivityLogEntry } from '@runhq/server-protocol';
import type { JobPrivacy } from './privacy/JobPrivacy.js';

export type TaskPrivacy = Pick<JobPrivacy, 'canAct' | 'canSee' | 'hasPrivateJobs' | 'privateJobsOfTodo' | 'filterMessage'>;

export const PRIVATE_TASK_MESSAGE = 'A teammate’s private browser job works this task, so only they can change it or write on it.';

/** Every job that works or worked the task: its current job, the jobs whose row names it, and the durable record. */
function jobsOfTask(privacy: TaskPrivacy, jobs: { listByTodoId(todoId: string, opts?: { includeArchived?: boolean }): { id: string }[] } | undefined, todo: { id: string; jobId?: string | null }): Set<string> {
  return new Set<string>([
    ...(todo.jobId ? [todo.jobId] : []),
    ...(jobs?.listByTodoId(todo.id, { includeArchived: true }).map((j) => j.id) ?? []),
    ...privacy.privateJobsOfTodo(todo.id),
  ]);
}

/** Null when `userId` may change the task or write on it; the refusal otherwise. */
export function privateTaskRefusal(
  privacy: TaskPrivacy | undefined,
  jobs: { listByTodoId(todoId: string, opts?: { includeArchived?: boolean }): { id: string }[] } | undefined,
  todo: { id: string; jobId?: string | null },
  userId: string | null | undefined,
): { error: string; code: 'job_private' } | null {
  if (!privacy || !privacy.hasPrivateJobs()) return null;
  for (const jobId of jobsOfTask(privacy, jobs, todo)) {
    if (!privacy.canAct(userId, jobId)) return { error: PRIVATE_TASK_MESSAGE, code: 'job_private' };
  }
  return null;
}

/** The task's activity as `userId` may read it (see the module comment). */
export function visibleTaskActivity<T extends Pick<ActivityLogEntry, 'type' | 'metadata'>>(
  privacy: TaskPrivacy | undefined,
  todoId: string,
  entries: T[],
  userId: string | null | undefined,
): T[] {
  if (!privacy || !privacy.hasPrivateJobs()) return entries;
  const unreadable = privacy.privateJobsOfTodo(todoId).some((jobId) => !privacy.canSee(userId, jobId));
  return entries.filter((entry) => {
    if (privacy.filterMessage({ type: 'todo:activity', entry }, userId) === null) return false;
    if (unreadable && entry.type === 'agent_update') {
      const jobId = (entry.metadata as { jobId?: unknown } | null | undefined)?.jobId;
      if (typeof jobId !== 'string' || !jobId) return false;
    }
    return true;
  });
}
