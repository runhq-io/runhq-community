import { and, asc, desc, eq, gt, gte } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';
import type { ChatMessage } from '@runhq/server-protocol';
import type { DrizzleDb } from '../db/index.js';
import { messages, conversations, operatorSummaries, operatorTurns } from '../db/schema.js';
import type { ChannelService } from '../services/ChannelService.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';

/**
 * Minimum number of new conversation messages required (since the latest
 * summary's `coversUntilSeq`, or 0 if no prior summary) before
 * {@link OperatorMemoryService.maybeCompact} is allowed to trip. Prevents a
 * just-started channel from being immediately compacted on a tiny opener and
 * keeps the summary's payload meaningful.
 */
export const MEMORY_MIN_COVERED_MESSAGES = 10;

/**
 * Compact whenever this many operator turns have completed since the latest
 * summary (or since channel inception when there is none). Chosen so that a
 * day-long pairing session that fires ~30 short turns naturally lands on a
 * checkpoint without the user having to ask. Tunable.
 */
export const MEMORY_COMPACT_EVERY_N_TURNS = 30;

/**
 * Token-budget gate: compact when the projected next-turn payload (the prior
 * summary + every uncompacted message) would exceed this fraction of the
 * Anthropic context window. Sized below 1.0 to leave room for the system
 * prompt, tool definitions, and the new user message.
 */
export const MEMORY_COMPACT_BUDGET_RATIO = 0.7;

/**
 * Default context window assumed when callers don't supply a
 * `modelRegistry.contextWindow` override. Mirrors the `claude-opus-4-7`
 * value baked into the rest of the operator stack (see plan §M8 D14).
 */
export const MEMORY_DEFAULT_CONTEXT_WINDOW = 200_000;

/**
 * Domain projection of an `operator_summaries` row. The raw row uses an
 * integer `editedByUser` flag and a nullable string for `supersededBy`; we
 * surface those as a clean boolean / `string | null` pair so consumers don't
 * have to know about the storage encoding.
 */
export interface OperatorSummary {
  id: string;
  channelId: string;
  messageId: string;
  coversUntilSeq: number;
  summaryText: string;
  generatedAt: number;
  supersededBy: string | null;
  editedByUser: boolean;
}

export interface OperatorMemorySummarizer {
  summarize: (
    channelId: string,
    prevSummary: string | null,
    msgs: ChatMessage[],
  ) => Promise<string>;
}

export interface OperatorMemoryModelRegistry {
  contextWindow: (model: string) => number;
}

export type OperatorMemoryTokenCount = (text: string) => number;

/**
 * Sensible default token estimator: ~4 characters per token. Adequate for the
 * budget gate, which only needs an order-of-magnitude approximation — a
 * higher-fidelity tokenizer can be swapped in via the constructor when
 * available.
 */
export const defaultTokenCount: OperatorMemoryTokenCount = (text: string) =>
  Math.ceil(text.length / 4);

export class SummaryNotFoundError extends Error {
  constructor(id: string) {
    super(`operator summary not found: ${id}`);
    this.name = 'SummaryNotFoundError';
  }
}

/**
 * Decides when a channel's operator history should be compacted and writes
 * the resulting summary. Tracks summaries via the `operator_summaries`
 * table, posts a pinned `cardKind: 'operator_summary'` chat message for each
 * one, and emits `agent:summary` so downstream subscribers can broadcast the
 * change without polling.
 *
 * Trigger logic (see {@link maybeCompact}):
 *  1. Skip if the latest summary was edited by the user — manual overrides
 *     are sticky and only the user clearing the flag (via a new
 *     summary) can re-enable auto-compaction.
 *  2. Require at least {@link MEMORY_MIN_COVERED_MESSAGES} new messages
 *     since the latest `coversUntilSeq`, else there's nothing material to
 *     summarize.
 *  3. Trip on either: (a) `turnCount >= MEMORY_COMPACT_EVERY_N_TURNS` since
 *     the last summary, OR (b) the projected next-turn payload exceeds
 *     `MEMORY_COMPACT_BUDGET_RATIO × contextWindow`.
 *
 * On compaction the previous summary's `supersededBy` is set to the new
 * row's id inside the same transaction so consumers always see a coherent
 * chain.
 */
export class OperatorMemoryService {
  constructor(
    private readonly db: DrizzleDb,
    private readonly channelService: ChannelService,
    private readonly summarizer: OperatorMemorySummarizer,
    private readonly eventBus: ServerEventBus,
    private readonly modelRegistry: OperatorMemoryModelRegistry = {
      contextWindow: () => MEMORY_DEFAULT_CONTEXT_WINDOW,
    },
    private readonly tokenCount: OperatorMemoryTokenCount = defaultTokenCount,
  ) {}

