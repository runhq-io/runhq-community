/**
 * TurnTraceStore — what a chat turn did, event by event.
 *
 * The service hands every `EngineTurn.emit` here before it goes to the room:
 * `append` assigns the event its place in the turn (`seq`, 1-based, dense)
 * and persists it, so a viewer who opens the room after the turn ran — or
 * whose socket missed a burst — reads the same trace the live viewers saw,
 * from `GET /assistant/turns/:turnId/trace`.
 *
 * Two tables. `assistant_turn_events` is the trace itself, one row per
 * event. `assistant_turns` names the turn's room and agent ONCE: the trace
 * route needs the room to check `view_channel` and the client needs the
 * agent to attribute the turn, and neither belongs on every event row —
 * a turn is hundreds of events on one (channel, agent). The turn row is
 * written with the first event, inside the same transaction, so a trace
 * never exists without its owner.
 *
 * Traces are working notes, not the record: the reply message in the room
 * is what stays. `pruneOlderThan` drops turns past a retention window and
 * runs once at boot.
 */

import { asc, eq, inArray, lt, max } from 'drizzle-orm';
import type { AssistantTraceEvent } from '@runhq/server-protocol';
import type { DrizzleDb } from '../db/index.js';
import { assistantTurnEvents, assistantTurns } from '../db/schema.js';

export interface TurnTrace {
  turnId: string;
  channelId: string;
  agentId: string;
  /** In `seq` order. */
  events: AssistantTraceEvent[];
}

/** How long a trace outlives its turn. The reply stays; its working notes go. */
export const TRACE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export class TurnTraceStore {
  constructor(private db: DrizzleDb, private now: () => Date = () => new Date()) {}

  /**
   * Persist one event of a turn and return its `seq`. The first event of a
   * turn also records the turn (room + agent). One transaction: the
   * assigned seq is `max(seq) + 1` for the turn, and nothing can interleave
   * between reading it and inserting (better-sqlite3 is synchronous, and the
   * service emits a turn's events one at a time).
   */
  append(turnId: string, channelId: string, agentId: string, event: AssistantTraceEvent): number {
    const createdAt = this.now();
    return this.db.transaction((tx) => {
      tx.insert(assistantTurns)
        .values({ turnId, channelId, agentId, createdAt })
        .onConflictDoNothing()
        .run();
      const last = tx
        .select({ seq: max(assistantTurnEvents.seq) })
        .from(assistantTurnEvents)
        .where(eq(assistantTurnEvents.turnId, turnId))
        .get();
      const seq = (last?.seq ?? 0) + 1;
      tx.insert(assistantTurnEvents)
        .values({ turnId, channelId, seq, event: JSON.stringify(event), createdAt })
        .run();
      return seq;
    });
  }

  /** The whole trace of a turn, or null for a turn that left none. */
  list(turnId: string): TurnTrace | null {
    const turn = this.db.select().from(assistantTurns).where(eq(assistantTurns.turnId, turnId)).get();
    if (!turn) return null;
    const rows = this.db
      .select({ event: assistantTurnEvents.event })
      .from(assistantTurnEvents)
      .where(eq(assistantTurnEvents.turnId, turnId))
      .orderBy(asc(assistantTurnEvents.seq))
      .all();
    const events: AssistantTraceEvent[] = [];
    for (const row of rows) {
      try {
        events.push(JSON.parse(row.event) as AssistantTraceEvent);
      } catch {
        // A row that will not parse is one event lost, not the whole trace.
      }
    }
    return { turnId, channelId: turn.channelId, agentId: turn.agentId, events };
  }

  /**
   * Drop every turn that started more than `ms` ago, events first. Returns
   * how many turns went. A turn is pruned on ITS start time, never on an
   * event's, so a trace is whole or gone — never a tail.
   */
  pruneOlderThan(ms: number): number {
    const cutoff = new Date(this.now().getTime() - ms);
    return this.db.transaction((tx) => {
      const stale = tx
        .select({ turnId: assistantTurns.turnId })
        .from(assistantTurns)
        .where(lt(assistantTurns.createdAt, cutoff))
        .all()
        .map((r) => r.turnId);
      if (stale.length === 0) return 0;
      // SQLite caps bound parameters per statement; a boot after a long
      // outage can have more stale turns than that.
      for (let i = 0; i < stale.length; i += 500) {
        const batch = stale.slice(i, i + 500);
        tx.delete(assistantTurnEvents).where(inArray(assistantTurnEvents.turnId, batch)).run();
        tx.delete(assistantTurns).where(inArray(assistantTurns.turnId, batch)).run();
      }
      return stale.length;
    });
  }
}
