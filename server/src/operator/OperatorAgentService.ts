import { eq } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from '../db/schema.js';
import { operatorAgents, type OperatorAgentRow } from '../db/schema.js';
import type { ids as IdGen } from '@runhq/server-shared';

/**
 * Default model for newly-provisioned operators. M5 ships with Opus 4.7;
 * the model can be changed per-operator via {@link OperatorAgentService.update}.
 */
export const DEFAULT_OPERATOR_MODEL = 'claude-opus-4-7';

/**
 * Default extended-thinking budget (tokens) for newly-provisioned operators.
 * Mirrors the SQL-level default on `operator_agents.thinking_budget` so a row
 * inserted via this service has the same shape as one inserted by hand.
 */
export const DEFAULT_THINKING_BUDGET_TOKENS = 4096;

/**
 * CRUD + lazy-factory for operator agents.
 *
 * One operator agent corresponds to exactly one chat channel — enforced at the
 * SQL layer by `UNIQUE(operator_agents.channel_id)`. {@link ensureForChannel}
 * is the canonical entry point: it returns the existing operator for the
 * channel or creates one if none exists, and is safe under concurrent callers
 * (the underlying INSERT uses `ON CONFLICT DO NOTHING` followed by a
 * re-SELECT so two callers racing past the SELECT both end up returning the
 * same row).
 */
export class OperatorAgentService {
  private readonly db: BetterSQLite3Database<typeof schema>;
  private readonly ids: typeof IdGen;

  constructor(deps: {
    db: BetterSQLite3Database<typeof schema>;
    ids: typeof IdGen;
  }) {
    this.db = deps.db;
    this.ids = deps.ids;
  }

  /**
   * Returns the existing operator for `channelId`, or creates one with the
   * defaults defined above. Idempotent under concurrent callers.
   */
  ensureForChannel(
    channelId: string,
    workflowId: string,
    now: number = Date.now(),
  ): OperatorAgentRow {
    const existing = this.getByChannelId(channelId);
    if (existing) return existing;

    const id = this.ids.operatorAgent();
    this.db
      .insert(operatorAgents)
      .values({
        id,
        channelId,
        workflowId,
        model: DEFAULT_OPERATOR_MODEL,
        systemPrompt: null,
        thinkingBudget: DEFAULT_THINKING_BUDGET_TOKENS,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .run();

    // Re-select to retrieve the canonical row. If our INSERT lost the race
    // against another caller's INSERT, the conflict was silently ignored and
    // this SELECT returns the winning row instead.
    const row = this.getByChannelId(channelId);
    if (!row) {
      throw new Error(
        `OperatorAgentService.ensureForChannel: insert+reselect missed for channel ${channelId}`,
      );
    }
    return row;
  }

  get(operatorId: string): OperatorAgentRow | null {
    const rows = this.db
      .select()
      .from(operatorAgents)
      .where(eq(operatorAgents.id, operatorId))
      .all();
    return rows[0] ?? null;
  }

  getByChannelId(channelId: string): OperatorAgentRow | null {
    const rows = this.db
      .select()
      .from(operatorAgents)
      .where(eq(operatorAgents.channelId, channelId))
      .all();
    return rows[0] ?? null;
  }

  /**
   * Apply a partial patch to the named operator. Always bumps `updatedAt`.
   * Throws if no row matches `operatorId`.
   */
  update(
    operatorId: string,
    patch: Partial<Pick<OperatorAgentRow, 'model' | 'systemPrompt' | 'thinkingBudget'>>,
  ): OperatorAgentRow {
    const updates: Partial<OperatorAgentRow> = { updatedAt: Date.now() };
    if (patch.model !== undefined) updates.model = patch.model;
    if (patch.systemPrompt !== undefined) updates.systemPrompt = patch.systemPrompt;
    if (patch.thinkingBudget !== undefined) updates.thinkingBudget = patch.thinkingBudget;

    this.db
      .update(operatorAgents)
      .set(updates)
      .where(eq(operatorAgents.id, operatorId))
      .run();

    const row = this.get(operatorId);
    if (!row) {
      throw new Error(
        `OperatorAgentService.update: unknown operatorId ${operatorId}`,
      );
    }
    return row;
  }

  /**
   * Idempotent — does not throw when no row matches.
   */
  deleteByChannelId(channelId: string): void {
    this.db
      .delete(operatorAgents)
      .where(eq(operatorAgents.channelId, channelId))
      .run();
  }
}
