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
import { OperatorQuestionService } from './OperatorQuestionService.js';

/**
 * Seed chat_channels + operator_agents + operator_turns rows required by the
 * FK on operator_user_questions.turn_id and the channel message posting.
 * Mirrors the seeding pattern in `OperatorPlanService.test.ts`.
 */
function seedTurn(channelId: string, turnId: string): void {
  const db = getDb();
  const now = new Date();
  const ts = now.getTime();
  db.insert(chatChannels)
    .values({
      id: channelId,
      serverId: 'srv_test',
      type: 'chat',
      name: 'OperatorQuestion Test Channel',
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
      createdAt: ts,
      updatedAt: ts,
    })
    .run();
  db.insert(operatorTurns)
    .values({
      id: turnId,
      operatorId,
      channelId,
      userMessageId: ids.msg(),
      phase: 'understand',
      status: 'running',
      startedAt: ts,
    })
    .run();
}

describe('OperatorQuestionService', () => {
  let svc: OperatorQuestionService;
  let channelService: ChannelService;
  let db: ReturnType<typeof getDb>;

  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
    db = getDb();
    seedTurn('ch_a', 'ot_x');
    channelService = new ChannelService(db);
    svc = new OperatorQuestionService(db, channelService);
  });

  afterEach(() => closeDb());

  it('createQuestion inserts row + posts QuestionCard', async () => {
    const q = await svc.createQuestion({
      turnId: 'ot_x',
      channelId: 'ch_a',
      question: 'which?',
      options: ['#a', '#b'],
      multiselect: false,
      blocking: true,
    });
    expect(q.id).toMatch(/^qu_/);
    expect(q.status).toBe('pending');
    expect(new Date(q.expiresAt).getTime()).toBeGreaterThan(Date.now());
    const msgs = channelService.getConversationMessages('ch_a');
    const card = msgs.find((m) => m.id === q.cardMessageId);
    expect(card).toBeDefined();
    expect(card!.metadata?.cardKind).toBe('question_card');
    const snap = JSON.parse(card!.metadata!.questionSnapshot as string);
    expect(snap.id).toBe(q.id);
    expect(snap.question).toBe('which?');
    expect(snap.options).toEqual(['#a', '#b']);
    expect(snap.multiselect).toBe(false);
    expect(snap.status).toBe('pending');
  });

  it('rejects a second pending question for same turn', async () => {
    await svc.createQuestion({
      turnId: 'ot_x',
      channelId: 'ch_a',
      question: 'a',
      multiselect: false,
      blocking: true,
    });
    await expect(
      svc.createQuestion({
        turnId: 'ot_x',
        channelId: 'ch_a',
        question: 'b',
        multiselect: false,
        blocking: true,
      }),
    ).rejects.toThrow(/already pending/i);
  });

  it('answerQuestion validates option membership', async () => {
    const q = await svc.createQuestion({
      turnId: 'ot_x',
      channelId: 'ch_a',
      question: 'q',
      options: ['a', 'b'],
      multiselect: false,
      blocking: true,
    });
    await expect(svc.answerQuestion(q.id, 'c', 'usr_1')).rejects.toThrow(/option/i);
    const answered = await svc.answerQuestion(q.id, 'a', 'usr_1');
    expect(answered.status).toBe('answered');
  });

  it('answerQuestion validates multiselect array', async () => {
    const q = await svc.createQuestion({
      turnId: 'ot_x',
      channelId: 'ch_a',
      question: 'q',
      options: ['a', 'b', 'c'],
      multiselect: true,
      blocking: true,
    });
    const answered = await svc.answerQuestion(q.id, ['a', 'c'], 'usr_1');
    expect(answered.answer).toEqual(['a', 'c']);
    await expect(svc.answerQuestion(q.id, ['a'], 'usr_1')).rejects.toThrow(/already resolved/i);
  });

  it('expirePending marks past-TTL pending rows expired and edits the card', async () => {
    const q = await svc.createQuestion({
      turnId: 'ot_x',
      channelId: 'ch_a',
      question: 'q',
      multiselect: false,
      blocking: true,
    });
    db.update(operatorUserQuestions)
      .set({ expiresAt: Date.now() - 1 })
      .where(eq(operatorUserQuestions.id, q.id))
      .run();
    expect(svc.expirePending()).toContain(q.id);
    expect(svc.getById(q.id)!.status).toBe('expired');
    const card = channelService
      .getConversationMessages('ch_a')
      .find((m) => m.id === q.cardMessageId)!;
    const snap = JSON.parse(card.metadata!.questionSnapshot as string);
    expect(snap.status).toBe('expired');
  });

  it('answer on expired throws', async () => {
    const q = await svc.createQuestion({
      turnId: 'ot_x',
      channelId: 'ch_a',
      question: 'q',
      multiselect: false,
      blocking: true,
    });
    db.update(operatorUserQuestions)
      .set({ status: 'expired' })
      .where(eq(operatorUserQuestions.id, q.id))
      .run();
    await expect(svc.answerQuestion(q.id, 'x', 'usr_1')).rejects.toThrow(/expired/i);
  });
});
