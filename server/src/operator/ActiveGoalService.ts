import { eq } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';
import type { DrizzleDb } from '../db/index.js';
import { activeGoals, type ActiveGoalRow } from '../db/schema.js';

/**
 * Maximum length (in characters) of an active goal string. Goals longer than
 * this are rejected at the service boundary. See D20 in the workflow
 * control-room design.
 */
export const ACTIVE_GOAL_MAX_LEN = 500;

export type ActiveGoalActorKind = 'user' | 'operator';

export interface ActiveGoalActor {
  actorKind: ActiveGoalActorKind;
  actorId: string;
}

export interface ActiveGoalServiceClock {
  now: () => number;
}

/**
 * CRUD over the `active_goals` table — exactly one row per channel.
 *
 * `set` performs an upsert (SELECT-then-INSERT-or-UPDATE inside a single
 * transaction) so the channel-unique constraint is honored without races.
 * Validation (non-empty, length ≤ {@link ACTIVE_GOAL_MAX_LEN}) runs before
 * any DB I/O. A cleared goal is represented by row absence — `clear` deletes
 * the row.
 */
export class ActiveGoalService {
  private readonly clock: ActiveGoalServiceClock;

  constructor(
    private readonly db: DrizzleDb,
    clock?: ActiveGoalServiceClock,
  ) {
    this.clock = clock ?? { now: () => Date.now() };
  }

  get(channelId: string): ActiveGoalRow | undefined {
    return this.db
      .select()
      .from(activeGoals)
      .where(eq(activeGoals.channelId, channelId))
      .all()[0];
  }

  set(channelId: string, goal: string, actor: ActiveGoalActor): ActiveGoalRow {
    const trimmed = goal.trim();
    if (trimmed.length === 0) {
      throw new Error('active goal must be a non-empty string');
    }
    if (trimmed.length > ACTIVE_GOAL_MAX_LEN) {
      throw new Error(
        `active goal exceeds maximum length of ${ACTIVE_GOAL_MAX_LEN} characters`,
      );
    }

    return this.db.transaction((tx) => {
      const now = this.clock.now();
      const existing = tx
        .select()
        .from(activeGoals)
        .where(eq(activeGoals.channelId, channelId))
        .all()[0];

      if (existing) {
        tx.update(activeGoals)
          .set({
            goal: trimmed,
            status: 'in_progress',
            setByActorKind: actor.actorKind,
            setByActorId: actor.actorId,
            lastUpdatedAt: now,
          })
          .where(eq(activeGoals.channelId, channelId))
          .run();
        return {
          ...existing,
          goal: trimmed,
          status: 'in_progress',
          setByActorKind: actor.actorKind,
          setByActorId: actor.actorId,
          lastUpdatedAt: now,
        };
      }

      const row: ActiveGoalRow = {
        id: ids.activeGoal(),
        channelId,
        goal: trimmed,
        status: 'in_progress',
        setByActorKind: actor.actorKind,
        setByActorId: actor.actorId,
        startedAt: now,
        lastUpdatedAt: now,
      };
      tx.insert(activeGoals).values(row).run();
      return row;
    });
  }

  clear(channelId: string): void {
    this.db
      .delete(activeGoals)
      .where(eq(activeGoals.channelId, channelId))
      .run();
  }
}
