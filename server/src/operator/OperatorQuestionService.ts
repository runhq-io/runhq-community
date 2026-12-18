import { and, desc, eq, lt, or } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';
import type { DrizzleDb } from '../db/index.js';
import { operatorUserQuestions } from '../db/schema.js';
import type { ChannelService } from '../services/ChannelService.js';

/**
 * How long a pending operator → user question remains answerable before it is
 * eligible for expiration. Matches the 24-hour TTL specified in the M8
 * Cooperation Primitives design (line 587 of the plan, D15).
 */
export const QUESTION_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Cap on the number of option strings that can be attached to a single
 * question. Past this the QuestionCard becomes unusable; operators that need
 * more choices should reframe the question.
 */
export const QUESTION_MAX_OPTIONS = 20;

/**
 * Maximum length (in characters) of the question prompt itself. Mirrors the
 * other operator card-text caps in this directory so all surfaces remain
 * single-glance readable.
 */
export const QUESTION_MAX_LEN = 500;

export type OperatorUserQuestionStatus = 'pending' | 'answered' | 'expired';

export interface OperatorUserQuestion {
  id: string;
  turnId: string;
  channelId: string;
  question: string;
  options: string[] | null;
  multiselect: boolean;
  blocking: boolean;
  cardMessageId: string;
  status: OperatorUserQuestionStatus;
  answer: string | string[] | null;
  createdAt: number;
  resolvedAt: number | null;
  expiresAt: number;
}

export interface CreateQuestionInput {
  turnId: string;
  channelId: string;
  question: string;
  options?: string[];
  multiselect: boolean;
  blocking: boolean;
}

export interface OperatorQuestionServiceClock {
  now: () => number;
}

export class QuestionNotFoundError extends Error {
  constructor(id: string) {
    super(`operator question not found: ${id}`);
    this.name = 'QuestionNotFoundError';
  }
}

export class QuestionAlreadyResolvedError extends Error {
  constructor(id: string, status: OperatorUserQuestionStatus) {
    super(`question ${id} already resolved (status=${status})`);
    this.name = 'QuestionAlreadyResolvedError';
  }
}

export class QuestionExpiredError extends Error {
  constructor(id: string) {
    super(`question ${id} has expired`);
    this.name = 'QuestionExpiredError';
  }
}

/**
 * Lifecycle of structured operator → user questions backed by the
 * `operator_user_questions` table. Each pending question is rendered as a
 * `system`-role chat message with `metadata.cardKind === 'question_card'` and
 * a JSON-serialized `questionSnapshot` so the client can render an
 * interactive card without a separate fetch. The row is the source of truth;
 * the card metadata is a rendering of it and is patched in place on every
 * state change (answer, expiry) via `ChannelService.updateMessageMetadata`.
 *
 * Invariants enforced at the service boundary:
 *  - At most one `pending` question per `turnId` at any time.
 *  - A question with an `options` list only accepts answers drawn from those
 *    options.
 *  - `multiselect=true` questions require array answers; `false` requires a
 *    single string.
 *  - Only `pending` questions can be answered. Answering an `expired` or
 *    `answered` question throws.
 *  - Past-TTL pending questions are transitioned to `expired` lazily via
 *    `expirePending()` (typically driven by a sweep loop).
 */
export class OperatorQuestionService {
  private readonly clock: OperatorQuestionServiceClock;

  constructor(
    private readonly db: DrizzleDb,
    private readonly channelService: ChannelService,
    clock?: OperatorQuestionServiceClock,
  ) {
    this.clock = clock ?? { now: () => Date.now() };
  }

