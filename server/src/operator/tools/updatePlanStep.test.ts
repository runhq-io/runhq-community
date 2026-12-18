import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';
import { initDb, getDb, closeDb } from '../../db/index.js';
import {
  chatChannels,
  operatorAgents,
  operatorTurns,
} from '../../db/schema.js';
import { ChannelService } from '../../services/ChannelService.js';
import { OperatorPlanService } from '../OperatorPlanService.js';
import { updatePlanStepTool } from './updatePlanStep.js';
import type {
  OperatorServices,
  OperatorToolContext,
  OperatorTurnAccessor,
} from './ToolDefinition.js';

function seedTurn(channelId: string, turnId: string): void {
  const db = getDb();
  const now = new Date();
  const ts = now.getTime();
  db.insert(chatChannels)
    .values({
      id: channelId,
      serverId: 'srv_test',
      type: 'chat',
      name: 'update_plan_step test channel',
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

function makeLiveTurnAccessor(): OperatorTurnAccessor {
  return {
    get(turnId) {
      const row = getDb()
        .select()
        .from(operatorTurns)
        .where(eq(operatorTurns.id, turnId))
        .all()[0];
      if (!row) return undefined;
      return {
        planId: row.planId ?? null,
        planMessageId: row.planMessageId ?? null,
      };
    },
    update(turnId, patch) {
      const set: Record<string, unknown> = {};
      if (patch.planId !== undefined) set.planId = patch.planId;
      if (patch.planMessageId !== undefined) set.planMessageId = patch.planMessageId;
      if (Object.keys(set).length === 0) return;
      getDb()
        .update(operatorTurns)
        .set(set)
        .where(eq(operatorTurns.id, turnId))
        .run();
    },
  };
}

function makeCtx(overrides: Partial<OperatorToolContext> = {}): OperatorToolContext {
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
  plans?: OperatorPlanService;
  turns?: OperatorTurnAccessor;
  permission?: (callerId: string, channelId: string, perm: string) => string | null;
}): OperatorServices {
  return {
    workflowService: {} as any,
    workflowRunService: {} as any,
    runEventsStore: {} as any,
    channelService: {} as any,
    jobService: {} as any,
    hasChannelPermission: opts.permission ?? (() => null),
    plans: opts.plans,
    turns: opts.turns,
  } as OperatorServices;
}

/**
 * Pins a plan for the given turn and returns the planId + first stepId.
 * Mirrors what `set_plan` would have done earlier in the same turn.
 */
function seedPlan(
  plans: OperatorPlanService,
  turns: OperatorTurnAccessor,
  channelId: string,
  turnId: string,
): { planId: string; stepId: string } {
  const plan = plans.createPlan({
    turnId,
    channelId,
    goal: 'g',
    steps: [{ description: 'a' }, { description: 'b' }],
  });
  turns.update(turnId, { planId: plan.id, planMessageId: plan.messageId });
  return { planId: plan.id, stepId: plan.steps[0].id };
}

describe('update_plan_step tool', () => {
  let plans: OperatorPlanService;
  let turns: OperatorTurnAccessor;

  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
    seedTurn('ch_a', 'ot_x');
    plans = new OperatorPlanService(getDb(), new ChannelService(getDb()));
    turns = makeLiveTurnAccessor();
  });
  afterEach(() => closeDb());

  it('definition exposes planId/stepId/status with the four-status enum', () => {
    expect(updatePlanStepTool.definition.name).toBe('update_plan_step');
    const schema = updatePlanStepTool.definition.input_schema;
    expect(schema.required).toEqual(['planId', 'stepId', 'status']);
    const statusProp = (schema.properties as any).status;
    expect(statusProp.enum).toEqual(['in_progress', 'done', 'skipped', 'failed']);
    // pending is not a valid target — steps start there and never return.
    expect(statusProp.enum).not.toContain('pending');
  });

  it('success: transitions pending → in_progress', async () => {
    const { planId, stepId } = seedPlan(plans, turns, 'ch_a', 'ot_x');
    const services = makeServices({ plans, turns });
    const updateSpy = vi.spyOn(plans, 'updateStep');

    const result = await updatePlanStepTool.execute(
      { planId, stepId, status: 'in_progress' },
      makeCtx(),
      services,
    );

    expect(result.ok).toBe(true);
    expect(updateSpy).toHaveBeenCalledWith(planId, stepId, 'in_progress', undefined);
    expect(plans.getPlan(planId)!.steps[0].status).toBe('in_progress');
  });

  it('success: in_progress → done with evidence persists evidence', async () => {
    const { planId, stepId } = seedPlan(plans, turns, 'ch_a', 'ot_x');
    const services = makeServices({ plans, turns });

    await updatePlanStepTool.execute(
      { planId, stepId, status: 'in_progress' },
      makeCtx(),
      services,
    );
    const result = await updatePlanStepTool.execute(
      { planId, stepId, status: 'done', evidence: 'inspected via graph_inspect' },
      makeCtx(),
      services,
    );

    expect(result.ok).toBe(true);
    const step = plans.getPlan(planId)!.steps[0];
    expect(step.status).toBe('done');
    expect(step.evidence).toBe('inspected via graph_inspect');
  });

  it('rejects with plan_not_in_turn when planId mismatches the turn pinned plan', async () => {
    seedPlan(plans, turns, 'ch_a', 'ot_x');
    const services = makeServices({ plans, turns });
    const updateSpy = vi.spyOn(plans, 'updateStep');

    const result = await updatePlanStepTool.execute(
      { planId: 'pl_someotherturn', stepId: 'st_fake', status: 'in_progress' },
      makeCtx(),
      services,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('plan_not_in_turn');
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('rejects with plan_not_in_turn when turn has no pinned plan yet', async () => {
    // No seedPlan — turn.planId is null.
    const services = makeServices({ plans, turns });
    const result = await updatePlanStepTool.execute(
      { planId: 'pl_anything', stepId: 'st_anything', status: 'in_progress' },
      makeCtx(),
      services,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('plan_not_in_turn');
  });

  it('propagates IllegalStepTransitionError as invalid_input', async () => {
    const { planId, stepId } = seedPlan(plans, turns, 'ch_a', 'ot_x');
    const services = makeServices({ plans, turns });

    // pending → done is illegal; must go via in_progress.
    const result = await updatePlanStepTool.execute(
      { planId, stepId, status: 'done' },
      makeCtx(),
      services,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('invalid_input');
      expect((result.details as { message: string }).message).toMatch(/transition/i);
    }
  });

  it('propagates PlanStepNotFoundError as invalid_input', async () => {
    const { planId } = seedPlan(plans, turns, 'ch_a', 'ot_x');
    const services = makeServices({ plans, turns });

    const result = await updatePlanStepTool.execute(
      { planId, stepId: 'st_unknown', status: 'in_progress' },
      makeCtx(),
      services,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('invalid_input');
      expect((result.details as { message: string }).message).toMatch(/not found/i);
    }
  });

  it('validation: invalid status enum rejected with invalid_input', async () => {
    const { planId, stepId } = seedPlan(plans, turns, 'ch_a', 'ot_x');
    const services = makeServices({ plans, turns });

    const result = await updatePlanStepTool.execute(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { planId, stepId, status: 'pending' as any },
      makeCtx(),
      services,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('invalid_input');
  });

  it('validation: evidence > PLAN_STEP_MAX_DESCRIPTION_LEN rejected', async () => {
    const { planId, stepId } = seedPlan(plans, turns, 'ch_a', 'ot_x');
    const services = makeServices({ plans, turns });

    const result = await updatePlanStepTool.execute(
      { planId, stepId, status: 'in_progress', evidence: 'x'.repeat(501) },
      makeCtx(),
      services,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('invalid_input');
  });

  it('authorization: hasChannelPermission denial surfaces as denial reason', () => {
    const services = makeServices({
      plans,
      turns,
      permission: () => 'caller lacks interact_agent on channel',
    });
    const denial = updatePlanStepTool.authorize(
      { planId: 'pl_x', stepId: 'st_x', status: 'in_progress' },
      makeCtx(),
      services,
    );
    expect(denial).toBe('caller lacks interact_agent on channel');
  });

  it('authorization: permission granted returns null (allowed)', () => {
    const services = makeServices({ plans, turns, permission: () => null });
    const denial = updatePlanStepTool.authorize(
      { planId: 'pl_x', stepId: 'st_x', status: 'in_progress' },
      makeCtx(),
      services,
    );
    expect(denial).toBeNull();
  });

  it('returns tool_not_wired when plans service is absent', async () => {
    const services = makeServices({ plans: undefined, turns });
    const result = await updatePlanStepTool.execute(
      { planId: 'pl_x', stepId: 'st_x', status: 'in_progress' },
      makeCtx(),
      services,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('tool_not_wired');
  });

  it('returns tool_not_wired when turns accessor is absent', async () => {
    const services = makeServices({ plans, turns: undefined });
    const result = await updatePlanStepTool.execute(
      { planId: 'pl_x', stepId: 'st_x', status: 'in_progress' },
      makeCtx(),
      services,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('tool_not_wired');
  });
});