  /**
   * Fetch a single summary by id, or undefined if no such row exists. Used
   * by the HTTP PATCH route to authorise the requester against the row's
   * owning channel before invoking {@link markEditedByUser} — mirrors the
   * `OperatorQuestionService.getById` pattern.
   */
  getById(summaryId: string): OperatorSummary | undefined {
    const row = this.db
      .select()
      .from(operatorSummaries)
      .where(eq(operatorSummaries.id, summaryId))
      .all()[0];
    return row ? rowToSummary(row) : undefined;
  }

  /**
   * Latest (non-superseded) summary row for the channel, or undefined if
   * the channel has never been compacted.
   */
  getLatestSummary(channelId: string): OperatorSummary | undefined {
    const row = this.db
      .select()
      .from(operatorSummaries)
      .where(eq(operatorSummaries.channelId, channelId))
      .orderBy(desc(operatorSummaries.generatedAt))
      .limit(1)
      .all()[0];
    return row ? rowToSummary(row) : undefined;
  }

  /**
   * All summary rows for the channel, newest-first. Includes superseded
   * rows so callers can render the history chain.
   */
  listSummaries(channelId: string): OperatorSummary[] {
    return this.db
      .select()
      .from(operatorSummaries)
      .where(eq(operatorSummaries.channelId, channelId))
      .orderBy(desc(operatorSummaries.generatedAt))
      .all()
      .map(rowToSummary);
  }

  /**
   * Evaluate the trigger conditions for `channelId` and, if all gates pass,
   * generate a new summary, persist it, post the card, and mark the prior
   * summary superseded. Returns `true` iff a new summary was written.
   *
   * Idempotent within a single invocation — concurrent callers are
   * serialized by the underlying SQLite transaction; the worst-case race
   * produces two overlapping summaries which still chain correctly via
   * `supersededBy` (newer wins on the next read).
   */
  async maybeCompact(channelId: string): Promise<boolean> {
    const latest = this.getLatestSummary(channelId);
    if (latest?.editedByUser) return false;

    const fromSeq = latest?.coversUntilSeq ?? 0;
    const newMsgs = this.fetchMessagesSinceSeq(channelId, fromSeq);
    if (newMsgs.length < MEMORY_MIN_COVERED_MESSAGES) return false;

    const turnCount = this.countTurnsSinceSeq(channelId, latest);
    const projected = this.estimateProjectedBudget(latest, newMsgs);
    const window = this.modelRegistry.contextWindow('claude-opus-4-7');
    const budgetOver = projected > window * MEMORY_COMPACT_BUDGET_RATIO;
    if (turnCount < MEMORY_COMPACT_EVERY_N_TURNS && !budgetOver) return false;

    const summaryText = await this.summarizer.summarize(
      channelId,
      latest?.summaryText ?? null,
      newMsgs,
    );

    // Use the seq of the newest covered message as the high-water mark.
    // Messages without seq (legacy rows) are filtered upstream by
    // fetchMessagesSinceSeq, so the non-null assertion is safe.
    const coversUntilSeq = newMsgs[newMsgs.length - 1].seq!;
    const id = ids.operatorSummary();
    const now = Date.now();

    // Post the pinned card first so we have its messageId to persist on the
    // row, matching the OperatorPlanService / OperatorQuestionService pattern.
    // A failed card-post aborts the write; a failed insert leaves an orphan
    // card (renderable but inert) — the lesser evil vs. a row with no card.
    const snapshot = {
      id,
      summaryText,
      coversUntilSeq,
      editedByUser: false,
    };
    const cardMessage = this.channelService.addConversationMessage(
      channelId,
      'system',
      this.renderCardBody(summaryText),
      {
        cardKind: 'operator_summary',
        summarySnapshot: JSON.stringify(snapshot),
        senderId: 'system:operator',
        senderName: 'Operator',
      },
    );

    this.db.transaction((tx) => {
      tx.insert(operatorSummaries)
        .values({
          id,
          channelId,
          messageId: cardMessage.id,
          coversUntilSeq,
          summaryText,
          generatedAt: now,
          supersededBy: null,
          editedByUser: 0,
        })
        .run();
      if (latest) {
        tx.update(operatorSummaries)
          .set({ supersededBy: id })
          .where(eq(operatorSummaries.id, latest.id))
          .run();
      }
    });

    const inserted = this.getLatestSummary(channelId)!;
    this.eventBus.emit('agent:summary', {
      channelId,
      summary: inserted,
    });
    return true;
  }