  async createQuestion(input: CreateQuestionInput): Promise<OperatorUserQuestion> {
    const question = input.question.trim();
    if (question.length === 0) {
      throw new Error('question must be a non-empty string');
    }
    if (question.length > QUESTION_MAX_LEN) {
      throw new Error(
        `question exceeds maximum length of ${QUESTION_MAX_LEN} characters`,
      );
    }

    let options: string[] | null = null;
    if (input.options !== undefined) {
      if (!Array.isArray(input.options)) {
        throw new Error('options must be an array of strings');
      }
      if (input.options.length > QUESTION_MAX_OPTIONS) {
        throw new Error(
          `options exceeds maximum count of ${QUESTION_MAX_OPTIONS} (got ${input.options.length})`,
        );
      }
      for (const opt of input.options) {
        if (typeof opt !== 'string' || opt.length === 0) {
          throw new Error('every option must be a non-empty string');
        }
      }
      options = [...input.options];
    }

    // Enforce the one-pending-question-per-turn invariant. A SELECT-then-INSERT
    // race is theoretically possible under concurrent writers, but operator
    // turns are single-threaded by `turnLock` upstream — at most one writer
    // can ever be in this code path for a given turn at a time, so the read
    // is safe.
    const existingPending = this.db
      .select()
      .from(operatorUserQuestions)
      .where(
        and(
          eq(operatorUserQuestions.turnId, input.turnId),
          eq(operatorUserQuestions.status, 'pending'),
        ),
      )
      .all();
    if (existingPending.length > 0) {
      throw new Error(
        `a question is already pending for turn ${input.turnId} (qid=${existingPending[0].id})`,
      );
    }

    const id = ids.operatorUserQuestion();
    const now = this.clock.now();
    const expiresAt = now + QUESTION_TTL_MS;

    // Post the question card first so we have its messageId to persist on the
    // row. Mirrors OperatorPlanService — a failed card-post leaves no orphan
    // row; a failed row-insert leaves an orphan card, which is the lesser
    // evil (a stale card with no DB row can't be answered, vs. a row with no
    // card cannot be rendered).
    const snapshot = {
      id,
      question,
      options,
      multiselect: input.multiselect,
      status: 'pending' as const,
    };
    const message = this.channelService.addConversationMessage(
      input.channelId,
      'system',
      this.renderCardBody(question, options, input.multiselect),
      {
        cardKind: 'question_card',
        questionSnapshot: JSON.stringify(snapshot),
        senderId: 'system:operator',
        senderName: 'Operator',
      },
    );

    this.db
      .insert(operatorUserQuestions)
      .values({
        id,
        turnId: input.turnId,
        channelId: input.channelId,
        question,
        optionsJson: options ? JSON.stringify(options) : null,
        multiselect: input.multiselect ? 1 : 0,
        blocking: input.blocking ? 1 : 0,
        cardMessageId: message.id,
        status: 'pending',
        answerJson: null,
        createdAt: now,
        resolvedAt: null,
        expiresAt,
      })
      .run();

    return {
      id,
      turnId: input.turnId,
      channelId: input.channelId,
      question,
      options,
      multiselect: input.multiselect,
      blocking: input.blocking,
      cardMessageId: message.id,
      status: 'pending',
      answer: null,
      createdAt: now,
      resolvedAt: null,
      expiresAt,
    };
  }

  getById(id: string): OperatorUserQuestion | undefined {
    const row = this.db
      .select()
      .from(operatorUserQuestions)
      .where(eq(operatorUserQuestions.id, id))
      .all()[0];
    return row ? this.rowToQuestion(row) : undefined;
  }

  /**
   * Find the most-recently-created question row for a turn whose status is
   * either `pending` or `answered`. Used by
   * {@link OperatorService.resumeTurn} (M8 D15) to recover the original
   * `ask_user` invocation shape (question text, options, multiselect,
   * blocking) when reconstructing the suspended Anthropic conversation:
   * the row is the source of truth for those fields, which are not
   * otherwise persisted on the turn row.
   *
   * `expired` rows are deliberately excluded — once a question has expired
   * the turn fails via {@link OperatorPhaseMachine.expireQuestion} and
   * `resumeTurn` is never called against it. Returning the latest
   * matching row guards against the future invariant where a turn carries
   * a history of resolved questions (M8 today caps at one pending per
   * turn, but the resume helper should still pick the freshest answered
   * row to bind to the latest pending tool_use_id).
   */
  findPendingOrAnsweredForTurn(turnId: string): OperatorUserQuestion | undefined {
    const row = this.db
      .select()
      .from(operatorUserQuestions)
      .where(
        and(
          eq(operatorUserQuestions.turnId, turnId),
          or(
            eq(operatorUserQuestions.status, 'pending'),
            eq(operatorUserQuestions.status, 'answered'),
          ),
        ),
      )
      .orderBy(desc(operatorUserQuestions.createdAt))
      .limit(1)
      .all()[0];
    return row ? this.rowToQuestion(row) : undefined;
  }

