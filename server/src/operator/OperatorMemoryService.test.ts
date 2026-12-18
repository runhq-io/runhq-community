import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ids } from '@runhq/server-shared';
import { initDb, getDb, closeDb } from '../db/index.js';
import { chatChannels, operatorAgents, operatorTurns } from '../db/schema.js';
import { ChannelService } from '../services/ChannelService.js';
import { ServerEventBus } from '../events/ServerEventBus.js';
import type { ChatMessage } from '@runhq/server-protocol';
import {
  OperatorMemoryService,
  MEMORY_MIN_COVERED_MESSAGES,
  MEMORY_COMPACT_EVERY_N_TURNS,
  MEMORY_COMPACT_BUDGET_RATIO,
} from './OperatorMemoryService.js';

/**
 * Insert the chat_channels + operator_agents rows the operator-turn FK
 * depends on. operator_turns.channel_id is plain text, but the chat-message
 * posting path requires a real chat_channels row.
 */
function seedChannel(channelId: string): string {
  const db = getDb();
  const now = new Date();
  const ts = now.getTime();
  db.insert(chatChannels)
    .values({
      id: channelId,
      serverId: 'srv_test',
      type: 'chat',
      name: 'OperatorMemory Test Channel',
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
  return operatorId;
}

/**
 * Insert `n` operator_turns rows attached to the given channel. Each row gets
 * a unique id and a monotonically increasing startedAt. Returns the inserted
 * turn ids.
 */
function seedTurns(channelId: string, n: number, operatorId: string): string[] {
  const db = getDb();
  const out: string[] = [];
  const base = Date.now();
  for (let i = 0; i < n; i++) {
    const id = ids.operatorTurn();
    db.insert(operatorTurns)
      .values({
        id,
        operatorId,
        channelId,
        userMessageId: ids.msg(),
        phase: 'completed',
        status: 'completed',
        startedAt: base + i,
        endedAt: base + i + 1,
      })
      .run();
    out.push(id);
  }
  return out;
}

/**
 * Append `n` conversation messages to the channel. `large` flips on a 1000-char
 * body to push the projected-token estimate over the budget gate.
 */
function seedMessages(
  channelService: ChannelService,
  channelId: string,
  n: number,
  large = false,
): void {
  const body = large ? 'x'.repeat(1000) : 'm';
  for (let i = 0; i < n; i++) {
    channelService.addConversationMessage(channelId, 'user', body);
  }
}

interface SummarizerCall {
  channelId: string;
  prevSummary: string | null;
  msgsCount: number;
}

function createSummarizerMock() {
  const queue: string[] = [];
  const calls: SummarizerCall[] = [];
  return {
    calls,
    respond(text: string) {
      queue.push(text);
    },
    summarize: async (
      channelId: string,
      prevSummary: string | null,
      msgs: ChatMessage[],
    ): Promise<string> => {
      calls.push({ channelId, prevSummary, msgsCount: msgs.length });
      const next = queue.shift();
      if (next === undefined) {
        throw new Error(
          'summarizerMock.summarize called but no response queued',
        );
      }
      return next;
    },
  };
}

describe('OperatorMemoryService', () => {
  let svc: OperatorMemoryService;
  let channelService: ChannelService;
  let summarizerMock: ReturnType<typeof createSummarizerMock>;
  let eventBus: ServerEventBus;
  let operatorId: string;

  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
    operatorId = seedChannel('ch_a');
    channelService = new ChannelService(getDb());
    summarizerMock = createSummarizerMock();
    eventBus = new ServerEventBus();
    svc = new OperatorMemoryService(
      getDb(),
      channelService,
      summarizerMock,
      eventBus,
      { contextWindow: () => 200_000 },
      (text: string) => Math.ceil(text.length / 4),
    );
  });

  afterEach(() => closeDb());

  it('exposes the configured constants', () => {
    expect(MEMORY_MIN_COVERED_MESSAGES).toBe(10);
    expect(MEMORY_COMPACT_EVERY_N_TURNS).toBe(30);
    expect(MEMORY_COMPACT_BUDGET_RATIO).toBe(0.7);
  });

  it('does not compact a fresh channel (< MIN_COVERED_MESSAGES)', async () => {
    seedMessages(channelService, 'ch_a', 5);
    expect(await svc.maybeCompact('ch_a')).toBe(false);
    expect(svc.getLatestSummary('ch_a')).toBeUndefined();
  });

  it('does not compact when turn count and budget are both below thresholds', async () => {
    // Plenty of small messages but few turns and tiny token footprint.
    seedMessages(channelService, 'ch_a', 20);
    seedTurns('ch_a', 5, operatorId);
    expect(await svc.maybeCompact('ch_a')).toBe(false);
    expect(svc.getLatestSummary('ch_a')).toBeUndefined();
    expect(summarizerMock.calls).toHaveLength(0);
  });

  it('compacts when turn count >= MEMORY_COMPACT_EVERY_N_TURNS', async () => {
    seedMessages(channelService, 'ch_a', MEMORY_MIN_COVERED_MESSAGES + 5);
    seedTurns('ch_a', MEMORY_COMPACT_EVERY_N_TURNS, operatorId);
    summarizerMock.respond('You did 30 turns refactoring slack alerts.');
    expect(await svc.maybeCompact('ch_a')).toBe(true);
    const latest = svc.getLatestSummary('ch_a');
    expect(latest).toBeDefined();
    expect(latest!.summaryText).toContain('30 turns');
    expect(latest!.editedByUser).toBe(false);
    expect(latest!.supersededBy).toBeNull();
    expect(latest!.coversUntilSeq).toBeGreaterThan(0);
  });

  it('compacts when projected token budget > 0.7 of context window', async () => {
    // 15 messages × 1000 chars ≈ 250 tokens each → 3750 tokens; pair that with
    // a synthetic small context window so the budget gate trips deterministically.
    seedMessages(channelService, 'ch_a', 15, /* large */ true);
    // No turns, so the gate must come from budget alone. Reconfigure svc with
    // a tiny context window to make the budget path the deciding factor.
    svc = new OperatorMemoryService(
      getDb(),
      channelService,
      summarizerMock,
      eventBus,
      { contextWindow: () => 1000 },
      (text: string) => Math.ceil(text.length / 4),
    );
    summarizerMock.respond('budget summary');
    expect(await svc.maybeCompact('ch_a')).toBe(true);
    expect(svc.getLatestSummary('ch_a')!.summaryText).toBe('budget summary');
  });

  it('posts an operator_summary card on compaction', async () => {
    seedMessages(channelService, 'ch_a', MEMORY_MIN_COVERED_MESSAGES + 1);
    seedTurns('ch_a', MEMORY_COMPACT_EVERY_N_TURNS, operatorId);
    summarizerMock.respond('a fresh summary');
    await svc.maybeCompact('ch_a');
    const latest = svc.getLatestSummary('ch_a')!;
    const msgs = channelService.getConversationMessages('ch_a');
    const card = msgs.find((m) => m.id === latest.messageId);
    expect(card).toBeDefined();
    expect(card!.role).toBe('system');
    expect(card!.metadata?.cardKind).toBe('operator_summary');
    const snap = JSON.parse(card!.metadata!.summarySnapshot as string);
    expect(snap.id).toBe(latest.id);
    expect(snap.summaryText).toBe('a fresh summary');
    expect(snap.coversUntilSeq).toBe(latest.coversUntilSeq);
    expect(snap.editedByUser).toBe(false);
  });

  it('marks the prior summary superseded_by on next compaction', async () => {
    seedMessages(channelService, 'ch_a', MEMORY_MIN_COVERED_MESSAGES + 1);
    seedTurns('ch_a', MEMORY_COMPACT_EVERY_N_TURNS, operatorId);
    summarizerMock.respond('s1');
    expect(await svc.maybeCompact('ch_a')).toBe(true);
    const s1 = svc.getLatestSummary('ch_a')!;

    // Second batch of activity past the first summary's coversUntilSeq.
    seedMessages(channelService, 'ch_a', MEMORY_MIN_COVERED_MESSAGES + 1);
    seedTurns('ch_a', MEMORY_COMPACT_EVERY_N_TURNS, operatorId);
    summarizerMock.respond('s2');
    expect(await svc.maybeCompact('ch_a')).toBe(true);
    const s2 = svc.getLatestSummary('ch_a')!;
    expect(s2.id).not.toBe(s1.id);

    const all = svc.listSummaries('ch_a');
    const supersededS1 = all.find((s) => s.id === s1.id)!;
    expect(supersededS1.supersededBy).toBe(s2.id);
    // Latest must remain non-superseded.
    expect(s2.supersededBy).toBeNull();
  });

  it('passes the previous summary text to the summarizer on subsequent compactions', async () => {
    seedMessages(channelService, 'ch_a', MEMORY_MIN_COVERED_MESSAGES + 1);
    seedTurns('ch_a', MEMORY_COMPACT_EVERY_N_TURNS, operatorId);
    summarizerMock.respond('s1');
    await svc.maybeCompact('ch_a');
    seedMessages(channelService, 'ch_a', MEMORY_MIN_COVERED_MESSAGES + 1);
    seedTurns('ch_a', MEMORY_COMPACT_EVERY_N_TURNS, operatorId);
    summarizerMock.respond('s2');
    await svc.maybeCompact('ch_a');
    expect(summarizerMock.calls).toHaveLength(2);
    expect(summarizerMock.calls[0].prevSummary).toBeNull();
    expect(summarizerMock.calls[1].prevSummary).toBe('s1');
  });

  it('skips auto-compaction for user-edited summary', async () => {
    seedMessages(channelService, 'ch_a', MEMORY_MIN_COVERED_MESSAGES + 1);
    seedTurns('ch_a', MEMORY_COMPACT_EVERY_N_TURNS, operatorId);
    summarizerMock.respond('s1');
    await svc.maybeCompact('ch_a');
    const s1 = svc.getLatestSummary('ch_a')!;

    const edited = svc.markEditedByUser(s1.id, 'user-rewritten content');
    expect(edited.editedByUser).toBe(true);
    expect(edited.summaryText).toBe('user-rewritten content');

    seedMessages(channelService, 'ch_a', MEMORY_MIN_COVERED_MESSAGES + 1);
    seedTurns('ch_a', MEMORY_COMPACT_EVERY_N_TURNS, operatorId);
    expect(await svc.maybeCompact('ch_a')).toBe(false);
    // Summarizer was only invoked once — for the pre-edit compaction.
    expect(summarizerMock.calls).toHaveLength(1);
  });

  it('emits agent:summary on compaction', async () => {
    seedMessages(channelService, 'ch_a', MEMORY_MIN_COVERED_MESSAGES + 1);
    seedTurns('ch_a', MEMORY_COMPACT_EVERY_N_TURNS, operatorId);
    summarizerMock.respond('x');
    const events: Array<{ channelId: string; summary: { id: string } }> = [];
    eventBus.on('agent:summary', (e) => events.push(e));
    await svc.maybeCompact('ch_a');
    expect(events).toHaveLength(1);
    expect(events[0].channelId).toBe('ch_a');
    expect(events[0].summary.id).toBe(svc.getLatestSummary('ch_a')!.id);
  });

  it('markEditedByUser throws on unknown summary id', () => {
    expect(() => svc.markEditedByUser('sm_nope', 'x')).toThrowError(
      /not found/,
    );
  });

  it('listSummaries returns summaries newest-first', async () => {
    seedMessages(channelService, 'ch_a', MEMORY_MIN_COVERED_MESSAGES + 1);
    seedTurns('ch_a', MEMORY_COMPACT_EVERY_N_TURNS, operatorId);
    summarizerMock.respond('s1');
    await svc.maybeCompact('ch_a');
    const s1 = svc.getLatestSummary('ch_a')!;
    seedMessages(channelService, 'ch_a', MEMORY_MIN_COVERED_MESSAGES + 1);
    seedTurns('ch_a', MEMORY_COMPACT_EVERY_N_TURNS, operatorId);
    summarizerMock.respond('s2');
    await svc.maybeCompact('ch_a');
    const s2 = svc.getLatestSummary('ch_a')!;
    const list = svc.listSummaries('ch_a');
    expect(list.map((s) => s.id)).toEqual([s2.id, s1.id]);
  });
});
