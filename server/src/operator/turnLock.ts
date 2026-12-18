import { eq } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from '../db/schema.js';
import { operatorTurns, type OperatorTurnRow } from '../db/schema.js';

/**
 * Thrown by {@link claimTurnLock} when another operator turn is already
 * running on the same channel. The `channelId` field carries the contended
 * channel so callers can produce a useful error message / SSE event without
 * re-deriving it from context.
 *
 * The lock is enforced at the SQL layer by the partial-unique index
 * `idx_ot_running_per_channel` on `operator_turns(channel_id) WHERE status =
 * 'running'`. We translate that vendor-specific UNIQUE failure into this typed
 * error at this single chokepoint so callers don't need to grep messages.
 */
export class TurnLockBusyError extends Error {
  constructor(public channelId: string) {
    super(`Operator turn already running on channel ${channelId}`);
    this.name = 'TurnLockBusyError';
  }
}

export interface ClaimTurnLockArgs {
  db: BetterSQLite3Database<typeof schema>;
  operatorId: string;
  channelId: string;
  userMessageId: string;
  turnId: string;
  startedAt: number;
}

/**
 * Atomically claim the per-channel turn lock by inserting a `running`-status
 * row into `operator_turns`. The partial-unique index on
 * `(channel_id) WHERE status = 'running'` guarantees at most one running turn
 * per channel; a second concurrent claim surfaces as a UNIQUE constraint
 * violation, which we convert to {@link TurnLockBusyError}.
 *
 * The work runs inside a drizzle transaction. drizzle's `transaction()`
 * opens a DEFERRED transaction by default; the per-channel uniqueness is
 * enforced atomically by the partial-unique index, and better-sqlite3's
 * single synchronous connection serializes transactions, so an explicit
 * `BEGIN IMMEDIATE` is not required here.
 *
 * Returns the inserted row so callers have a canonical handle (id, startedAt,
 * phase, status) without a follow-up SELECT.
 */
export function claimTurnLock(a: ClaimTurnLockArgs): OperatorTurnRow {
  try {
    return a.db.transaction((tx) => {
      tx.insert(operatorTurns)
        .values({
          id: a.turnId,
          operatorId: a.operatorId,
          channelId: a.channelId,
          userMessageId: a.userMessageId,
          phase: 'understand',
          status: 'running',
          startedAt: a.startedAt,
        })
        .run();
      const row = tx
        .select()
        .from(operatorTurns)
        .where(eq(operatorTurns.id, a.turnId))
        .all()[0];
      if (!row) {
        throw new Error(
          `claimTurnLock: turn row missing after insert (turnId=${a.turnId})`,
        );
      }
      return row;
    });
  } catch (err: unknown) {
    if (err instanceof Error && /UNIQUE/.test(err.message)) {
      throw new TurnLockBusyError(a.channelId);
    }
    throw err;
  }
}

/**
 * Release the turn lock by transitioning its `status` to a terminal value and
 * stamping `endedAt` (defaults to now) plus optional accounting fields. After
 * this call, a subsequent {@link claimTurnLock} on the same channel will
 * succeed because the partial-unique index only covers `status = 'running'`.
 */
export function releaseTurnLock(
  db: BetterSQLite3Database<typeof schema>,
  turnId: string,
  status: 'completed' | 'failed' | 'cancelled',
  patch: {
    endedAt?: number;
    tokensIn?: number;
    tokensOut?: number;
    thinkingTokens?: number;
    toolCallCount?: number;
    error?: string;
  } = {},
): void {
  db.update(operatorTurns)
    .set({
      status,
      endedAt: patch.endedAt ?? Date.now(),
      tokensIn: patch.tokensIn,
      tokensOut: patch.tokensOut,
      thinkingTokens: patch.thinkingTokens,
      toolCallCount: patch.toolCallCount,
      error: patch.error,
    })
    .where(eq(operatorTurns.id, turnId))
    .run();
}