  async answerQuestion(
    id: string,
    answer: string | string[],
    answeredBy: string,
  ): Promise<OperatorUserQuestion> {
    const row = this.db
      .select()
      .from(operatorUserQuestions)
      .where(eq(operatorUserQuestions.id, id))
      .all()[0];
    if (!row) {
      throw new QuestionNotFoundError(id);
    }

    if (row.status === 'expired') {
      throw new QuestionExpiredError(id);
    }
    if (row.status !== 'pending') {
      throw new QuestionAlreadyResolvedError(id, row.status);
    }

    const now = this.clock.now();
    // Lazily mark past-TTL rows expired even if the sweep hasn't run yet —
    // answering a stale pending row would silently violate the TTL guarantee.
    if (row.expiresAt < now) {
      this.db
        .update(operatorUserQuestions)
        .set({ status: 'expired' })
        .where(eq(operatorUserQuestions.id, id))
        .run();
      this.patchCardStatus(row.cardMessageId, {
        id: row.id,
        question: row.question,
        options: row.optionsJson ? JSON.parse(row.optionsJson) : null,
        multiselect: row.multiselect === 1,
        status: 'expired',
      });
      throw new QuestionExpiredError(id);
    }

    const multiselect = row.multiselect === 1;
    const options: string[] | null = row.optionsJson
      ? JSON.parse(row.optionsJson)
      : null;

    if (multiselect) {
      if (!Array.isArray(answer)) {
        throw new Error(
          `question ${id} is multiselect; answer must be an array of strings`,
        );
      }
      for (const a of answer) {
        if (typeof a !== 'string') {
          throw new Error(`every answer value must be a string`);
        }
      }
    } else {
      if (typeof answer !== 'string') {
        throw new Error(`question ${id} is single-select; answer must be a string`);
      }
    }

    if (options !== null) {
      const values = Array.isArray(answer) ? answer : [answer];
      for (const v of values) {
        if (!options.includes(v)) {
          throw new Error(
            `answer value "${v}" is not in option set for question ${id}`,
          );
        }
      }
    }

    this.db
      .update(operatorUserQuestions)
      .set({
        status: 'answered',
        answerJson: JSON.stringify(answer),
        resolvedAt: now,
      })
      .where(eq(operatorUserQuestions.id, id))
      .run();

    this.patchCardStatus(row.cardMessageId, {
      id: row.id,
      question: row.question,
      options,
      multiselect,
      status: 'answered',
      answer,
      answeredBy,
    });

    return {
      id: row.id,
      turnId: row.turnId,
      channelId: row.channelId,
      question: row.question,
      options,
      multiselect,
      blocking: row.blocking === 1,
      cardMessageId: row.cardMessageId,
      status: 'answered',
      answer,
      createdAt: row.createdAt,
      resolvedAt: now,
      expiresAt: row.expiresAt,
    };
  }

  /**
   * Transition all pending rows whose `expiresAt` is in the past to
   * `expired`, patching each card's metadata snapshot. Returns the IDs of
   * rows that were newly expired (rows already in a terminal state are
   * skipped). Intended to be invoked by a periodic sweep.
   */
  expirePending(): string[] {
    const now = this.clock.now();
    const stale = this.db
      .select()
      .from(operatorUserQuestions)
      .where(
        and(
          eq(operatorUserQuestions.status, 'pending'),
          lt(operatorUserQuestions.expiresAt, now),
        ),
      )
      .all();
    const expiredIds: string[] = [];
    for (const row of stale) {
      this.db
        .update(operatorUserQuestions)
        .set({ status: 'expired' })
        .where(eq(operatorUserQuestions.id, row.id))
        .run();
      this.patchCardStatus(row.cardMessageId, {
        id: row.id,
        question: row.question,
        options: row.optionsJson ? JSON.parse(row.optionsJson) : null,
        multiselect: row.multiselect === 1,
        status: 'expired',
      });
      expiredIds.push(row.id);
    }
    return expiredIds;
  }

  private patchCardStatus(
    messageId: string,
    snapshot: Record<string, unknown>,
  ): void {
    this.channelService.updateMessageMetadata(messageId, {
      cardKind: 'question_card',
      questionSnapshot: JSON.stringify(snapshot),
      senderId: 'system:operator',
      senderName: 'Operator',
    });
  }

  /**
   * Plain-text fallback for clients that don't render the `question_card`
   * card. Kept short — the metadata snapshot is the canonical representation.
   */
  private renderCardBody(
    question: string,
    options: string[] | null,
    multiselect: boolean,
  ): string {
    const lines = [`Question: ${question}`];
    if (options && options.length > 0) {
      lines.push(multiselect ? 'Choose one or more:' : 'Choose one:');
      options.forEach((opt, i) => lines.push(`  ${i + 1}. ${opt}`));
    }
    return lines.join('\n');
  }

  private rowToQuestion(
    row: typeof operatorUserQuestions.$inferSelect,
  ): OperatorUserQuestion {
    return {
      id: row.id,
      turnId: row.turnId,
      channelId: row.channelId,
      question: row.question,
      options: row.optionsJson ? JSON.parse(row.optionsJson) : null,
      multiselect: row.multiselect === 1,
      blocking: row.blocking === 1,
      cardMessageId: row.cardMessageId,
      status: row.status,
      answer: row.answerJson ? JSON.parse(row.answerJson) : null,
      createdAt: row.createdAt,
      resolvedAt: row.resolvedAt ?? null,
      expiresAt: row.expiresAt,
    };
  }
}
