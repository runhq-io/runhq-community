import { isUntrustedTodoSource, type TodoSourceType } from '@runhq/server-protocol';

/**
 * Task 19 (P1): boot-critical classification for the terminal-restoration
 * loop in server.ts. Extracted to a pure, directly-testable function so the
 * fail-closed behavior (skip restoring an ambiguous job's terminal when
 * classification FAILS) has a real unit test — the surrounding restoration
 * loop lives inline in server.ts's monolithic bootstrap function and has no
 * test harness of its own.
 *
 * A legacy widget job (created before `jobs.untrusted` existed) still reads
 * `untrusted === false` even though its canonical task's `sourceType` may be
 * `'widget'`. This resolves that ambiguity against the BE, right before the
 * job's terminal PTY is restored, so the strict sandbox applies from the
 * first byte of output — mirrors `backfillUntrustedJobs` (the fire-and-forget
 * background sweep for the same signal, see that module's header comment for
 * why boot-critical classification is handled separately, here, instead of
 * being folded into that sweep).
 *
 * Fail CLOSED: if `resolveSourceType` throws/rejects (e.g. the BE is
 * unreachable at boot) OR returns `null` (the canonical task is missing/
 * unresolvable — origin genuinely UNKNOWN, not "native"), we cannot confirm
 * this ambiguous job is safe to restore unconfined — `classificationFailed:
 * true` tells the caller to skip restoring this job's terminal entirely
 * (deferred to next boot) rather than risk an unconfined widget PTY. A job
 * that is already flagged untrusted, or has no `todoId` to classify against,
 * or classifies to a DEFINITIVE source (`'native'`, `'widget'`, `'evolve'`), never hits the
 * failure path.
 */
export interface LegacyJobClassificationResult {
  /** The job's untrusted flag to use for the restore about to happen. */
  untrusted: boolean;
  /**
   * true when an ambiguous job's classification lookup FAILED (threw) OR
   * returned `null` (unknown origin — cannot be trusted as "native"). The
   * caller must skip restoring this job's terminal when true.
   */
  classificationFailed: boolean;
}

export async function classifyLegacyJobForRestore(
  sess: { untrusted: boolean; todoId?: string | null },
  resolveSourceType: (todoId: string) => Promise<TodoSourceType | null>
): Promise<LegacyJobClassificationResult> {
  // Only an ambiguous legacy job (still unflagged, with a todo to classify
  // against) needs resolving. Already-flagged jobs and jobless/todo-less
  // sessions pass through untouched — never a failure.
  if (sess.untrusted !== false || !sess.todoId) {
    return { untrusted: sess.untrusted, classificationFailed: false };
  }
  try {
    const sourceType = await resolveSourceType(sess.todoId);
    if (sourceType === null) {
      // Unknown origin (canonical task missing/unresolvable) — cannot
      // confirm this ambiguous legacy job is safe to restore unconfined.
      // Fail closed, same as a thrown/rejected lookup.
      return { untrusted: sess.untrusted, classificationFailed: true };
    }
    return { untrusted: isUntrustedTodoSource(sourceType), classificationFailed: false };
  } catch {
    return { untrusted: sess.untrusted, classificationFailed: true };
  }
}
