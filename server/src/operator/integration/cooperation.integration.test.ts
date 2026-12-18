import { describe, it, expect, afterEach } from 'vitest';
import { ids } from '@runhq/server-shared';
import { operatorAgents, operatorTurns } from '../../db/schema.js';
import { createIntegrationHarness, type IntegrationHarness } from './harness.js';

/**
 * Insert `n` "completed" operator_turns rows for `channelId`, plus a matching
 * batch of conversation messages so {@link OperatorMemoryService.maybeCompact}
 * sees enough material above the minimum-covered-messages threshold to
 * actually compact. The operator agent row is created if absent (the
 * turn FK requires one).
 *
 * Returns the auto-generated operator agent id so callers can correlate.
 */
function seedCompletedTurns(
  h: IntegrationHarness,
  channelId: string,
  n: number,
): string {
  // Ensure an operator_agents row exists for the FK on operator_turns.
  const existingOps = h.db.select().from(operatorAgents).all();
  let operatorId =
    existingOps.find((r) => r.channelId === channelId)?.id ?? null;
  if (!operatorId) {
    operatorId = ids.operatorAgent();
    const now = Date.now();
    h.db
      .insert(operatorAgents)
      .values({
        id: operatorId,
        channelId,
        workflowId: ids.workflow(),
        model: 'claude-opus-4-7',
        systemPrompt: null,
        thinkingBudget: 4096,
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }

  // Seed `n` completed turns with monotonically increasing startedAt so
  // OperatorMemoryService.countTurnsSinceSeq picks them all up.
  const base = Date.now();
  for (let i = 0; i < n; i++) {
    h.db
      .insert(operatorTurns)
      .values({
        id: ids.operatorTurn(),
        operatorId,
        channelId,
        userMessageId: ids.msg(),
        phase: 'completed',
        status: 'completed',
        startedAt: base + i,
        endedAt: base + i + 1,
      })
      .run();
  }

  // Seed enough conversation messages to clear MEMORY_MIN_COVERED_MESSAGES.
  // Use ChannelService.addConversationMessage so each row gets a real
  // monotonically-assigned `seq` (the watermark `maybeCompact` reads).
  for (let i = 0; i < Math.max(n, 12); i++) {
    h.channelService.addConversationMessage(
      channelId,
      i % 2 === 0 ? 'user' : 'assistant',
      `seed message ${i}`,
    );
  }
  return operatorId;
}

/**
 * Integration test for the M8 cooperation `ask_user` cycle (Task 21).
 *
 * End-to-end coverage: the Anthropic mock emits a `tool_use` block invoking
 * `ask_user`; OperatorService persists the question, suspends the turn into
 * `awaiting_user`, and aborts the stream. A user then POSTs an answer through
 * the production HTTP route, which fires {@link OperatorService.resumeTurn}
 * fire-and-forget. The resumed loop receives the second queued response (a
 * plain text completion), records the assistant message, and transitions the
 * turn to `completed`. Every persisted artefact — turn phase, question row,
 * chat history — is asserted against to prove the wiring is intact.
 */
describe('Operator cooperation — ask_user full cycle (M8 D15)', () => {
  let harness: IntegrationHarness | null = null;

  afterEach(() => {
    harness?.teardown();
    harness = null;
  });

  it('ask_user → user POST answer → turn resumes and completes', async () => {
    const h = await createIntegrationHarness();
    harness = h;
    const channelId = h.seedChannel({ name: 'Slack Config' });

    // Queue the two model responses up front. The harness's FakeAnthropic
    // consumes them FIFO: round 1 returns the `ask_user` tool_use that
    // suspends the turn, round 2 is the resumed completion.
    h.anthropic.queueResponses(
      {
        stop_reason: 'tool_use',
        content: [
          {
            type: 'tool_use',
            id: 'tu_1',
            name: 'ask_user',
            input: { question: 'which channel?', options: ['#a', '#b'] },
          } as never,
        ],
      },
      {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'using #a; done', citations: null }],
      },
    );

    // Persist the user message first (matches the route contract — caller
    // persists, then routes / startTurn).
    const userMsg = h.channelService.addConversationMessage(
      channelId,
      'user',
      'configure slack',
    );

    const turn = await h.operator.startTurn({
      channelId,
      callerId: 'user_integration',
      userInput: { text: 'configure slack' },
      userMessageId: userMsg.id,
    });
    expect(turn.status).toBe('suspended');

    // The synchronous result of startTurn is already `suspended` for the
    // ask_user path, so the phase must already be awaiting_user. We still
    // use `until` so the assertion is robust to any future migration to
    // a microtask-deferred suspend.
    await h.until(() => h.turns.getById(turn.turnId)?.phase === 'awaiting_user');
    const suspendedRow = h.turns.getById(turn.turnId)!;
    expect(suspendedRow.pendingToolUseId).toBe('tu_1');
    expect(suspendedRow.status).toBe('running');

    // The question row should be pending and reflect the model's prompt /
    // options exactly.
    const pending = h.questionsView
      .listByChannel(channelId)
      .find((x) => x.status === 'pending');
    expect(pending).toBeDefined();
    expect(pending!.question).toBe('which channel?');
    const fullQuestion = h.questions.getById(pending!.id);
    expect(fullQuestion?.options).toEqual(['#a', '#b']);
    expect(fullQuestion?.status).toBe('pending');

    // Drive the answer through the production HTTP route. This is the
    // canonical path a real client takes — Hono routes the request through
    // OperatorQuestionService.answerQuestion (transitions row to
    // `answered`) and fires OperatorService.resumeTurn() fire-and-forget.
    const res = await h.fetch(`/operator/questions/${pending!.id}/answer`, {
      method: 'POST',
      body: { answer: '#a' },
    });
    expect(res.status).toBe(200);
    expect((res.body as { ok: boolean }).ok).toBe(true);

    // Wait for the resumed turn to complete. resumeTurn is fire-and-forget
    // off the HTTP response, so we cannot await it directly.
    await h.until(() => h.turns.getById(turn.turnId)?.status === 'completed');

    const completed = h.turns.getById(turn.turnId)!;
    expect(completed.status).toBe('completed');
    expect(completed.phase).toBe('completed');
    expect(completed.pendingToolUseId).toBeNull();

    // The assistant's reply must be persisted in chat history.
    const conversation = h.channelService.getConversationMessages(channelId);
    const assistant = conversation.find((m) => m.content === 'using #a; done');
    expect(assistant).toBeDefined();
    expect(assistant?.role).toBe('assistant');

    // The Anthropic mock saw exactly two calls — the original turn and the
    // resumed continuation.
    expect(h.anthropic.calls.length).toBe(2);

    // The first stream call must have been aborted by the suspend logic.
    expect(h.anthropic.calls[0].signal?.aborted).toBe(true);
  });
});

