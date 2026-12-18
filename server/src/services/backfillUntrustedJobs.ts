import { isUntrustedTodoSource, type TodoSourceType } from '@runhq/server-protocol';
import type { JobService } from './JobService.js';

export interface BackfillDeps {
  jobService: Pick<JobService, 'setUntrusted'> & {
    listBackfillCandidatesWithTodo: () => Array<{ id: string; todoId?: string | null; untrusted: boolean }>;
  };
  /** Resolve a todo's source type. Must not throw for the caller's sake —
   *  `backfillUntrustedJobs` treats any rejection as "skip this job". */
  resolveSourceType: (todoId: string) => Promise<TodoSourceType | null>;
}

/**
 * Best-effort background sweep: mark jobs whose canonical task is
 * not member-written (widget, errors, or a legacy Evolve task) as `untrusted`.
 *
 * Why this exists: `jobs.untrusted` defaults existing rows to 0 (trusted),
 * so widget-origin jobs created before the sandbox-confinement feature
 * shipped stay trusted forever. The clean signal
 * (`isUntrustedTodoSource(todo.sourceType)`) lives on the BE canonical task, not in
 * this server's local DB, so it can't be fixed with a SQL migration; it has
 * to be resolved per-job against the BE.
 *
 * Boot-critical classification (a pre-existing job about to have its
 * terminal restored) is handled inline in server.ts's restoration loop,
 * bounded to the small set of jobs actually being restored, in order,
 * before each one's PTY spawns — see the comment there for why that's the
 * ordering- and time-safe path. This sweep runs fire-and-forget (not
 * awaited, no boot-blocking timeout) over the narrow active set from
 * `listBackfillCandidatesWithTodo()`, to catch the remaining case: a legacy
 * widget job that respawns mid-session outside of restoration (e.g. a
 * design-loop respawn inheriting `untrusted` from its originating job).
 *
 * Safe to run repeatedly: it only ever flips 0→1 for untrusted-origin jobs and never
 * downgrades an already-untrusted job, so it's idempotent.
 */
export async function backfillUntrustedJobs(deps: BackfillDeps): Promise<number> {
  let flipped = 0;
  for (const job of deps.jobService.listBackfillCandidatesWithTodo()) {
    if (job.untrusted || !job.todoId) continue;
    try {
      const sourceType = await deps.resolveSourceType(job.todoId);
      if (isUntrustedTodoSource(sourceType)) {
        deps.jobService.setUntrusted(job.id, true);
        flipped++;
      }
    } catch {
      // Best-effort per job — one failed lookup (BE down, network blip,
      // etc.) must not abort the sweep for the remaining jobs.
    }
  }
  return flipped;
}
