/**
 * Who created each Pending job, as the filter beside the Jobs tabs offers it.
 *
 * A task's creator is an actor of a TYPE (`createdByType`), and an id means
 * something only within its type: a member's id is a workspace account, an
 * external creator's id is a widget user of the project's own app. The same
 * person can be both — on a project whose widget runs inside RunHQ, a member
 * filing through the widget arrives as an external creator under another id —
 * so ids from different types are never compared.
 *
 * The choices are therefore the workspace's members (in the server's member
 * directory) who created pending jobs, and one Widget choice for every job
 * reported through the widget. Jobs from agents, the system, or people no
 * longer in the workspace are offered no choice of their own.
 */
import type { Todo } from '@runhq/server-protocol';

export const WIDGET_CREATOR_KEY = 'widget';

export type TaskCreator =
  | { kind: 'member'; key: string; userId: string; name: string; count: number }
  | { kind: 'widget'; key: typeof WIDGET_CREATOR_KEY; name: string; count: number };

/** The filter choice a task falls under, or null when it has none. */
export function taskCreatorKey(task: Todo, isMember: (userId: string) => boolean): string | null {
  if (task.createdByType === 'external') return WIDGET_CREATOR_KEY;
  if (task.createdByType === 'member' && task.createdBy && isMember(task.createdBy)) return `member:${task.createdBy}`;
  return null;
}

/**
 * The creators of `tasks`: you first, then members by how many they created,
 * then by name; the widget last.
 */
export function taskCreators(
  tasks: readonly Todo[],
  opts: { currentUserId: string | null; members: ReadonlyMap<string, { name: string }> },
): TaskCreator[] {
  const isMember = (id: string) => opts.members.has(id);
  const members = new Map<string, Extract<TaskCreator, { kind: 'member' }>>();
  let widget = 0;
  for (const task of tasks) {
    const key = taskCreatorKey(task, isMember);
    if (key === null) continue;
    if (key === WIDGET_CREATOR_KEY) { widget += 1; continue; }
    const known = members.get(key);
    if (known) { known.count += 1; continue; }
    const userId = task.createdBy!;
    members.set(key, { kind: 'member', key, userId, name: opts.members.get(userId)!.name, count: 1 });
  }
  const mine = opts.currentUserId;
  const out: TaskCreator[] = [...members.values()].sort((a, b) =>
    Number(b.userId === mine) - Number(a.userId === mine)
    || b.count - a.count
    || a.name.localeCompare(b.name));
  if (widget > 0) out.push({ kind: 'widget', key: WIDGET_CREATOR_KEY, name: 'Widget', count: widget });
  return out;
}
