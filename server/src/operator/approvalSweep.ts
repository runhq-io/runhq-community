import type { OperatorApprovalService } from './approvalService.js';
import type { OperatorQuestionService } from './OperatorQuestionService.js';
import type { OperatorService } from './OperatorService.js';

export const APPROVAL_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export interface ApprovalSweepInput {
  approvalService: OperatorApprovalService;
  now: number;
}

export function runApprovalSweep(input: ApprovalSweepInput): number {
  return input.approvalService.expirePending(input.now);
}

/**
 * Sweep result for the question-expiry pass.
 *
 * `expiredQuestionIds` is the set of question rows the question service just
 * transitioned `pending → expired`; `failedTurnIds` is the subset of those
 * whose owning turn was still in `awaiting_user` and was transitioned
 * `awaiting_user → failed` (with lifecycle status `failed` and
 * `error='question_expired'`). The two counts can diverge if a concurrent
 * `resumeTurn` already advanced the turn out of `awaiting_user` between the
 * question expire and the per-turn failure write — see
 * {@link OperatorService.failTurnFromQuestionExpiry} for the race analysis.
 */
export interface QuestionSweepResult {
  expiredQuestionIds: string[];
  failedTurnIds: string[];
}

export interface QuestionSweepInput {
  questionService: OperatorQuestionService;
  operatorService: Pick<OperatorService, 'failTurnFromQuestionExpiry'>;
}

/**
 * M8 D15 question retention pass. Mirrors {@link runApprovalSweep} but for
 * `operator_user_questions`:
 *
 *   1. Ask the question service to expire any pending rows past their TTL.
 *   2. For each newly expired row, fail the owning turn via
 *      {@link OperatorService.failTurnFromQuestionExpiry}, which performs
 *      the `awaiting_user → failed` phase transition (posting the
 *      i18n "Operator gave up waiting" notice) and releases the lifecycle
 *      lock with `error='question_expired'`.
 *
 * Per-turn failures are awaited sequentially. Volume is bounded by the
 * one-pending-question-per-turn invariant: at most one expired row per
 * suspended turn per sweep cycle, and the typical steady state is zero. A
 * single failed turn write is cheap (one phase transition + one row update),
 * so sequential execution keeps the audit log readable without risking
 * write contention on the better-sqlite3 connection.
 *
 * Returns both ID lists so callers can log/metric the cycle.
 */
export async function runQuestionSweep(
  input: QuestionSweepInput,
): Promise<QuestionSweepResult> {
  const expiredQuestionIds = input.questionService.expirePending();
  const failedTurnIds: string[] = [];
  for (const qid of expiredQuestionIds) {
    const q = input.questionService.getById(qid);
    if (!q) continue;
    await input.operatorService.failTurnFromQuestionExpiry(q.turnId, qid);
    failedTurnIds.push(q.turnId);
  }
  return { expiredQuestionIds, failedTurnIds };
}
