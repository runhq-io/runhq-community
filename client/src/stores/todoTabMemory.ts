/**
 * todoTabMemory — session-scoped, per-project memory of the Todo tab's open task.
 *
 * The Todo pane is kept mounted across tool switches (TabContent's
 * keep-alive), but WHICH task it shows lives solely in the URL's `?todo=`
 * param — and the routing layer rewrites the URL to the bare tool path on
 * every switch. So Todo → Jobs → Todo dropped the param and came back to the
 * plain list. This module records the last SETTLED todo view per project (a
 * task id, or null once the user closed it) so the routing layer can put the
 * task back in the URL when the Todo tab is re-entered — the Todo-tab twin of
 * jobsTabMemory.
 *
 * Deliberately session-only (a plain module map, not persisted), like the
 * jobs memory: a cold open lands on the remembered tab with the list. Entries
 * are validated against the live stores on read, so a deleted task or one
 * that has moved to another project degrades to "no task".
 */
import { useChannelStore, useJobStore, useTodoStore, type PaneSelection } from '@runhq/ui';

/** projectId → last settled todo view: a task id, or null = closed. */
const memory = new Map<string, string | null>();

/** The same record for the Jobs tool, which shows a not-started job from `?todo=`. */
const jobsToolMemory = new Map<string, string | null>();

export function rememberJobsToolTask(projectId: string, todoId: string | null): void {
  jobsToolMemory.set(projectId, todoId);
}

/** Record the settled Todo-tab view for a project. */
export function rememberTodoView(projectId: string, todoId: string | null): void {
  memory.set(projectId, todoId);
}

/**
 * The task the Todo tab should reopen when the project's Todo tab is entered
 * without an explicit task: the remembered one, if it still exists and still
 * belongs to this project.
 */
export function resolveTodoViewTask(projectId: string, recorded: ReadonlyMap<string, string | null> = memory): string | undefined {
  const id = recorded.get(projectId);
  if (!id) return undefined;
  const todo = useTodoStore.getState().todos.get(id);
  if (!todo) return undefined;
  const channel = useChannelStore.getState().getChannel(todo.channelId);
  return channel && channel.projectId !== projectId ? undefined : id;
}

/** The query string that opens `todoId` in the Todo tab (`''` for none). */
export function todoViewQuery(todoId: string | undefined): string {
  return todoId ? `?todo=${encodeURIComponent(todoId)}` : '';
}

/**
 * The query string a navigation to `selection` must carry so the Todo tab
 * reopens the project's remembered task, and the Jobs tool its remembered
 * not-started job (a selected job wins there). Empty for every other selection.
 */
export function rememberedViewQuery(projectId: string, selection: PaneSelection): string {
  if (selection.kind !== 'tab') return '';
  if (selection.tab === 'todo') return todoViewQuery(resolveTodoViewTask(projectId));
  if (selection.tab === 'jobs' && !useJobStore.getState().selectedJobId) {
    return todoViewQuery(resolveTodoViewTask(projectId, jobsToolMemory));
  }
  return '';
}

/** Test hook: drop all recorded views. */
export function resetTodoViewMemory(): void {
  memory.clear();
  jobsToolMemory.clear();
}
