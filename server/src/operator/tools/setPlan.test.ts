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
import {
  OperatorPlanService,
  PLAN_MAX_STEPS,
} from '../OperatorPlanService.js';
import { setPlanTool } from './setPlan.js';
import type {
  OperatorServices,
  OperatorToolContext,
  OperatorTurnAccessor,
} from './ToolDefinition.js';

/**
 * Seed the FK chain required by `operator_plans.turn_id`:
 *   chat_channels ← operator_agents ← operator_turns
 * Mirrors the OperatorPlanService.test.ts seeding so we exercise the same
 * path the service-level tests proved out in Task 6.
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
      name: 'set_plan test channel',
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

/**
 * Live `OperatorTurnAccessor` over the in-memory DB. We use a real impl
 * (rather than a vi.fn shim) because `set_plan` issues `get` → `update` →
 * subsequent calls re-`get`; spying on a fake would risk drifting out of sync
 * with the durable row, which is exactly the scenario the duplicate-set test
 * needs to exercise.
 */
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

describe('set_plan tool', () => {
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

  it('definition exposes goal + steps schema with required caps', () => {
    expect(setPlanTool.definition.name).toBe('set_plan');
    const schema = setPlanTool.definition.input_schema;
    expect(schema.required).toEqual(['goal', 'steps']);
    const goalProp = (schema.properties as any).goal;
    expect(goalProp.type).toBe('string');
    expect(goalProp.minLength).toBe(1);
    const stepsProp = (schema.properties as any).steps;
    expect(stepsProp.type).toBe('array');
    expect(stepsProp.minItems).toBe(1);
    expect(stepsProp.maxItems).toBe(PLAN_MAX_STEPS);
    expect(stepsProp.items.required).toEqual(['description']);
  });

  it('success: creates plan, updates turn row, returns { planId, stepIds }', async () => {
    const createSpy = vi.spyOn(plans, 'createPlan');
    const services = makeServices({ plans, turns });

    const result = await setPlanTool.execute(
      {
        goal: 'wire chat to operator',
        steps: [{ description: 'inspect graph' }, { description: 'propose patch' }],
      },
      makeCtx(),
      services,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const out = result.result as { planId: string; stepIds: string[] };
    expect(out.planId).toMatch(/^pl_/);
    expect(out.stepIds).toHaveLength(2);
    expect(out.stepIds[0]).toMatch(/^st_/);

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledWith({
      turnId: 'ot_x',
      channelId: 'ch_a',
      goal: 'wire chat to operator',
      steps: [{ description: 'inspect graph' }, { description: 'propose patch' }],
    });

    // Turn row persists planId + planMessageId.
    const row = getDb()
      .select()
      .from(operatorTurns)
      .where(eq(operatorTurns.id, 'ot_x'))
      .all()[0];
    expect(row.planId).toBe(out.planId);
    expect(row.planMessageId).toBeTruthy();
  });

  it('rejects duplicate set_plan in same turn with plan_already_set', async () => {
    const services = makeServices({ plans, turns });
    const ctx = makeCtx();

    const first = await setPlanTool.execute(
      { goal: 'g', steps: [{ description: 'a' }] },
      ctx,
      services,
    );
    expect(first.ok).toBe(true);

    const createSpy = vi.spyOn(plans, 'createPlan');
    const second = await setPlanTool.execute(
      { goal: 'g2', steps: [{ description: 'b' }] },
      ctx,
      services,
    );
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error).toBe('plan_already_set');
    // No second plan was created.
    expect(createSpy).not.toHaveBeenCalled();
  });

  it('validation: zero steps rejected with invalid_input', async () => {
    const createSpy = vi.spyOn(plans, 'createPlan');
    const services = makeServices({ plans, turns });

    const result = await setPlanTool.execute(
      { goal: 'g', steps: [] },
      makeCtx(),
      services,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('invalid_input');
    expect(createSpy).not.toHaveBeenCalled();
  });

  it('validation: > PLAN_MAX_STEPS rejected with invalid_input', async () => {
    const createSpy = vi.spyOn(plans, 'createPlan');
    const services = makeServices({ plans, turns });

    const steps = Array.from({ length: PLAN_MAX_STEPS + 1 }, (_, i) => ({
      description: `step ${i}`,
    }));
    const result = await setPlanTool.execute(
      { goal: 'g', steps },
      makeCtx(),
      services,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('invalid_input');
    expect(createSpy).not.toHaveBeenCalled();
  });

  it('validation: empty goal rejected with invalid_input', async () => {
    const services = makeServices({ plans, turns });
    const result = await setPlanTool.execute(
      { goal: '   ', steps: [{ description: 'a' }] },
      makeCtx(),
      services,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('invalid_input');
  });

  it('validation: empty step description rejected with invalid_input', async () => {
    const services = makeServices({ plans, turns });
    const result = await setPlanTool.execute(
      { goal: 'g', steps: [{ description: '   ' }] },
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
    const denial = setPlanTool.authorize(
      { goal: 'g', steps: [{ description: 'a' }] },
      makeCtx(),
      services,
    );
    expect(denial).toBe('caller lacks interact_agent on channel');
  });

  it('authorization: permission granted returns null (allowed)', () => {
    const services = makeServices({ plans, turns, permission: () => null });
    const denial = setPlanTool.authorize(
      { goal: 'g', steps: [{ description: 'a' }] },
      makeCtx(),
      services,
    );
    expect(denial).toBeNull();
  });

  it('returns tool_not_wired when plans service is absent', async () => {
    const services = makeServices({ plans: undefined, turns });
    const result = await setPlanTool.execute(
      { goal: 'g', steps: [{ description: 'a' }] },
      makeCtx(),
      services,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('tool_not_wired');
  });

  it('returns tool_not_wired when turns accessor is absent', async () => {
    const services = makeServices({ plans, turns: undefined });
    const result = await setPlanTool.execute(
      { goal: 'g', steps: [{ description: 'a' }] },
      makeCtx(),
      services,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('tool_not_wired');
  });

  it('returns tool_not_wired when turn row no longer exists', async () => {
    const services = makeServices({ plans, turns });
    const result = await setPlanTool.execute(
      { goal: 'g', steps: [{ description: 'a' }] },
      makeCtx({ turnId: 'ot_missing' }),
      services,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('tool_not_wired');
  });
});
