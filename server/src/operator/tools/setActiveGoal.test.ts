import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb, closeDb } from '../../db/index.js';
import { chatChannels } from '../../db/schema.js';
import { ActiveGoalService, ACTIVE_GOAL_MAX_LEN } from '../ActiveGoalService.js';
import { setActiveGoalTool } from './setActiveGoal.js';
import type { OperatorServices, OperatorToolContext } from './ToolDefinition.js';

function seedChannel(channelId: string): void {
  getDb()
    .insert(chatChannels)
    .values({
      id: channelId,
      serverId: 'srv_test',
      type: 'chat',
      name: 'set_active_goal test channel',
      createdAt: new Date(),
    })
    .run();
}

function makeCtx(overrides: Partial<OperatorToolContext> = {}): OperatorToolContext {
  return {
    channelId: 'ch_a',
    workflowId: 'wf_a',
    turnId: 'ot_a',
    callerId: 'op_caller',
    operatorId: 'op_caller',
    ...overrides,
  };
}

function makeServices(opts: {
  activeGoals?: ActiveGoalService;
  emit?: ReturnType<typeof vi.fn>;
  permission?: (callerId: string, channelId: string, perm: string) => string | null;
}): OperatorServices {
  return {
    workflowService: {} as any,
    workflowRunService: {} as any,
    runEventsStore: {} as any,
    channelService: {} as any,
    jobService: {} as any,
    hasChannelPermission: opts.permission ?? (() => null),
    activeGoals: opts.activeGoals,
    emitActiveGoalChanged: opts.emit,
  } as OperatorServices;
}

describe('set_active_goal tool', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
    seedChannel('ch_a');
  });
  afterEach(() => closeDb());

  it('definition exposes required goal schema with length cap', () => {
    expect(setActiveGoalTool.definition.name).toBe('set_active_goal');
    const schema = setActiveGoalTool.definition.input_schema;
    expect(schema.required).toEqual(['goal']);
    const goalProp = (schema.properties as any).goal;
    expect(goalProp.minLength).toBe(1);
    expect(goalProp.maxLength).toBe(ACTIVE_GOAL_MAX_LEN);
  });

  it('success: writes goal, returns goalId, emits agent:active_goal', async () => {
    const svc = new ActiveGoalService(getDb());
    const setSpy = vi.spyOn(svc, 'set');
    const emit = vi.fn();
    const services = makeServices({ activeGoals: svc, emit });
    const ctx = makeCtx({ operatorId: 'op_42' });

    const result = await setActiveGoalTool.execute(
      { goal: 'wire chat to operator' },
      ctx,
      services,
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect((result.result as any).goalId).toMatch(/^/);
      expect(typeof (result.result as any).goalId).toBe('string');
    }
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(setSpy).toHaveBeenCalledWith('ch_a', 'wire chat to operator', {
      actorKind: 'operator',
      actorId: 'op_42',
    });
    expect(emit).toHaveBeenCalledTimes(1);
    const emitArg = emit.mock.calls[0][0];
    expect(emitArg.channelId).toBe('ch_a');
    expect(emitArg.goal).not.toBeNull();
    expect(emitArg.goal!.goal).toBe('wire chat to operator');
    expect(emitArg.goal!.setByActorKind).toBe('operator');
    expect(emitArg.goal!.setByActorId).toBe('op_42');

    // Durable: row persisted via service
    expect(svc.get('ch_a')!.goal).toBe('wire chat to operator');
  });

  it('validation: empty goal rejected with invalid_input (no service call, no emit)', async () => {
    const svc = new ActiveGoalService(getDb());
    const setSpy = vi.spyOn(svc, 'set');
    const emit = vi.fn();
    const services = makeServices({ activeGoals: svc, emit });

    const result = await setActiveGoalTool.execute({ goal: '' }, makeCtx(), services);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('invalid_input');
    expect(setSpy).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('validation: whitespace-only goal rejected with invalid_input', async () => {
    const svc = new ActiveGoalService(getDb());
    const setSpy = vi.spyOn(svc, 'set');
    const services = makeServices({ activeGoals: svc, emit: vi.fn() });

    const result = await setActiveGoalTool.execute({ goal: '   \t  ' }, makeCtx(), services);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('invalid_input');
    expect(setSpy).not.toHaveBeenCalled();
  });

  it('validation: goal over ACTIVE_GOAL_MAX_LEN rejected with invalid_input', async () => {
    const svc = new ActiveGoalService(getDb());
    const setSpy = vi.spyOn(svc, 'set');
    const services = makeServices({ activeGoals: svc, emit: vi.fn() });

    const result = await setActiveGoalTool.execute(
      { goal: 'x'.repeat(ACTIVE_GOAL_MAX_LEN + 1) },
      makeCtx(),
      services,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('invalid_input');
    expect(setSpy).not.toHaveBeenCalled();
  });

  it('authorization: hasChannelPermission denial surfaces as denial reason', () => {
    const services = makeServices({
      activeGoals: new ActiveGoalService(getDb()),
      permission: () => 'caller lacks interact_agent on channel',
    });
    const denial = setActiveGoalTool.authorize({ goal: 'g' }, makeCtx(), services);
    expect(denial).toBe('caller lacks interact_agent on channel');
  });

  it('authorization: permission granted returns null (allowed)', () => {
    const services = makeServices({
      activeGoals: new ActiveGoalService(getDb()),
      permission: () => null,
    });
    const denial = setActiveGoalTool.authorize({ goal: 'g' }, makeCtx(), services);
    expect(denial).toBeNull();
  });

  it('returns tool_not_wired when activeGoals service is absent', async () => {
    const services = makeServices({ activeGoals: undefined, emit: vi.fn() });
    const result = await setActiveGoalTool.execute(
      { goal: 'g' },
      makeCtx(),
      services,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('tool_not_wired');
  });

  it('returns tool_not_wired when operatorId missing on context', async () => {
    const services = makeServices({
      activeGoals: new ActiveGoalService(getDb()),
      emit: vi.fn(),
    });
    const ctx = makeCtx({ operatorId: undefined });
    const result = await setActiveGoalTool.execute({ goal: 'g' }, ctx, services);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('tool_not_wired');
  });
});
