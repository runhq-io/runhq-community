import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ids } from '@runhq/server-shared';
import { initDb, getDb, closeDb } from '../db/index.js';
import { chatChannels, operatorAgents, operatorTurns } from '../db/schema.js';
import { ChannelService } from '../services/ChannelService.js';
import {
  OperatorPlanService,
  PLAN_MAX_STEPS,
  PLAN_STEP_MAX_DESCRIPTION_LEN,
} from './OperatorPlanService.js';

/**
 * Seed the chat_channels + operator_agents + operator_turns rows required by
 * the FKs on operator_plans (turn_id) and the channelId chat message posting.
 * Mirrors the seeding pattern in `OperatorPhaseMachine.test.ts`.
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
      name: 'OperatorPlan Test Channel',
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

describe('OperatorPlanService', () => {
  let svc: OperatorPlanService;
  let channelService: ChannelService;

  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
    seedTurn('ch_a', 'ot_x');
    channelService = new ChannelService(getDb());
    svc = new OperatorPlanService(getDb(), channelService);
  });

  afterEach(() => closeDb());

  it('createPlan inserts row + posts pinned chat message', () => {
    const plan = svc.createPlan({
      turnId: 'ot_x',
      channelId: 'ch_a',
      goal: 'g',
      steps: [{ description: 'a' }, { description: 'b' }],
    });
    expect(plan.id).toMatch(/^pl_/);
    expect(plan.steps).toHaveLength(2);
    expect(plan.steps[0].status).toBe('pending');
    expect(plan.steps[0].id).toMatch(/^st_/);
    expect(plan.steps[1].id).toMatch(/^st_/);
    expect(plan.messageId).toBeTruthy();

    const msgs = channelService.getConversationMessages('ch_a');
    const card = msgs.find((m) => m.id === plan.messageId);
    expect(card).toBeDefined();
    expect(card!.metadata?.cardKind).toBe('operator_plan');
    expect(card!.role).toBe('system');
    const snap = JSON.parse(card!.metadata!.planSnapshot as string);
    expect(snap.id).toBe(plan.id);
    expect(snap.goal).toBe('g');
    expect(snap.steps).toHaveLength(2);
    expect(snap.steps[0].status).toBe('pending');
  });

  it('updateStep mutates row + edits chat message in place', () => {
    const plan = svc.createPlan({
      turnId: 'ot_x',
      channelId: 'ch_a',
      goal: 'g',
      steps: [{ description: 'a' }],
    });
    svc.updateStep(plan.id, plan.steps[0].id, 'in_progress');
    const reloaded = svc.getPlan(plan.id);
    expect(reloaded).toBeDefined();
    expect(reloaded!.steps[0].status).toBe('in_progress');

    const msgs = channelService.getConversationMessages('ch_a');
    const card = msgs.find((m) => m.id === plan.messageId)!;
    const snap = JSON.parse(card.metadata!.planSnapshot as string);
    expect(snap.steps[0].status).toBe('in_progress');
  });

  it('rejects > PLAN_MAX_STEPS', () => {
    const steps = Array.from({ length: PLAN_MAX_STEPS + 1 }, (_, i) => ({
      description: `s${i}`,
    }));
    expect(() =>
      svc.createPlan({ turnId: 'ot_x', channelId: 'ch_a', goal: 'g', steps }),
    ).toThrow(/max/i);
  });

  it('rejects step descriptions over PLAN_STEP_MAX_DESCRIPTION_LEN', () => {
    const tooLong = 'x'.repeat(PLAN_STEP_MAX_DESCRIPTION_LEN + 1);
    expect(() =>
      svc.createPlan({
        turnId: 'ot_x',
        channelId: 'ch_a',
        goal: 'g',
        steps: [{ description: tooLong }],
      }),
    ).toThrow(/length/i);
  });

  it('rejects empty / zero-step plans', () => {
    expect(() =>
      svc.createPlan({ turnId: 'ot_x', channelId: 'ch_a', goal: 'g', steps: [] }),
    ).toThrow(/step/i);
  });

  it('rejects empty goal', () => {
    expect(() =>
      svc.createPlan({
        turnId: 'ot_x',
        channelId: 'ch_a',
        goal: '   ',
        steps: [{ description: 'a' }],
      }),
    ).toThrow(/goal/i);
  });

  it('rejects unknown stepId', () => {
    const plan = svc.createPlan({
      turnId: 'ot_x',
      channelId: 'ch_a',
      goal: 'g',
      steps: [{ description: 'a' }],
    });
    expect(() => svc.updateStep(plan.id, 'st_unknown', 'done')).toThrow(/not found/i);
  });

  it('rejects unknown planId', () => {
    expect(() => svc.updateStep('pl_unknown', 'st_x', 'done')).toThrow(/not found/i);
  });

  it('rejects invalid transition done → pending', () => {
    const plan = svc.createPlan({
      turnId: 'ot_x',
      channelId: 'ch_a',
      goal: 'g',
      steps: [{ description: 'a' }],
    });
    const sid = plan.steps[0].id;
    // pending → in_progress → done, then try to revert to pending (terminal).
    svc.updateStep(plan.id, sid, 'in_progress');
    svc.updateStep(plan.id, sid, 'done');
    expect(() => svc.updateStep(plan.id, sid, 'pending')).toThrow(/transition/i);
  });

  it('rejects direct pending → done (must go via in_progress)', () => {
    const plan = svc.createPlan({
      turnId: 'ot_x',
      channelId: 'ch_a',
      goal: 'g',
      steps: [{ description: 'a' }],
    });
    expect(() => svc.updateStep(plan.id, plan.steps[0].id, 'done')).toThrow(/transition/i);
  });

  it('persists evidence text on update', () => {
    const plan = svc.createPlan({
      turnId: 'ot_x',
      channelId: 'ch_a',
      goal: 'g',
      steps: [{ description: 'a' }],
    });
    svc.updateStep(plan.id, plan.steps[0].id, 'in_progress');
    svc.updateStep(plan.id, plan.steps[0].id, 'done', 'verified via run #5');
    expect(svc.getPlan(plan.id)!.steps[0].evidence).toBe('verified via run #5');
    // The pinned message snapshot should carry the evidence too.
    const card = channelService
      .getConversationMessages('ch_a')
      .find((m) => m.id === plan.messageId)!;
    const snap = JSON.parse(card.metadata!.planSnapshot as string);
    expect(snap.steps[0].evidence).toBe('verified via run #5');
  });
});