/**
 * Integration tests for the remaining M8 cooperation primitives (Task 22):
 *
 *   A. `set_plan` + `update_plan_step` round-trip — one Plan row per turn,
 *      pinned card edited in place, step terminal state and evidence
 *      persisted.
 *   B. 30-turn channel triggers automatic memory compaction; the next turn's
 *      Anthropic system prompt embeds the resulting `<channel_summary>`.
 *   C. ActiveGoal banner — a `set_active_goal` invocation in turn 1 is
 *      readable on the channel row and surfaces as `<active_goal>` in the
 *      system prompt of turn 2.
 *
 * All three share the production-shaped harness from Task 21; the only
 * additions there are (1) a `summarizerResponse` queue for the Anthropic
 * `messages.create` summarizer call, (2) `allCalls` / `lastCallInput`
 * accessors, and (3) a placeholder substituter that rewrites
 * `__PLAN__` / `__STEP_N__` tokens in queued tool_use inputs from the most
 * recent `set_plan` tool_result.
 */
describe('Operator cooperation — set_plan + update_plan_step round-trip (M8 D17)', () => {
  let harness: IntegrationHarness | null = null;

  afterEach(() => {
    harness?.teardown();
    harness = null;
  });

  it(
    'set_plan creates a Plan; update_plan_step advances to done with evidence; ' +
      'the pinned card is edited in place (one operator_plan message)',
    async () => {
      const h = await createIntegrationHarness();
      harness = h;
      const channelId = h.seedChannel({ name: 'Patchwork' });

      // Four model rounds in a single turn. Round 1 pins the plan, rounds
      // 2 and 3 advance step 0 to in_progress then done, round 4 ends the
      // turn with a plain text. The `__PLAN__` / `__STEP_0__` placeholders
      // are rewritten by the harness from the most recent `set_plan`
      // tool_result before the queued response is emitted, so the test
      // doesn't have to wait for ids to be generated.
      h.anthropic.queueResponses(
        {
          stop_reason: 'tool_use',
          content: [
            {
              type: 'tool_use',
              id: 'tu_set_plan',
              name: 'set_plan',
              input: {
                goal: 'Apply patch and verify',
                steps: [
                  { description: 'inspect graph' },
                  { description: 'apply patch' },
                ],
              },
            } as never,
          ],
        },
        {
          stop_reason: 'tool_use',
          content: [
            {
              type: 'tool_use',
              id: 'tu_step_in_progress',
              name: 'update_plan_step',
              input: {
                planId: '__PLAN__',
                stepId: '__STEP_0__',
                status: 'in_progress',
              },
            } as never,
          ],
        },
        {
          stop_reason: 'tool_use',
          content: [
            {
              type: 'tool_use',
              id: 'tu_step_done',
              name: 'update_plan_step',
              input: {
                planId: '__PLAN__',
                stepId: '__STEP_0__',
                status: 'done',
                evidence: 'inspected via graph_inspect',
              },
            } as never,
          ],
        },
        {
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'plan in motion', citations: null }],
        },
      );

      // Force a non-trivial turn — `set_plan` is only required (and the
      // dispatch is only sensible) outside the trivial-classifier short
      // path. The classifier checks for mutation-intent keywords; "apply"
      // matches the regex via the `add` stem? — no; use the explicit
      // "patch" stem so we land on the non-trivial branch deterministically.
      const userMsg = h.channelService.addConversationMessage(
        channelId,
        'user',
        'apply the slack-alerts patch and verify',
      );
      const turn = await h.operator.startTurn({
        channelId,
        callerId: 'user_integration',
        userInput: { text: 'apply the slack-alerts patch and verify' },
        userMessageId: userMsg.id,
      });

      // Loop must run all four scripted rounds to completion in one shot.
      await h.until(() => h.turns.getById(turn.turnId)?.status === 'completed');

      // Exactly one Plan row.
      const turnRow = h.turns.getById(turn.turnId)!;
      expect(turnRow.planId).toBeTruthy();
      const plan = h.plans.getPlan(turnRow.planId!);
      expect(plan).toBeDefined();
      expect(plan!.goal).toBe('Apply patch and verify');
      expect(plan!.steps).toHaveLength(2);

      // Step 0 terminal-done with the model's evidence string.
      expect(plan!.steps[0].status).toBe('done');
      expect(plan!.steps[0].evidence).toBe('inspected via graph_inspect');
      // Step 1 should still be pending — only step 0 was advanced.
      expect(plan!.steps[1].status).toBe('pending');

      // Exactly one `cardKind: 'operator_plan'` chat message: createPlan
      // posts one card on `set_plan`, and updateStep patches it in place
      // (no second message). Anything else means we duplicated the card
      // on every step transition.
      const conversation = h.channelService.getConversationMessages(channelId);
      const planCards = conversation.filter(
        (m) =>
          (m.metadata as { cardKind?: unknown } | undefined)?.cardKind ===
          'operator_plan',
      );
      expect(planCards).toHaveLength(1);
      expect(planCards[0].id).toBe(plan!.messageId);

      // The pinned card's metadata must reflect the latest snapshot
      // (step 0 done, evidence present) since it's edited in place.
      const snapshotJson = (
        planCards[0].metadata as { planSnapshot?: unknown }
      ).planSnapshot as string | undefined;
      expect(typeof snapshotJson).toBe('string');
      const snapshot = JSON.parse(snapshotJson!) as {
        steps: { status: string; evidence?: string }[];
      };
      expect(snapshot.steps[0].status).toBe('done');
      expect(snapshot.steps[0].evidence).toBe('inspected via graph_inspect');
    },
  );
});

