// server/src/services/ticketWorkStart.ts
/**
 * "Work has started on this ticket" — the forward half of the job→ticket status
 * bridge.
 *
 * A ticket that has a job is being worked on, so it must read `in_progress`
 * rather than `pending`/`planned`. Before this module the ONLY writer of that
 * transition lived in the client (`TodoView.handleAssignAgent` and
 * `CreateTodoModal`), so every other way of putting an agent on a ticket left it
 * stuck at `pending`: the widget triager assign, the widget-chat `assign_ticket`
 * tool, widget auto-assign, and the cron scheduler. The sidebar's lifecycle
 * badge then rendered an empty circle ("To do") for a ticket whose agent was
 * visibly working.
 *
 * The fix moves ownership to the server, at the one seam every entry point
 * crosses: a job is created (or observed working) for a linked ticket.
 *
 * This is the mirror image of `resumedRoundTicketSync`, and the two are disjoint
 * by construction:
 *
 *   - `ticketWorkStart`      acts on tickets BELOW `in_progress` (pending/planned)
 *   - `resumedRoundTicketSync`  acts on tickets AT OR ABOVE `done`
 *
 * so they can both run on the same job event without racing each other.
 */
import { todoStatusRank, type TodoStatus } from '@runhq/server-protocol';
import type { Job } from '@runhq/server-protocol';
import type { ServerEventBus } from '../events/ServerEventBus.js';

/**
 * Should a ticket advance to `in_progress` because a job is now working it?
 *
 * - `pending` / `planned` — work hasn't started yet; advance.
 * - `in_progress`         — already there; no-op.
 * - `done` / `reviewed` / `merged` / `deployed(:env)` — at or past the finish
 *   line. Never downgraded here; a resumed session that genuinely reopens one of
 *   these is `resumedRoundTicketSync`'s job (and for shipped tickets it demands
 *   evidence of a real round of work first).
 * - `cancelled` — deliberately abandoned. It ranks BELOW `pending`, so it must be
 *   excluded explicitly; a stray job event must not resurrect it.
 */
export function shouldStartTicketWork(status: TodoStatus): boolean {
  if (status === 'cancelled') return false;
  return todoStatusRank(status) < todoStatusRank('in_progress');
}

/** The minimal linked-ticket shape the decision needs. */
export interface TicketWorkStartTicket {
  id: string;
  status: TodoStatus;
  canonicalTaskId?: string | null;
}

/** Side-effecting dependencies, injected so the decision path is testable. */
export interface TicketWorkStartDeps {
  /** Load the current linked ticket, or null if it's gone / not linked. */
  getTicket: (todoId: string) => Promise<TicketWorkStartTicket | null>;
  /** Persist the advance (writes `in_progress` on the canonical task). */
  setInProgress: (canonicalTaskId: string) => Promise<void>;
  /** Notify listeners after a successful advance (re-read + emit change). */
  onStarted: (ticketId: string) => Promise<void>;
}

/**
 * Advance a job's linked ticket to `in_progress` when the policy calls for it.
 * Returns `true` iff an advance was actually written.
 */
export async function startTicketWork(todoId: string, deps: TicketWorkStartDeps): Promise<boolean> {
  const ticket = await deps.getTicket(todoId);
  if (!ticket || !ticket.canonicalTaskId) return false;
  if (!shouldStartTicketWork(ticket.status)) return false;
  await deps.setInProgress(ticket.canonicalTaskId);
  await deps.onStarted(ticket.id);
  return true;
}

/**
 * Subscribe the ticket-start bridge to the job lifecycle.
 *
 * Two observation points, both enforcing the same invariant ("a ticket with a
 * live job is not `pending`"):
 *
 *   - `created` — the universal seam. Every entry point that puts an agent on a
 *     ticket ends in a `job:change`/`created` carrying `todoId`: the Todo page
 *     (POST /jobs), `JobCreator` (cron scheduler + widget chat-agent fallback)
 *     and `WidgetCoderLauncher` (GitHub-linked widget assigns).
 *   - `updated` + `working` — the healer. It catches tickets whose job predates
 *     this bridge, and tickets a human downgraded underneath a running agent.
 *
 * Errors are swallowed and logged: the ticket status is a projection of job
 * state, so a transient BE failure must never break job creation, and an
 * unhandled rejection in a fire-and-forget tail must never crash the process.
 */
export function wireTicketWorkStart(eventBus: ServerEventBus, deps: TicketWorkStartDeps): void {
  eventBus.on('job:change', (job: Job, action) => {
    const started = action === 'created' || (action === 'updated' && job.status === 'working');
    if (!started || !job.todoId) return;
    void startTicketWork(job.todoId, deps).catch((error) => {
      console.warn(`[ticketWorkStart] Failed to advance todo ${job.todoId} to in_progress:`, error);
    });
  });
}
