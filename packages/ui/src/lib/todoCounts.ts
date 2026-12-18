import type { Todo } from '@runhq/server-protocol';
import { isTerminalStatus } from '@runhq/server-protocol';

/** A todo is "open" when it is not archived and not in a terminal status.
 *  Terminal = cancelled or any deployed:<env> (done/reviewed/merged are still
 *  in flight). */
export function isOpenTodo(t: Pick<Todo, 'status' | 'isArchived'>): boolean {
  return !t.isArchived && !isTerminalStatus(t.status);
}