  /**
   * Mark a summary as user-edited and overwrite its text. Future
   * {@link maybeCompact} calls will skip the channel until a new compaction
   * supersedes this row (which requires explicit user action to clear the
   * `editedByUser` flag on the new row — by default new auto-compactions
   * carry `editedByUser=false`).
   *
   * Patches the pinned card metadata in place so clients re-rendering the
   * card see the new text without a separate fetch.
   */
  markEditedByUser(summaryId: string, newText: string): OperatorSummary {
    const row = this.db
      .select()
      .from(operatorSummaries)
      .where(eq(operatorSummaries.id, summaryId))
      .all()[0];
    if (!row) throw new SummaryNotFoundError(summaryId);

    this.db
      .update(operatorSummaries)
      .set({ summaryText: newText, editedByUser: 1 })
      .where(eq(operatorSummaries.id, summaryId))
      .run();

    const updatedSnapshot = {
      id: row.id,
      summaryText: newText,
      coversUntilSeq: row.coversUntilSeq,
      editedByUser: true,
    };
    this.channelService.updateMessageMetadata(row.messageId, {
      cardKind: 'operator_summary',
      summarySnapshot: JSON.stringify(updatedSnapshot),
      senderId: 'system:operator',
      senderName: 'Operator',
    });

    return {
      id: row.id,
      channelId: row.channelId,
      messageId: row.messageId,
      coversUntilSeq: row.coversUntilSeq,
      summaryText: newText,
      generatedAt: row.generatedAt,
      supersededBy: row.supersededBy ?? null,
      editedByUser: true,
    };
  }

  /**
   * Read every conversation message for the channel whose `seq` is strictly
   * greater than `fromSeq`. Messages without a `seq` (legacy rows pre-M3)
   * cannot participate in the seq-based watermark and are skipped — they're
   * already covered by any future summary that observes a higher seq.
   */
  private fetchMessagesSinceSeq(
    channelId: string,
    fromSeq: number,
  ): ChatMessage[] {
    const conv = this.db
      .select()
      .from(conversations)
      .where(eq(conversations.agentId, channelId))
      .get();
    if (!conv) return [];
    const rows = this.db
      .select()
      .from(messages)
      .where(and(eq(messages.conversationId, conv.id), gt(messages.seq, fromSeq)))
      .orderBy(asc(messages.seq))
      .all();
    return rows.map((row) => {
      const metadata = row.metadata ? JSON.parse(row.metadata) : {};
      return {
        id: row.id,
        role: row.role as 'user' | 'assistant' | 'system',
        content: row.content,
        metadata,
        seq: row.seq ?? undefined,
        createdAt:
          row.createdAt instanceof Date
            ? row.createdAt.toISOString()
            : String(row.createdAt),
      };
    });
  }

  /**
   * Count operator turns on this channel that started at or after the
   * latest summary's `generatedAt` (or from the beginning of time when no
   * summary exists). Uses `startedAt` rather than `endedAt` so an in-flight
   * burst of turns can still push us past the threshold.
   */
  private countTurnsSinceSeq(
    channelId: string,
    latest: OperatorSummary | undefined,
  ): number {
    const sinceTs = latest?.generatedAt ?? 0;
    const rows = this.db
      .select({ id: operatorTurns.id })
      .from(operatorTurns)
      .where(
        and(
          eq(operatorTurns.channelId, channelId),
          gte(operatorTurns.startedAt, sinceTs),
        ),
      )
      .all();
    return rows.length;
  }

  /**
   * Approximate the next assembled-prompt size: every uncompacted message's
   * body plus the prior summary (if any). Deliberately ignores tool
   * definitions and the system prompt — those are fixed overhead the
   * compaction can't reduce, so it's safe to leave them out of the trigger
   * estimate. The `MEMORY_COMPACT_BUDGET_RATIO` already reserves headroom
   * for them.
   */
  private estimateProjectedBudget(
    latest: OperatorSummary | undefined,
    newMsgs: ChatMessage[],
  ): number {
    let total = 0;
    if (latest) total += this.tokenCount(latest.summaryText);
    for (const m of newMsgs) total += this.tokenCount(m.content);
    return total;
  }

  /**
   * Plain-text fallback for clients that don't render the `operator_summary`
   * card. Kept short — the metadata snapshot is the canonical representation.
   */
  private renderCardBody(summaryText: string): string {
    return `Summary: ${summaryText}`;
  }
}

function rowToSummary(
  row: typeof operatorSummaries.$inferSelect,
): OperatorSummary {
  return {
    id: row.id,
    channelId: row.channelId,
    messageId: row.messageId,
    coversUntilSeq: row.coversUntilSeq,
    summaryText: row.summaryText,
    generatedAt: row.generatedAt,
    supersededBy: row.supersededBy ?? null,
    editedByUser: row.editedByUser === 1,
  };
}