describe('Operator cooperation — memory compaction (M8 D14)', () => {
  let harness: IntegrationHarness | null = null;

  afterEach(() => {
    harness?.teardown();
    harness = null;
  });

  it(
    '30 completed turns + 12 messages triggers automatic memory compaction; ' +
      'the next turn embeds <channel_summary> in the system prompt',
    async () => {
      const h = await createIntegrationHarness();
      harness = h;
      const channelId = h.seedChannel({ name: 'Refactor Slack' });

      // Script the summarizer reply that the production summarizer will
      // ask for inside `maybeCompact`. The harness's `messages.create`
      // shim consumes this off the dedicated summarizer queue and emits a
      // `summarize_history` tool_use with `summaryText` set.
      h.anthropic.summarizerResponse(
        'Across 30 turns, we refactored slack alerts to fire on errors only.',
      );

      // Seed 30 completed turns + enough messages to clear the
      // MEMORY_MIN_COVERED_MESSAGES (10) gate.
      seedCompletedTurns(h, channelId, 30);

      // Directly invoke compaction — the spec allows this simplification
      // because the production hook is also a direct `maybeCompact` call
      // (fire-and-forget from `OperatorService.completeTurn`). Awaiting it
      // here gives us a deterministic checkpoint.
      const compacted = await h.memory.maybeCompact(channelId);
      expect(compacted).toBe(true);

      const sum = h.memory.getLatestSummary(channelId)!;
      expect(sum).toBeDefined();
      expect(sum.summaryText).toContain('refactored slack alerts');
      expect(sum.coversUntilSeq).toBeGreaterThan(0);

      // Next turn must see the freshly-pinned summary embedded in the
      // dynamic system header. Queue a trivial-end_turn response so the
      // loop exits in one round.
      h.anthropic.queueResponses({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'ok', citations: null }],
      });
      const userMsg = h.channelService.addConversationMessage(
        channelId,
        'user',
        'next',
      );
      const turn = await h.operator.startTurn({
        channelId,
        callerId: 'user_integration',
        userInput: { text: 'next' },
        userMessageId: userMsg.id,
      });
      await h.until(() => h.turns.getById(turn.turnId)?.status === 'completed');

      // The dynamic header block (index 1) is uncached and rebuilt every
      // turn — that's where `<channel_summary>` lands. Stringify both
      // text blocks defensively so the assertion is robust to header
      // ordering changes.
      const systemBlocks = h.anthropic.lastCallInput
        .system as Array<{ text: string }>;
      const joined = systemBlocks.map((b) => b.text).join('\n');
      expect(joined).toMatch(/<channel_summary>[\s\S]*refactored slack alerts/);
    },
  );
});

