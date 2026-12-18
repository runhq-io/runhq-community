import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';
import { initDb, getDb, closeDb } from '../db/index.js';
import {
  chatChannels,
  operatorAgents,
  operatorTurns,
  operatorUserQuestions,
} from '../db/schema.js';
import { ChannelService } from '../services/ChannelService.js';
import { runApprovalSweep, runQuestionSweep } from './approvalSweep.js';
import { OperatorApprovalService } from './approvalService.js';
import { OperatorQuestionService } from './OperatorQuestionService.js';
import { OperatorPhaseMachine } from './OperatorPhaseMachine.js';
import { OperatorService } from './OperatorService.js';
import { OperatorAgentService } from './OperatorAgentService.js';
import { OperatorToolRegistry } from './OperatorToolRegistry.js';

describe('runApprovalSweep', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });
  afterEach(() => {
    closeDb();
  });

  it('expires past-TTL pending approvals and reports count', () => {
    const svc = new OperatorApprovalService(getDb(), { now: () => 1_000 });
    svc.request({
      turnId: 't',
      channelId: 'c',
      workflowId: 'w',
      baseVersion: 1,
      patch: { baseVersion: 1, ops: [] },
      diffSummary: '',
      cardMessageId: 'm',
    });
    const expired = runApprovalSweep({
      approvalService: svc,
      now: 1_000 + 25 * 60 * 60 * 1000,
    });
    expect(expired).toBe(1);
  });
});

// ===========================================================================
// M8 D15: question expiry sweep
// ===========================================================================

/**
 * Seed a minimal channel + operator_agents + operator_turns triple sufficient
 * to satisfy the FKs on `operator_user_questions.turn_id` and the phase
 * machine's row lookups. The turn is parked in `awaiting_user` to mirror
 * the production shape produced by the `ask_user` tool path.
 */
