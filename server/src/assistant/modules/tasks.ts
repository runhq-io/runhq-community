/**
 * The tasks module — the project's todo list as the caller sees it.
 *
 * Every read goes through `reads.listTasks({ userId })`, the same
 * caller-scoped read the todo routes serve, so a task the caller may not see
 * is a task that does not exist here: `get_task` finds its row in that list
 * rather than asking the store by id, which would need a second permission
 * check to get right. The counting behind readiness is the protocol's
 * `countProjectFigures` — the figures the assistant reports are the figures
 * the Overview shows.
 *
 * Lists are newest first and paged by `createdAt`: the `cursor` a page
 * returns is the creation time of its last row, and the next page is what
 * was created strictly before it. Creation times are epoch milliseconds, so a
 * tie means two rows created in the same millisecond — the one lost to the
 * strict comparison is the price of a cursor the model can read as a number.
 *
 * The paging and input helpers below are exported for the sibling modules
 * (jobs, metrics) so there is one definition of "a page" and one of "a
 * limit"; the module list itself keeps every list capped at MAX_LIST.
 */

import { READ_TOOL, countProjectFigures, isDeployedStatus, type Todo } from '@runhq/server-protocol';
import type { ModuleDeps } from './index.js';
import { MAX_LIST, clampLimit, cursorOf, pageNewestFirst, projectOfTodo, str } from './listing.js';
import type { AssistantModule, ServerTool } from './types.js';
import { taskText } from '../outsiderText.js';

/** A list row's description is a preview; `get_task` carries the whole body. */
const DESCRIPTION_PREVIEW_CHARS = 300;

/**
 * `deployed` matches every env-qualified `deployed:<env>` status too — the
 * model asks for "deployed tasks", not for one environment's id.
 */
function matchesStatus(todo: Todo, status: string | undefined): boolean {
  if (!status) return true;
  if (status === 'deployed') return isDeployedStatus(todo.status);
  return todo.status === status;
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

export function buildTasksModule(_deps: Pick<ModuleDeps, never>): AssistantModule {
  const listTasks: ServerTool = {
    definition: {
      name: 'list_tasks',
      label: 'Reading tasks',
      annotations: READ_TOOL,
      description:
        'Tasks (todos) the user can see, newest first, with a 300-character description preview — get_task has the full body. ' +
        'Filter by project and status; `limit` ≤ 100. Page with `cursor` (the `createdAt` of the last row) until it comes back null.',
      input_schema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          status: { type: 'string', description: 'pending | planned | in_progress | done | reviewed | merged | cancelled | deployed' },
          limit: { type: 'number' },
          cursor: { type: 'number', description: 'The `cursor` of the previous page: rows created before it.' },
        },
      },
    },
    run: async (input, { caller, reads, unattended }) => {
      const projectId = str(input.projectId);
      const status = str(input.status);
      const tasks = await reads.listTasks({ projectId, userId: caller.userId });
      const page = pageNewestFirst(
        tasks.filter((t) => matchesStatus(t, status)),
        (t) => t.createdAt,
        { limit: clampLimit(input.limit, MAX_LIST), cursor: cursorOf(input.cursor) },
      );
      const rows = page.rows.map((t) => {
        // A widget ticket's words reach an unattended turn only as the board shows them (R87).
        const text = taskText(t, unattended, previewOf(t));
        return {
        id: t.id,
        projectId: projectOfTodo(reads, t),
        title: text.title,
        ...(text.withheld ? { withheld: text.withheld } : {}),
        status: t.status,
        description: text.description,
        gitBranch: t.gitBranch ?? null,
        createdAt: t.createdAt,
        };
      });
      return { ok: true, result: { tasks: rows, cursor: page.cursor }, summary: `Listed ${plural(rows.length, 'task')}` };
    },
  };

  const getTask: ServerTool = {
    definition: {
      name: 'get_task',
      label: 'Reading the task',
      annotations: READ_TOOL,
      description:
        'One task in full: description, status, branch, the job assigned to it and its timestamps. ' +
        'Only tasks the user can see. Change its status with update_task_status.',
      input_schema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] },
    },
    run: async (input, { caller, reads, unattended }) => {
      const taskId = str(input.taskId);
      if (!taskId) return { ok: false, result: { error: 'taskId is required' }, summary: 'Missing task id' };
      const task = (await reads.listTasks({ userId: caller.userId })).find((t) => t.id === taskId);
      if (!task) return { ok: false, result: { error: 'No such task' }, summary: 'Unknown task' };
      const text = taskText(task, unattended, task.description ?? task.descriptionPreview ?? null);
      const row = {
        id: task.id,
        projectId: projectOfTodo(reads, task),
        title: text.title,
        ...(text.withheld ? { withheld: text.withheld } : {}),
        status: task.status,
        description: text.description,
        gitBranch: task.gitBranch ?? null,
        assignedJobId: task.jobId ?? null,
        isArchived: task.isArchived ?? false,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        completedAt: task.completedAt ?? null,
      };
      return { ok: true, result: { task: row }, summary: text.title ? `Read task "${text.title}"` : `Read task ${task.id}` };
    },
  };

  return {
    id: 'tasks',
    describe:
      "Tasks are the project's todo list; a task handed to an agent becomes a job on its own branch and opens a PR when ready. " +
      'Reads: list_tasks, get_task. Actions: create_task, update_task_status.',
    readiness: async ({ caller, reads, projectId }) => {
      const tasks = await reads.listTasks({ projectId, userId: caller.userId });
      // The task figures do not depend on the job rows; the jobs module counts those.
      const figures = countProjectFigures(tasks, []);
      return {
        state: 'ready',
        summary: `Tasks: ${figures.todoOpen} open, ${figures.inReview} awaiting review.`,
        missing: [],
        facts: { open: figures.todoOpen, total: figures.todoTotal, inReview: figures.inReview },
      };
    },
    tools: [listTasks, getTask],
  };
}

/**
 * A list-shaped row carries `descriptionPreview` and no `description`; a full
 * row carries both. Either way the list shows the first 300 characters.
 */
function previewOf(todo: Todo): string | null {
  const text = todo.description ?? todo.descriptionPreview ?? null;
  return text ? text.slice(0, DESCRIPTION_PREVIEW_CHARS) : null;
}