describe('Operator cooperation — ActiveGoal banner (M8 D20)', () => {
  let harness: IntegrationHarness | null = null;

  afterEach(() => {
    harness?.teardown();
    harness = null;
  });

  it(
    'set_active_goal in turn 1 surfaces as <active_goal> in turn 2 system prompt',
    async () => {
      const h = await createIntegrationHarness();
      harness = h;
      const channelId = h.seedChannel({ name: 'Goal Setter' });

      // Turn 1: model calls `set_active_goal` then ends. Turn 2: model
      // just ends. Queueing all three rounds up front keeps the script
      // declarative.
      h.anthropic.queueResponses(
        {
          stop_reason: 'tool_use',
          content: [
            {
              type: 'tool_use',
              id: 'tu_g1',
              name: 'set_active_goal',
              input: { goal: 'Refactor slack alerts' },
            } as never,
          ],
        },
        {
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'goal set', citations: null }],
        },
        {
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'continuing', citations: null }],
        },
      );

      const u1 = h.channelService.addConversationMessage(
        channelId,
        'user',
        'set the goal to refactor slack alerts',
      );
      const t1 = await h.operator.startTurn({
        channelId,
        callerId: 'user_integration',
        userInput: { text: 'set the goal to refactor slack alerts' },
        userMessageId: u1.id,
      });
      await h.until(() => h.turns.getById(t1.turnId)?.status === 'completed');

      // The cooperation tool persisted the goal on the channel row.
      const stored = h.activeGoals.get(channelId);
      expect(stored).toBeDefined();
      expect(stored!.goal).toBe('Refactor slack alerts');

      // Turn 2 — no goal mutation; the persisted row must drive the
      // `<active_goal>` block in the dynamic header.
      const u2 = h.channelService.addConversationMessage(
        channelId,
        'user',
        'continue',
      );
      const t2 = await h.operator.startTurn({
        channelId,
        callerId: 'user_integration',
        userInput: { text: 'continue' },
        userMessageId: u2.id,
      });
      await h.until(() => h.turns.getById(t2.turnId)?.status === 'completed');

      // The harness has captured every stream call; turn 2's call is the
      // last one (turn 1 made two — round-with-tool_use + round-with-text).
      const lastSystem = h.anthropic.lastCallInput.system as Array<{
        text: string;
      }>;
      const joined = lastSystem.map((b) => b.text).join('\n');
      expect(joined).toMatch(
        /<active_goal[^>]*>[\s\S]*Refactor slack alerts/,
      );

      // Sanity: exactly 3 model rounds were consumed (2 in turn 1, 1 in
      // turn 2). Drift here means a queued response leaked or a turn took
      // more rounds than scripted.
      expect(h.anthropic.allCalls.length).toBe(3);
    },
  );
});
