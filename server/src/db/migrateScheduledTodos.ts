/**
 * Carry the workspace's SCHEDULED and DELAYED tasks over to chat automations.
 *
 * Until this ticket a task could be `scheduled` (a cron) or `delayed` (an
 * instant), and `CronSchedulerService` — a 30-second tick inside this process
 * — created a job for it when it came due. That tick cannot work: a workspace
 * machine SUSPENDS when idle (`autostop: 'suspend'`,
 * `min_machines_running: 0`), so a daily task simply never fired unless
 * somebody happened to have the workspace open. Recurring work is an agent
 * chat automation now: the schedule is held in the cloud, which wakes this
 * machine to deliver the fire.
 *
 * So every still-armed scheduled/delayed task becomes a schedule on an agent
 * chat — one chat per project, named "Scheduled tasks" — whose instruction
 * starts a job on that task. The task itself goes back to being a plain task,
 * which is what it always was underneath.
 *
 * Idempotent: a converted task is no longer `scheduled`/`delayed`, so a second
 * run finds nothing. Every row is converted inside its own try/catch — one
 * task with an unparseable cron must not stop the rest, and a task that cannot
 * be carried over is LEFT AS IT IS and logged, never silently reset to
 * `regular` (that would drop the user's schedule on the floor).
 */

import type { Todo } from '@runhq/server-protocol';
import { taskText } from '../assistant/outsiderText.js';

/** The name every project's carried-over schedules land in. */
export const SCHEDULED_TASKS_CHAT_NAME = 'Scheduled tasks';

export interface ScheduledTodoMigrationDeps {
  /** Every task of this server, including the deferred ones. */
  listTodos: () => Todo[] | Promise<Todo[]>;
  /**
   * The id of the "Scheduled tasks" agent chat for a project (null = the
   * server-wide one), creating it if it does not exist yet.
   */
  findOrCreateScheduledChat: (projectId: string | null) => string;
  /** Arm a schedule on a chat. Throws on an invalid schedule — the caller logs and skips. */
  createSchedule: (input: {
    channelId: string;
    instruction: string;
    cron?: string;
    timezone?: string;
    runAt?: number;
    createdBy: string | null;
    createdByName: string | null;
  }) => { id: string };
  /** Put the task back to `regular`, clearing the schedule columns. */
  resetTodo: (todoId: string) => void;
  /** The project a task belongs to, when the row itself does not say. */
  projectOfTodo?: (todo: Todo) => string | null;
  now?: () => number;
}

export interface ScheduledTodoMigrationResult {
  converted: number;
  skipped: number;
  /** Task id → why it could not be carried over. */
  failures: Record<string, string>;
}

/**
 * What the agent is told when a carried-over schedule fires.
 *
 * It names the task by id AND title: the id is what `create_job` needs, the
 * title is what the person reading the chat needs — a member's title; a
 * visitor's task is named by id and the public board's title at most. The wording is deliberately
 * an instruction rather than a description — this text IS the turn's prompt.
 */
export function carriedOverInstruction(todo: Todo, projectId: string | null): string {
  // The instruction is what an unattended turn is told to do, so it is built
  // from trusted parts (R94): a task a visitor filed is named by id alone.
  const shown = taskText(todo, true);
  const title = (shown.title ?? '').trim() || (shown.withheld ? null : '(untitled task)');
  const where = projectId ? ` in project ${projectId}` : '';
  return [
    `Start a job on task ${todo.id}${title ? ` ("${title}")` : ''}${where}.`,
    '',
    'This schedule was carried over from the task itself, which used to be a',
    'scheduled task. Create the job with `create_job` using that task id, then',
    'report in one line what you started.',
  ].join('\n');
}

/** Is this task still waiting to fire? A finished or archived one is not carried over. */
function isArmed(todo: Todo, now: number): boolean {
  if (todo.isArchived) return false;
  if (todo.type === 'scheduled') return !!todo.schedule;
  if (todo.type === 'delayed') return typeof todo.scheduledAt === 'number' && todo.scheduledAt > now;
  return false;
}

export async function migrateScheduledTodosToChatAutomations(
  deps: ScheduledTodoMigrationDeps,
): Promise<ScheduledTodoMigrationResult> {
  const now = deps.now?.() ?? Date.now();
  const result: ScheduledTodoMigrationResult = { converted: 0, skipped: 0, failures: {} };

  const todos = await deps.listTodos();
  const deferred = todos.filter((t) => t.type === 'scheduled' || t.type === 'delayed');
  if (deferred.length === 0) return result;

  for (const todo of deferred) {
    // A deferred task that has already run its course (a past one-shot, an
    // archived row) has nothing to carry: reset it so the vocabulary is clean
    // and move on.
    if (!isArmed(todo, now)) {
      try {
        deps.resetTodo(todo.id);
        result.skipped += 1;
      } catch (err) {
        result.failures[todo.id] = message(err);
      }
      continue;
    }

    try {
      const projectId = deps.projectOfTodo?.(todo) ?? todo.projectId ?? null;
      const channelId = deps.findOrCreateScheduledChat(projectId);
      deps.createSchedule({
        channelId,
        instruction: carriedOverInstruction(todo, projectId),
        ...(todo.type === 'scheduled'
          ? { cron: todo.schedule!, ...(todo.timezone ? { timezone: todo.timezone } : {}) }
          : { runAt: todo.scheduledAt! }),
        createdBy: todo.createdBy ?? null,
        // The creator's name becomes the unattended turn's requester name: a member's
        // only — a name an outsider wrote is not carried (m-l); the id stands in.
        createdByName: todo.createdByType === 'member' ? todo.createdByName ?? null : null,
      });
      deps.resetTodo(todo.id);
      result.converted += 1;
    } catch (err) {
      // Left as it is on purpose: the schedule is still visible on the task,
      // and an operator can carry it over by hand. Losing it silently would be
      // worse than a task that still says `scheduled`.
      result.failures[todo.id] = message(err);
      console.error(`[migrateScheduledTodos] could not carry over task ${todo.id}:`, err);
    }
  }

  const failed = Object.keys(result.failures).length;
  console.log(
    `[migrateScheduledTodos] ${result.converted} task schedule(s) carried over to agent chats, ` +
    `${result.skipped} spent task(s) reset, ${failed} left in place`,
  );
  return result;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
