import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';
import { initDb, getDb, closeDb } from '../../db/index.js';
import {
  chatChannels,
  operatorAgents,
  operatorTurns,
  operatorUserQuestions,
} from '../../db/schema.js';
import { ChannelService } from '../../services/ChannelService.js';
import {
  OperatorQuestionService,
  QUESTION_MAX_LEN,
  QUESTION_MAX_OPTIONS,
} from '../OperatorQuestionService.js';
import { askUserTool } from './askUser.js';
import type {
  OperatorServices,
  OperatorToolContext,
} from './ToolDefinition.js';

/**
 * Seed the FK chain required by `operator_user_questions.turn_id`:
 *   chat_channels ← operator_agents ← operator_turns
 * Mirrors the seeding in `OperatorQuestionService.test.ts` and
 * `setPlan.test.ts`, so the tool test exercises the same surface the service
 * tests already proved out in Task 10.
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
      name: 'ask_user test channel',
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

function makeCtx(
  overrides: Partial<OperatorToolContext> = {},
): OperatorToolContext {
  return {
    channelId: 'ch_a',
    workflowId: 'wf_a',
    turnId: 'ot_x',
    callerId: 'op_caller',
    operatorId: 'op_caller',
    ...overrides,
  };
}

function makeServices(opts: {
  questions?: OperatorQuestionService;
  permission?: (
    callerId: string,
    channelId: string,
    perm: string,
  ) => string | null;
}): OperatorServices {
  return {
    workflowService: {} as any,
    workflowRunService: {} as any,
    runEventsStore: {} as any,
    channelService: {} as any,
    jobService: {} as any,
    hasChannelPermission: opts.permission ?? (() => null),
    questions: opts.questions,
  } as OperatorServices;
}

describe('ask_user tool', () => {
  let questions: OperatorQuestionService;

  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
    seedTurn('ch_a', 'ot_x');
    questions = new OperatorQuestionService(getDb(), new ChannelService(getDb()));
  });
  afterEach(() => closeDb());

  it('definition exposes question + options schema with required caps', () => {
    expect(askUserTool.definition.name).toBe('ask_user');
    const schema = askUserTool.definition.input_schema;
    expect(schema.required).toEqual(['question']);
    const qProp = (schema.properties as any).question;
    expect(qProp.type).toBe('string');
    expect(qProp.minLength).toBe(1);
    expect(qProp.maxLength).toBe(QUESTION_MAX_LEN);
    const optsProp = (schema.properties as any).options;
    expect(optsProp.type).toBe('array');
    expect(optsProp.maxItems).toBe(QUESTION_MAX_OPTIONS);
    expect((schema.properties as any).multiselect.type).toBe('boolean');
    expect((schema.properties as any).blocking.type).toBe('boolean');
  });

  it('success: creates question via service and returns awaiting_user sentinel', async () => {
    const createSpy = vi.spyOn(questions, 'createQuestion');
    const services = makeServices({ questions });

    const result = await askUserTool.execute(
      {
        question: 'Which channel should I post to?',
        options: ['#general', '#alerts'],
        multiselect: false,
      },
      makeCtx(),
      services,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const out = result.result as { status: string; questionId: string };
    expect(out.status).toBe('awaiting_user');
    expect(out.questionId).toMatch(/^qu_/);

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledWith({
      turnId: 'ot_x',
      channelId: 'ch_a',
      question: 'Which channel should I post to?',
      options: ['#general', '#alerts'],
      multiselect: false,
      blocking: true, // default
    });

    // The row exists in pending state with the expected payload.
    const row = getDb()
      .select()
      .from(operatorUserQuestions)
      .where(eq(operatorUserQuestions.id, out.questionId))
      .all()[0];
    expect(row).toBeDefined();
    expect(row.status).toBe('pending');
    expect(row.turnId).toBe('ot_x');
    expect(row.channelId).toBe('ch_a');
    expect(JSON.parse(row.optionsJson!)).toEqual(['#general', '#alerts']);
    expect(row.blocking).toBe(1);
    expect(row.multiselect).toBe(0);
  });

  it('success: defaults multiselect=false and blocking=true when omitted', async () => {
    const createSpy = vi.spyOn(questions, 'createQuestion');
    const services = makeServices({ questions });

    const result = await askUserTool.execute(
      { question: 'free-text prompt' },
      makeCtx(),
      services,
    );

    expect(result.ok).toBe(true);
    expect(createSpy).toHaveBeenCalledWith({
      turnId: 'ot_x',
      channelId: 'ch_a',
      question: 'free-text prompt',
      options: undefined,
      multiselect: false,
      blocking: true,
    });
  });

  it('rejects a second ask_user in the same turn with question_already_pending', async () => {
    const services = makeServices({ questions });
    const ctx = makeCtx();

    const first = await askUserTool.execute(
      { question: 'first?' },
      ctx,
      services,
    );
    expect(first.ok).toBe(true);

    const createSpy = vi.spyOn(questions, 'createQuestion');
    const second = await askUserTool.execute(
      { question: 'second?' },
      ctx,
      services,
    );
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error).toBe('question_already_pending');
      expect((second.details as { message: string }).message).toMatch(
        /already pending for turn ot_x/,
      );
    }
    // Service was called once and threw — no second row was committed.
    expect(createSpy).toHaveBeenCalledTimes(1);
    const rows = getDb()
      .select()
      .from(operatorUserQuestions)
      .where(eq(operatorUserQuestions.turnId, 'ot_x'))
      .all();
    expect(rows).toHaveLength(1);
  });

  it('validation: empty (whitespace-only) question rejected with invalid_input', async () => {
    const services = makeServices({ questions });
    const result = await askUserTool.execute(
      { question: '   ' },
      makeCtx(),
      services,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('invalid_input');
  });

  it('validation: missing question rejected with invalid_input', async () => {
    const services = makeServices({ questions });
    const result = await askUserTool.execute(
      // Intentional: model omits required field; tool boundary must reject.
      {} as never,
      makeCtx(),
      services,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('invalid_input');
  });

  it('validation: question over QUESTION_MAX_LEN rejected with invalid_input', async () => {
    const services = makeServices({ questions });
    const result = await askUserTool.execute(
      { question: 'a'.repeat(QUESTION_MAX_LEN + 1) },
      makeCtx(),
      services,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('invalid_input');
  });

  it('validation: > QUESTION_MAX_OPTIONS options rejected with invalid_input', async () => {
    const services = makeServices({ questions });
    const options = Array.from(
      { length: QUESTION_MAX_OPTIONS + 1 },
      (_, i) => `opt-${i}`,
    );
    const result = await askUserTool.execute(
      { question: 'pick one', options },
      makeCtx(),
      services,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('invalid_input');
  });

  it('validation: empty option string rejected with invalid_input', async () => {
    const services = makeServices({ questions });
    const result = await askUserTool.execute(
      { question: 'pick', options: ['ok', '   '] },
      makeCtx(),
      services,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('invalid_input');
  });

  it('validation: unknown field rejected (strict schema)', async () => {
    const services = makeServices({ questions });
    const result = await askUserTool.execute(
      // Unknown keys must be rejected by the strict schema so the model
      // can't smuggle in undocumented fields and have them silently dropped.
      { question: 'q', bogus: true } as never,
      makeCtx(),
      services,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('invalid_input');
  });

  it('authorization: hasChannelPermission denial surfaces as denial reason', () => {
    const services = makeServices({
      questions,
      permission: () => 'caller lacks interact_agent on channel',
    });
    const denial = askUserTool.authorize(
      { question: 'q' },
      makeCtx(),
      services,
    );
    expect(denial).toBe('caller lacks interact_agent on channel');
  });

  it('authorization: permission granted returns null (allowed)', () => {
    const services = makeServices({ questions, permission: () => null });
    const denial = askUserTool.authorize(
      { question: 'q' },
      makeCtx(),
      services,
    );
    expect(denial).toBeNull();
  });

  it('returns tool_not_wired when questions service is absent', async () => {
    const services = makeServices({ questions: undefined });
    const result = await askUserTool.execute(
      { question: 'q' },
      makeCtx(),
      services,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('tool_not_wired');
  });
});