function seedSuspendedTurn(
  channelId: string,
  turnId: string,
  startedAt: number,
): void {
  const db = getDb();
  const now = new Date(startedAt);
  db.insert(chatChannels)
    .values({
      id: channelId,
      serverId: 'srv_test',
      type: 'chat',
      name: 'QuestionSweep Test Channel',
      createdAt: now,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any)
    .run();
  const operatorId = ids.operatorAgent();
  db.insert(operatorAgents)
    .values({
      id: operatorId,
      channelId,
      workflowId: ids.workflow(),
      model: 'm',
      thinkingBudget: 4096,
      createdAt: startedAt,
      updatedAt: startedAt,
    })
    .run();
  db.insert(operatorTurns)
    .values({
      id: turnId,
      operatorId,
      channelId,
      userMessageId: ids.msg(),
      phase: 'awaiting_user',
      status: 'running',
      startedAt,
      pendingToolUseId: 'tu_seed',
    })
    .run();
}

/**
 * Construct a real OperatorService with the minimum set of dependencies
 * required to exercise `failTurnFromQuestionExpiry`. Tool registry,
 * context builder, anthropic client and workflow lookups are stubbed
 * (`{} as never`) — the expiry path never touches them. We DO wire a
 * real {@link OperatorPhaseMachine}, {@link OperatorQuestionService} and
 * {@link ChannelService} because those are on the actual code path under
 * test.
 *
 * The injected clock is critical: the question service uses it to compute
 * `expiresAt` AND `expirePending()` reads it as "now" — the test seeds
 * questions at hand-picked timestamps to drive past/future TTLs
 * deterministically.
 */
function makeFixture(now: number) {
  const db = getDb();
  const channelService = new ChannelService(db);
  const phaseMachine = new OperatorPhaseMachine({
    db,
    channelService,
    clock: () => now,
  });
  const questionService = new OperatorQuestionService(db, channelService, {
    now: () => now,
  });
  const operatorService = new OperatorService({
    db,
    operatorAgents: new OperatorAgentService({ db, ids }),
    phaseMachine,
    contextBuilder: {} as never,
    toolRegistry: new OperatorToolRegistry({} as never),
    channelService,
    channelPermission: () => null,
    workflowService: {} as never,
    anthropic: {} as never,
    questionService,
    clock: () => now,
  });
  return { db, channelService, phaseMachine, questionService, operatorService };
}

describe('runQuestionSweep', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });
  afterEach(() => {
    closeDb();
  });

  it('expires a past-TTL pending question and fails the owning turn', async () => {
    const startedAt = 1_700_000_000_000;
    seedSuspendedTurn('ch_q1', 'ot_q1', startedAt);
    // Seed a question row that has already lapsed: createdAt before "now",
    // expiresAt one ms before "now". Inserting raw bypasses the service's
    // future-only TTL so we can drive the sweep deterministically.
    const sweepNow = startedAt + 25 * 60 * 60 * 1000;
    const fixture = makeFixture(sweepNow);
    fixture.db
      .insert(operatorUserQuestions)
      .values({
        id: 'qu_stale_1',
        turnId: 'ot_q1',
        channelId: 'ch_q1',
        question: 'which?',
        optionsJson: null,
        multiselect: 0,
        blocking: 1,
        cardMessageId: fixture.channelService.addConversationMessage(
          'ch_q1',
          'system',
          'card',
          { cardKind: 'question_card' },
        ).id,
        status: 'pending',
        answerJson: null,
        createdAt: startedAt,
        resolvedAt: null,
        expiresAt: sweepNow - 1,
      })
      .run();

    const result = await runQuestionSweep({
      questionService: fixture.questionService,
      operatorService: fixture.operatorService,
    });

    expect(result.expiredQuestionIds).toEqual(['qu_stale_1']);
    expect(result.failedTurnIds).toEqual(['ot_q1']);

    const qRow = fixture.db
      .select()
      .from(operatorUserQuestions)
      .where(eq(operatorUserQuestions.id, 'qu_stale_1'))
      .all()[0];
    expect(qRow.status).toBe('expired');

    const tRow = fixture.db
      .select()
      .from(operatorTurns)
      .where(eq(operatorTurns.id, 'ot_q1'))
      .all()[0];
    expect(tRow.phase).toBe('failed');
    expect(tRow.status).toBe('failed');
    expect(tRow.error).toBe('question_expired');
    expect(tRow.pendingToolUseId).toBeNull();
    expect(tRow.endedAt).toBe(sweepNow);
  });

  it('leaves a fresh pending question untouched', async () => {
    const startedAt = 1_700_000_000_000;
    seedSuspendedTurn('ch_q2', 'ot_q2', startedAt);
    const sweepNow = startedAt + 60 * 1000; // 1 minute later
    const fixture = makeFixture(sweepNow);
    fixture.db
      .insert(operatorUserQuestions)
      .values({
        id: 'qu_fresh_1',
        turnId: 'ot_q2',
        channelId: 'ch_q2',
        question: 'which?',
        optionsJson: null,
        multiselect: 0,
        blocking: 1,
        cardMessageId: fixture.channelService.addConversationMessage(
          'ch_q2',
          'system',
          'card',
          { cardKind: 'question_card' },
        ).id,
        status: 'pending',
        answerJson: null,
        createdAt: startedAt,
        resolvedAt: null,
        expiresAt: sweepNow + 60 * 60 * 1000, // 1h in the future
      })
      .run();

    const result = await runQuestionSweep({
      questionService: fixture.questionService,
      operatorService: fixture.operatorService,
    });

    expect(result.expiredQuestionIds).toEqual([]);
    expect(result.failedTurnIds).toEqual([]);

    const qRow = fixture.db
      .select()
      .from(operatorUserQuestions)
      .where(eq(operatorUserQuestions.id, 'qu_fresh_1'))
      .all()[0];
    expect(qRow.status).toBe('pending');

    const tRow = fixture.db
      .select()
      .from(operatorTurns)
      .where(eq(operatorTurns.id, 'ot_q2'))
      .all()[0];
    expect(tRow.phase).toBe('awaiting_user');
    expect(tRow.status).toBe('running');
    expect(tRow.error).toBeNull();
  });

  it('does not re-process an already-answered question past its TTL', async () => {
    const startedAt = 1_700_000_000_000;
    seedSuspendedTurn('ch_q3', 'ot_q3', startedAt);
    const sweepNow = startedAt + 25 * 60 * 60 * 1000;
    const fixture = makeFixture(sweepNow);
    // Question is already `answered`; the sweep must skip it even though
    // its `expiresAt` has lapsed. This guards against a regression where
    // expirePending's WHERE clause forgets to filter on `status='pending'`.
    fixture.db
      .insert(operatorUserQuestions)
      .values({
        id: 'qu_answered_1',
        turnId: 'ot_q3',
        channelId: 'ch_q3',
        question: 'which?',
        optionsJson: null,
        multiselect: 0,
        blocking: 1,
        cardMessageId: fixture.channelService.addConversationMessage(
          'ch_q3',
          'system',
          'card',
          { cardKind: 'question_card' },
        ).id,
        status: 'answered',
        answerJson: JSON.stringify('y'),
        createdAt: startedAt,
        resolvedAt: startedAt + 1_000,
        expiresAt: sweepNow - 1,
      })
      .run();

    const result = await runQuestionSweep({
      questionService: fixture.questionService,
      operatorService: fixture.operatorService,
    });

    expect(result.expiredQuestionIds).toEqual([]);
    expect(result.failedTurnIds).toEqual([]);

    const qRow = fixture.db
      .select()
      .from(operatorUserQuestions)
      .where(eq(operatorUserQuestions.id, 'qu_answered_1'))
      .all()[0];
    expect(qRow.status).toBe('answered');
  });
});
