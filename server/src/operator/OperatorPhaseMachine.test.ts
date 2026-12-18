import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { initDb, getDb, closeDb } from '../db/index.js';
import { chatChannels, operatorAgents, operatorTurns } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { OperatorPhaseMachine, IllegalPhaseTransitionError } from './OperatorPhaseMachine.js';
import type { ChannelService } from '../services/ChannelService.js';

function seedTurn(): { turnId: string; channelId: string } {
  const db = getDb();
  const channelId = ids.chatChannel();
  const operatorId = ids.operatorAgent();
  const turnId = ids.operatorTurn();
  const now = new Date();
  const ts = now.getTime();
  db.insert(chatChannels).values({
    id: channelId,
    serverId: 'srv_t',
    type: 'chat',
    name: 't',
    createdAt: now,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any).run();
  db.insert(operatorAgents).values({
    id: operatorId,
    channelId,
    workflowId: ids.workflow(),
    model: 'm',
    thinkingBudget: 4096,
    createdAt: ts,
    updatedAt: ts,
  }).run();
  db.insert(operatorTurns).values({
    id: turnId,
    operatorId,
    channelId,
    userMessageId: ids.msg(),
    phase: 'understand',
    status: 'running',
    startedAt: ts,
  }).run();
  return { turnId, channelId };
}

function makeStubChannelService(): ChannelService & {
  calls: Array<[string, string, string, unknown?]>;
} {
  const calls: Array<[string, string, string, unknown?]> = [];
  return {
    addConversationMessage: (
      channelId: string,
      role: 'user' | 'assistant' | 'system',
      content: string,
      metadata?: Record<string, unknown>,
    ) => {
      calls.push([channelId, role, content, metadata]);
      return {
        id: ids.msg(),
        channelId,
        role,
        content,
        createdAt: Date.now(),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any;
    },
    calls,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

describe('OperatorPhaseMachine', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });

  afterEach(() => {
    closeDb();
  });

  it('understand → execute updates row + posts system message with metadata.operatorPhase', () => {
    const { turnId, channelId } = seedTurn();
    const cs = makeStubChannelService();
    const m = new OperatorPhaseMachine({
      db: getDb(),
      channelService: cs,
      clock: () => 12345,
    });
    const updated = m.transition(turnId, 'execute');
    expect(updated.phase).toBe('execute');
    expect(cs.calls).toHaveLength(1);
    const [chId, role, body, metadata] = cs.calls[0];
    expect(chId).toBe(channelId);
    expect(role).toBe('system');
    expect(body).toContain('Executing');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((metadata as any).operatorPhase).toEqual({
      turnId,
      phase: 'execute',
      occurredAt: 12345,
    });
  });

  it('rejects illegal transition (understand → report) with IllegalPhaseTransitionError', () => {
    const { turnId } = seedTurn();
    const m = new OperatorPhaseMachine({
      db: getDb(),
      channelService: makeStubChannelService(),
    });
    expect(() => m.transition(turnId, 'report')).toThrow(IllegalPhaseTransitionError);
  });

  it('any phase → failed is permitted; surfaces error in body', () => {
    const { turnId } = seedTurn();
    const cs = makeStubChannelService();
    const m = new OperatorPhaseMachine({ db: getDb(), channelService: cs });
    const updated = m.transition(turnId, 'failed', { error: 'boom' });
    expect(updated.phase).toBe('failed');
    expect(cs.calls[0][2]).toContain('boom');
  });

  it('any phase → cancelled is permitted', () => {
    const { turnId } = seedTurn();
    const cs = makeStubChannelService();
    const m = new OperatorPhaseMachine({ db: getDb(), channelService: cs });
    const updated = m.transition(turnId, 'cancelled');
    expect(updated.phase).toBe('cancelled');
    expect(cs.calls[0][2]).toContain('cancelled');
  });

  it('completed does not post a phase message but still updates the row', () => {
    const db = getDb();
    const { turnId } = seedTurn();
    db.update(operatorTurns).set({ phase: 'report' }).where(eq(operatorTurns.id, turnId)).run();
    const cs = makeStubChannelService();
    const m = new OperatorPhaseMachine({ db, channelService: cs });
    const updated = m.transition(turnId, 'completed');
    expect(updated.phase).toBe('completed');
    expect(cs.calls).toHaveLength(0);
  });

  it('canTransition matches the M8 table (plan phase + verify phase wired)', () => {
    const m = new OperatorPhaseMachine({
      db: getDb(),
      channelService: makeStubChannelService(),
    });
    // Existing M5 edges still hold.
    expect(m.canTransition('understand', 'execute')).toBe(true);
    expect(m.canTransition('understand', 'report')).toBe(false);
    expect(m.canTransition('report', 'completed')).toBe(true);
    expect(m.canTransition('execute', 'failed')).toBe(true);
    expect(m.canTransition('report', 'cancelled')).toBe(true);

    // M6: execute can go to verify (post-patch) OR straight to report (no patch this turn).
    expect(m.canTransition('execute', 'verify')).toBe(true);
    expect(m.canTransition('execute', 'report')).toBe(true);

    // verify → execute (retry on validation errors), report (validation passed),
    // failed (verify_loop_exceeded). Other targets disallowed.
    expect(m.canTransition('verify', 'execute')).toBe(true);
    expect(m.canTransition('verify', 'report')).toBe(true);
    expect(m.canTransition('verify', 'failed')).toBe(true);
    expect(m.canTransition('verify', 'completed')).toBe(false);
    expect(m.canTransition('verify', 'understand')).toBe(false);

    // M8 D17: understand may detour through `plan` for non-trivial turns,
    // and `plan` may only advance to `execute` (or terminal failed/cancelled).
    expect(m.canTransition('understand', 'plan')).toBe(true);
    expect(m.canTransition('plan', 'execute')).toBe(true);
    expect(m.canTransition('plan', 'failed')).toBe(true);
    expect(m.canTransition('plan', 'cancelled')).toBe(true);
    expect(m.canTransition('plan', 'report')).toBe(false);
    expect(m.canTransition('plan', 'verify')).toBe(false);
    expect(m.canTransition('plan', 'understand')).toBe(false);
    expect(m.canTransition('plan', 'completed')).toBe(false);
  });

  it('understand → plan → execute posts ▸ Planning… and ▸ Executing… headers with the plan phase metadata', () => {
    const { turnId, channelId } = seedTurn();
    const cs = makeStubChannelService();
    const m = new OperatorPhaseMachine({
      db: getDb(),
      channelService: cs,
      clock: () => 7777,
    });
    const afterPlan = m.transition(turnId, 'plan');
    expect(afterPlan.phase).toBe('plan');
    expect(cs.calls).toHaveLength(1);
    {
      const [chId, role, body, metadata] = cs.calls[0];
      expect(chId).toBe(channelId);
      expect(role).toBe('system');
      expect(body).toBe('▸ Planning…');
      expect((metadata as { operatorPhase: { phase: string } }).operatorPhase.phase).toBe('plan');
    }

    const afterExecute = m.transition(turnId, 'execute');
    expect(afterExecute.phase).toBe('execute');
    expect(cs.calls).toHaveLength(2);
    expect(cs.calls[1][2]).toBe('▸ Executing…');
  });

  it('execute → verify posts a Verifying… header carrying the verify phase metadata', () => {
    const { turnId, channelId } = seedTurn();
    const cs = makeStubChannelService();
    const m = new OperatorPhaseMachine({
      db: getDb(),
      channelService: cs,
      clock: () => 99_999,
    });
    // Move to execute first since the seed leaves us in understand.
    m.transition(turnId, 'execute');
    cs.calls.length = 0;
    const updated = m.transition(turnId, 'verify');
    expect(updated.phase).toBe('verify');
    expect(cs.calls).toHaveLength(1);
    const [chId, role, body, metadata] = cs.calls[0];
    expect(chId).toBe(channelId);
    expect(role).toBe('system');
    expect(body).toContain('Verifying');
    expect((metadata as { operatorPhase: { phase: string } }).operatorPhase.phase).toBe(
      'verify',
    );
  });

  it('verify → execute is allowed (retry path) and posts the Executing… header', () => {
    const { turnId } = seedTurn();
    const cs = makeStubChannelService();
    const m = new OperatorPhaseMachine({ db: getDb(), channelService: cs });
    m.transition(turnId, 'execute');
    m.transition(turnId, 'verify');
    cs.calls.length = 0;
    const updated = m.transition(turnId, 'execute');
    expect(updated.phase).toBe('execute');
    expect(cs.calls[0][2]).toContain('Executing');
  });

  // ===========================================================================
  // M8 D15: awaiting_user edges + resumeFromQuestion / expireQuestion
  // ===========================================================================

  it('execute → awaiting_user succeeds and persists pending_tool_use_id', () => {
    const db = getDb();
    const { turnId } = seedTurn();
    const cs = makeStubChannelService();
    const m = new OperatorPhaseMachine({ db, channelService: cs, clock: () => 1000 });

    m.transition(turnId, 'execute');
    cs.calls.length = 0;
    const updated = m.transition(turnId, 'awaiting_user', {
      questionId: 'qu_test',
      pendingToolUseId: 'toolu_abc123',
    });

    expect(updated.phase).toBe('awaiting_user');
    expect(updated.pendingToolUseId).toBe('toolu_abc123');

    // Header posted with the awaiting_user phase metadata.
    expect(cs.calls).toHaveLength(1);
    const [, role, body, metadata] = cs.calls[0];
    expect(role).toBe('system');
    expect(body).toContain('Waiting for input');
    expect(
      (metadata as { operatorPhase: { phase: string } }).operatorPhase.phase,
    ).toBe('awaiting_user');

    // Row state confirmed via direct read (transition()'s return value is also
    // the row, but we want to be explicit that the column was written).
    const row = db
      .select()
      .from(operatorTurns)
      .where(eq(operatorTurns.id, turnId))
      .all()[0];
    expect(row.pendingToolUseId).toBe('toolu_abc123');
  });

  it('awaiting_user → execute via resumeFromQuestion returns the saved pendingToolUseId and clears it on the row', () => {
    const db = getDb();
    const { turnId } = seedTurn();
    const cs = makeStubChannelService();
    const m = new OperatorPhaseMachine({ db, channelService: cs });

    m.transition(turnId, 'execute');
    m.transition(turnId, 'awaiting_user', {
      questionId: 'qu_test',
      pendingToolUseId: 'toolu_xyz',
    });
    cs.calls.length = 0;

    const { pendingToolUseId } = m.resumeFromQuestion(turnId);
    expect(pendingToolUseId).toBe('toolu_xyz');

    const row = db
      .select()
      .from(operatorTurns)
      .where(eq(operatorTurns.id, turnId))
      .all()[0];
    expect(row.phase).toBe('execute');
    expect(row.pendingToolUseId).toBeNull();

    // Standard execute header posted by the inner transition() call.
    expect(cs.calls).toHaveLength(1);
    expect(cs.calls[0][2]).toContain('Executing');
  });

  it('awaiting_user → failed via expireQuestion succeeds and posts the i18n question_expired_notice', () => {
    const db = getDb();
    const { turnId } = seedTurn();
    const cs = makeStubChannelService();
    const m = new OperatorPhaseMachine({ db, channelService: cs });

    m.transition(turnId, 'execute');
    m.transition(turnId, 'awaiting_user', {
      questionId: 'qu_test',
      pendingToolUseId: 'toolu_abc',
    });
    cs.calls.length = 0;

    const updated = m.expireQuestion(turnId);
    expect(updated.phase).toBe('failed');
    expect(updated.error).toBe('question_expired');
    // pendingToolUseId is cleared on expire (no resume path remains).
    expect(updated.pendingToolUseId).toBeNull();

    // Two messages posted: (1) the standard ▸ Turn failed header from the
    // inner transition() call, (2) the i18n notice for the timeout.
    expect(cs.calls).toHaveLength(2);
    const failedHeader = cs.calls[0];
    expect(failedHeader[1]).toBe('system');
    expect(failedHeader[2]).toContain('Turn failed');
    expect(failedHeader[2]).toContain('question_expired');

    const notice = cs.calls[1];
    expect(notice[1]).toBe('system');
    expect(notice[2]).toBe('Operator gave up waiting for an answer (24h)');
    expect(
      (notice[3] as { i18nKey: string }).i18nKey,
    ).toBe('operator_phase.question_expired_notice');
    expect(
      (notice[3] as { i18nParams: { turnId: string } }).i18nParams.turnId,
    ).toBe(turnId);
  });

  it('rejects direct awaiting_user → done (no such phase) and awaiting_user → completed', () => {
    const { turnId } = seedTurn();
    const m = new OperatorPhaseMachine({
      db: getDb(),
      channelService: makeStubChannelService(),
    });
    m.transition(turnId, 'execute');
    m.transition(turnId, 'awaiting_user', { pendingToolUseId: 'toolu_x' });

    // `done` is not a member of OperatorPhase, but canTransition takes the
    // typed enum — we explicitly check `completed` here (which IS in the
    // enum and is the closest equivalent to "done").
    expect(() => m.transition(turnId, 'completed')).toThrow(IllegalPhaseTransitionError);
  });

  it('rejects direct awaiting_user → report and awaiting_user → verify', () => {
    const { turnId } = seedTurn();
    const m = new OperatorPhaseMachine({
      db: getDb(),
      channelService: makeStubChannelService(),
    });
    m.transition(turnId, 'execute');
    m.transition(turnId, 'awaiting_user', { pendingToolUseId: 'toolu_x' });

    expect(() => m.transition(turnId, 'report')).toThrow(IllegalPhaseTransitionError);
    // verify isn't a legal forward edge from awaiting_user either; the
    // verify loop only fires after a state-mutating tool runs in execute.
    expect(() => m.transition(turnId, 'verify')).toThrow(IllegalPhaseTransitionError);
  });

  it('resumeFromQuestion on a non-awaiting_user turn rejects with IllegalPhaseTransitionError', () => {
    const { turnId } = seedTurn();
    const cs = makeStubChannelService();
    const m = new OperatorPhaseMachine({ db: getDb(), channelService: cs });
    m.transition(turnId, 'execute');
    expect(() => m.resumeFromQuestion(turnId)).toThrow(IllegalPhaseTransitionError);
  });

  it('expireQuestion on a non-awaiting_user turn rejects with IllegalPhaseTransitionError', () => {
    const { turnId } = seedTurn();
    const cs = makeStubChannelService();
    const m = new OperatorPhaseMachine({ db: getDb(), channelService: cs });
    m.transition(turnId, 'execute');
    expect(() => m.expireQuestion(turnId)).toThrow(IllegalPhaseTransitionError);
  });

  it('canTransition: awaiting_user → execute|failed|cancelled allowed; awaiting_user → completed|report|verify|understand rejected', () => {
    const m = new OperatorPhaseMachine({
      db: getDb(),
      channelService: makeStubChannelService(),
    });

    // Allowed (forward + always-allowed terminal edges).
    expect(m.canTransition('execute', 'awaiting_user')).toBe(true);
    expect(m.canTransition('awaiting_user', 'execute')).toBe(true);
    expect(m.canTransition('awaiting_user', 'failed')).toBe(true);
    expect(m.canTransition('awaiting_user', 'cancelled')).toBe(true);

    // Rejected (all other forward edges).
    expect(m.canTransition('awaiting_user', 'completed')).toBe(false);
    expect(m.canTransition('awaiting_user', 'report')).toBe(false);
    expect(m.canTransition('awaiting_user', 'verify')).toBe(false);
    expect(m.canTransition('awaiting_user', 'understand')).toBe(false);
    expect(m.canTransition('awaiting_user', 'plan')).toBe(false);
    expect(m.canTransition('awaiting_user', 'awaiting_approval')).toBe(false);
  });
});
