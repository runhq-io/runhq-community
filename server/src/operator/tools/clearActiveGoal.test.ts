import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb, closeDb } from '../../db/index.js';
import { chatChannels } from '../../db/schema.js';
import { ActiveGoalService } from '../ActiveGoalService.js';
import { clearActiveGoalTool } from './clearActiveGoal.js';
import type { OperatorServices, OperatorToolContext } from './ToolDefinition.js';

function seedChannel(channelId: string): void {
  getDb()
    .insert(chatChannels)
    .values({
      id: channelId,
      serverId: 'srv_test',
      type: 'chat',
      name: 'clear_active_goal test channel',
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

describe('clear_active_goal tool', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
    seedChannel('ch_a');
  });
  afterEach(() => closeDb());

  it('definition has optional reason and no required keys', () => {
    expect(clearActiveGoalTool.definition.name).toBe('clear_active_goal');
    const schema = clearActiveGoalTool.definition.input_schema;
    expect(schema.required).toBeUndefined();
    expect((schema.properties as any).reason.type).toBe('string');
  });

  it('success: calls service.clear, emits agent:active_goal with goal: null', async () => {
    const svc = new ActiveGoalService(getDb());
    svc.set('ch_a', 'existing goal', { actorKind: 'user', actorId: 'u1' });
    const clearSpy = vi.spyOn(svc, 'clear');
    const emit = vi.fn();
    const services = makeServices({ activeGoals: svc, emit });

    const result = await clearActiveGoalTool.execute({}, makeCtx(), services);

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.result).toEqual({ cleared: true });
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(clearSpy).toHaveBeenCalledWith('ch_a');
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith({ channelId: 'ch_a', goal: null });
    // Durable: row gone
    expect(svc.get('ch_a')).toBeUndefined();
  });

  it('success: reason is accepted but not forwarded to the service (V1 ignores it)', async () => {
    const svc = new ActiveGoalService(getDb());
    svc.set('ch_a', 'g', { actorKind: 'user', actorId: 'u1' });
    const clearSpy = vi.spyOn(svc, 'clear');
    const services = makeServices({ activeGoals: svc, emit: vi.fn() });

    const result = await clearActiveGoalTool.execute(
      { reason: 'completed' },
      makeCtx(),
      services,
    );

    expect(result.ok).toBe(true);
    expect(clearSpy).toHaveBeenCalledWith('ch_a');
    // Confirm only channelId was passed — no reason leaked through.
    expect(clearSpy.mock.calls[0]).toEqual(['ch_a']);
  });

  it('success: idempotent — clearing when no goal exists still returns ok and emits', async () => {
    const svc = new ActiveGoalService(getDb());
    const emit = vi.fn();
    const services = makeServices({ activeGoals: svc, emit });

    const result = await clearActiveGoalTool.execute({}, makeCtx(), services);

    expect(result.ok).toBe(true);
    expect(emit).toHaveBeenCalledWith({ channelId: 'ch_a', goal: null });
    expect(svc.get('ch_a')).toBeUndefined();
  });

  it('validation: reason over 500 chars rejected with invalid_input', async () => {
    const svc = new ActiveGoalService(getDb());
    const clearSpy = vi.spyOn(svc, 'clear');
    const emit = vi.fn();
    const services = makeServices({ activeGoals: svc, emit });

    const result = await clearActiveGoalTool.execute(
      { reason: 'x'.repeat(501) },
      makeCtx(),
      services,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('invalid_input');
    expect(clearSpy).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('validation: non-string reason rejected with invalid_input', async () => {
    const svc = new ActiveGoalService(getDb());
    const clearSpy = vi.spyOn(svc, 'clear');
    const services = makeServices({ activeGoals: svc, emit: vi.fn() });

    const result = await clearActiveGoalTool.execute(
      { reason: 123 as any },
      makeCtx(),
      services,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('invalid_input');
    expect(clearSpy).not.toHaveBeenCalled();
  });

  it('authorization: hasChannelPermission denial surfaces as denial reason', () => {
    const services = makeServices({
      activeGoals: new ActiveGoalService(getDb()),
      permission: () => 'caller lacks interact_agent on channel',
    });
    const denial = clearActiveGoalTool.authorize({}, makeCtx(), services);
    expect(denial).toBe('caller lacks interact_agent on channel');
  });

  it('authorization: permission granted returns null (allowed)', () => {
    const services = makeServices({
      activeGoals: new ActiveGoalService(getDb()),
      permission: () => null,
    });
    const denial = clearActiveGoalTool.authorize({}, makeCtx(), services);
    expect(denial).toBeNull();
  });

  it('returns tool_not_wired when activeGoals service is absent', async () => {
    const services = makeServices({ activeGoals: undefined, emit: vi.fn() });
    const result = await clearActiveGoalTool.execute({}, makeCtx(), services);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('tool_not_wired');
  });
});
