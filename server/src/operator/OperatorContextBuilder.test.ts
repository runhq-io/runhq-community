import { describe, it, expect } from 'vitest';
import {
  OperatorContextBuilder,
  OPERATOR_CHAT_HISTORY_BUDGET_TOKENS,
  type ActiveGoalReader,
  type ChannelSummaryReader,
} from './OperatorContextBuilder.js';
import type { WorkflowService } from '../workflow/service.js';
import type { WorkflowRunService, PersistedRun } from '../workflow/runService.js';
import type { WorkflowRunEventsStore } from '../workflow/runEventsStore.js';
import type { OperatorAgentRow, ActiveGoalRow } from '../db/schema.js';
import type {
  ChatMessage,
  AgentWorkflow,
  WorkflowDefinition,
  MultimodalUserInput,
} from '@runhq/server-protocol';

function makeWorkflow(): AgentWorkflow {
  const definition: WorkflowDefinition = {
    nodes: [
      {
        id: 'trigger_a',
        type: 'trigger',
        position: { x: 0, y: 0 },
        data: { kind: 'job-started' },
      },
      {
        id: 'term_a',
        type: 'terminal',
        position: { x: 0, y: 0 },
        data: { command: 'ls' },
      },
    ],
    edges: [
      { id: 'e1', source: 'trigger_a', target: 'term_a' },
    ],
  };
  return {
    id: 'wf_1',
    agentId: 'ch_1',
    version: 7,
    definition,
    createdAt: 0,
    updatedAt: 0,
  };
}

function makeRun(over: Partial<PersistedRun> = {}): PersistedRun {
  return {
    id: 'wrun_1',
    jobId: 'j_1',
    agentId: 'ch_1',
    definitionSnapshot: { nodes: [], edges: [] },
    status: 'completed',
    triggerNodeId: 'trigger_a',
    triggerInput: { kind: 'cron' },
    ctx: {},
    resources: [],
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_001_200,
    ...over,
  };
}

interface BuilderUnderTest {
  builder: OperatorContextBuilder;
  setWorkflow: (wf: AgentWorkflow | null) => void;
  setRuns: (runs: PersistedRun[]) => void;
  setEvents: (
    events: Array<{ seq: number; type: string; nodeId: string | null; occurredAt: number }>,
  ) => void;
  setGoal: (g: ActiveGoalRow | null) => void;
  setSummary: (
    s: { summaryText: string; coversUntilSeq: number } | null,
  ) => void;
}

function buildSut(): BuilderUnderTest {
  let wf: AgentWorkflow | null = makeWorkflow();
  let runs: PersistedRun[] = [];
  let events: Array<{ seq: number; type: string; nodeId: string | null; occurredAt: number }> = [];
  let goal: ActiveGoalRow | null = null;
  let summary: { summaryText: string; coversUntilSeq: number } | null = null;

  const workflowService = {
    getById: (_id: string) => wf,
  } as unknown as WorkflowService;

  const workflowRunService = {
    listForChannel: (_ch: string, _opts: { limit: number; offset: number }) => runs,
  } as unknown as WorkflowRunService;

  const runEventsStore = {
    list: (_args: { runId: string; limit: number; offset: number }) =>
      events.map((e) => ({ ...e, payload: {} as never })),
  } as unknown as WorkflowRunEventsStore;

  const activeGoalService: ActiveGoalReader = {
    get: (_ch: string) => goal,
  };

  const channelSummary: ChannelSummaryReader = {
    getLatestSummary: (_ch: string) => summary ?? undefined,
  };

  const builder = new OperatorContextBuilder({
    workflowService,
    workflowRunService,
    runEventsStore,
    activeGoalService,
    channelSummary,
  });

  return {
    builder,
    setWorkflow: (next) => {
      wf = next;
    },
    setRuns: (next) => {
      runs = next;
    },
    setEvents: (next) => {
      events = next;
    },
    setGoal: (next) => {
      goal = next;
    },
    setSummary: (next) => {
      summary = next;
    },
  };
}

const operatorAgent: OperatorAgentRow = {
  id: 'op_1',
  channelId: 'ch_1',
  workflowId: 'wf_1',
  model: 'claude-opus-4-7',
  systemPrompt: null,
  thinkingBudget: 4096,
  createdAt: 0,
  updatedAt: 0,
};

const userInput: MultimodalUserInput = { text: 'hello' };

describe('OperatorContextBuilder', () => {
  it('emits exactly two system blocks; the first carries cache_control ephemeral', () => {
    const { builder } = buildSut();
    const out = builder.build({
      operatorAgent,
      workflowId: 'wf_1',
      channelId: 'ch_1',
      userInput,
      history: [],
    });
    expect(out.system).toHaveLength(2);
    expect(out.system[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(out.system[1].cache_control).toBeUndefined();
  });

  it('static system block embeds the operator persona text', () => {
    const { builder } = buildSut();
    const out = builder.build({
      operatorAgent,
      workflowId: 'wf_1',
      channelId: 'ch_1',
      userInput,
      history: [],
    });
    expect(out.system[0].text).toMatch(/You are the Operator/i);
    expect(out.system[0].text).toMatch(/read-only tools/i);
  });

  it('static system block appends the per-channel systemPrompt when set', () => {
    const { builder } = buildSut();
    const out = builder.build({
      operatorAgent: { ...operatorAgent, systemPrompt: 'Always answer in haiku.' },
      workflowId: 'wf_1',
      channelId: 'ch_1',
      userInput,
      history: [],
    });
    expect(out.system[0].text).toMatch(/Always answer in haiku\./);
  });

  it('dynamic header includes workflow YAML, recent runs table, node states', () => {
    const sut = buildSut();
    sut.setRuns([makeRun()]);
    sut.setEvents([
      { seq: 1, type: 'node:started', nodeId: 'term_a', occurredAt: 0 },
      { seq: 2, type: 'node:completed', nodeId: 'term_a', occurredAt: 1 },
    ]);
    const out = sut.builder.build({
      operatorAgent,
      workflowId: 'wf_1',
      channelId: 'ch_1',
      userInput,
      history: [],
    });
    const dyn = out.system[1].text;
    expect(dyn).toMatch(/<workflow id="wf_1" version="7">/);
    expect(dyn).toMatch(/term_a:/);
    expect(dyn).toMatch(/<recent_runs>/);
    expect(dyn).toMatch(/wrun_1/);
    expect(dyn).toMatch(/<node_states>/);
    expect(dyn).toMatch(/term_a — node:completed/);
    expect(dyn).toMatch(/trigger_a — no_event/);
  });

  it('omits active_goal section when none is set', () => {
    const sut = buildSut();
    const out = sut.builder.build({
      operatorAgent,
      workflowId: 'wf_1',
      channelId: 'ch_1',
      userInput,
      history: [],
    });
    expect(out.system[1].text).not.toMatch(/<active_goal>/);
  });

  it('includes active_goal section when present', () => {
    const sut = buildSut();
    sut.setGoal({
      id: 'goal_1',
      channelId: 'ch_1',
      goal: 'wire chat to operator',
      status: 'in_progress',
      setByActorKind: 'user',
      setByActorId: 'user_1',
      startedAt: 0,
      lastUpdatedAt: 0,
    });
    const out = sut.builder.build({
      operatorAgent,
      workflowId: 'wf_1',
      channelId: 'ch_1',
      userInput,
      history: [],
    });
    expect(out.system[1].text).toMatch(
      /<active_goal status="in_progress">\nwire chat to operator\n<\/active_goal>/,
    );
  });

  it('renders <active_goal> BEFORE the <workflow> block (M8 layout)', () => {
    const sut = buildSut();
    sut.setGoal({
      id: 'goal_1',
      channelId: 'ch_1',
      goal: 'first-class goal',
      status: 'in_progress',
      setByActorKind: 'user',
      setByActorId: 'user_1',
      startedAt: 0,
      lastUpdatedAt: 0,
    });
    const out = sut.builder.build({
      operatorAgent,
      workflowId: 'wf_1',
      channelId: 'ch_1',
      userInput,
      history: [],
    });
    const dyn = out.system[1].text;
    const goalIdx = dyn.indexOf('<active_goal');
    const wfIdx = dyn.indexOf('<workflow ');
    expect(goalIdx).toBeGreaterThanOrEqual(0);
    expect(wfIdx).toBeGreaterThan(goalIdx);
  });

  it('renders status as an attribute (not body parenthetical)', () => {
    const sut = buildSut();
    sut.setGoal({
      id: 'goal_2',
      channelId: 'ch_1',
      goal: 'multi-line\ngoal body',
      status: 'paused',
      setByActorKind: 'operator',
      setByActorId: 'op_1',
      startedAt: 0,
      lastUpdatedAt: 0,
    });
    const out = sut.builder.build({
      operatorAgent,
      workflowId: 'wf_1',
      channelId: 'ch_1',
      userInput,
      history: [],
    });
    expect(out.system[1].text).toMatch(/<active_goal status="paused">/);
    expect(out.system[1].text).toContain('multi-line\ngoal body');
    // Old M5 format (parenthetical) must be gone.
    expect(out.system[1].text).not.toMatch(/\(status=/);
  });

  it('skips system messages with workflowEvent / operatorPhase / operatorThinking metadata', () => {
    const sut = buildSut();
    const history: ChatMessage[] = [
      { id: 'm1', role: 'user', content: 'hi', createdAt: 'a' },
      {
        id: 'm2',
        role: 'system',
        content: '▸ Understanding…',
        metadata: { operatorPhase: { turnId: 't1', phase: 'understand', occurredAt: 0 } },
        createdAt: 'b',
      },
      {
        id: 'm3',
        role: 'system',
        content: 'workflow ran',
        metadata: { workflowEvent: { type: 'run:started' } },
        createdAt: 'c',
      },
      {
        id: 'm4',
        role: 'system',
        content: 'thinking…',
        metadata: { operatorThinking: { turnId: 't1', totalTokens: 100 } },
        createdAt: 'd',
      },
      { id: 'm5', role: 'assistant', content: 'sure', createdAt: 'e' },
    ];
    const out = sut.builder.build({
      operatorAgent,
      workflowId: 'wf_1',
      channelId: 'ch_1',
      userInput,
      history,
    });
    // 2 mapped (user + assistant) + 1 current user
    expect(out.messages).toHaveLength(3);
    expect(out.messages[0]).toMatchObject({ role: 'user' });
    expect(out.messages[1]).toMatchObject({ role: 'assistant' });
    expect(out.messages[2]).toMatchObject({ role: 'user' });
  });

  it('passes through bare system messages as user-side annotations', () => {
    const sut = buildSut();
    const history: ChatMessage[] = [
      { id: 'm1', role: 'system', content: 'note: test mode', createdAt: 'a' },
    ];
    const out = sut.builder.build({
      operatorAgent,
      workflowId: 'wf_1',
      channelId: 'ch_1',
      userInput,
      history,
    });
    expect(out.messages).toHaveLength(2); // 1 mapped + 1 current
    const first = out.messages[0];
    expect(first.role).toBe('user');
    expect(first.content).toEqual([{ type: 'text', text: '[system] note: test mode' }]);
  });

  it('maps user messages with images into image content blocks on the current message', () => {
    const sut = buildSut();
    const out = sut.builder.build({
      operatorAgent,
      workflowId: 'wf_1',
      channelId: 'ch_1',
      userInput: {
        text: 'what is this?',
        images: [
          { mediaType: 'image/png', base64: 'AAA' },
          { mediaType: 'image/jpeg', base64: 'BBB' },
        ],
      },
      history: [],
    });
    const last = out.messages.at(-1)!;
    expect(last.role).toBe('user');
    expect(last.content).toEqual([
      { type: 'text', text: 'what is this?' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BBB' } },
    ]);
  });

  it('preserves history ordering oldest → newest, then current user last', () => {
    const sut = buildSut();
    const history: ChatMessage[] = [
      { id: 'm1', role: 'user', content: 'one', createdAt: 'a' },
      { id: 'm2', role: 'assistant', content: 'two', createdAt: 'b' },
      { id: 'm3', role: 'user', content: 'three', createdAt: 'c' },
    ];
    const out = sut.builder.build({
      operatorAgent,
      workflowId: 'wf_1',
      channelId: 'ch_1',
      userInput: { text: 'four' },
      history,
    });
    const texts = out.messages.map((m) =>
      Array.isArray(m.content) ? (m.content[0] as { text: string }).text : (m.content as string),
    );
    expect(texts).toEqual(['one', 'two', 'three', 'four']);
  });

  it('back-truncates oldest history when total exceeds OPERATOR_CHAT_HISTORY_BUDGET_TOKENS', () => {
    const sut = buildSut();
    // Each block: 2KB chars ≈ 500 tokens. 250 blocks ≈ 125k tokens — exceeds 100k.
    const blockChars = 2_000;
    const blockText = 'x'.repeat(blockChars);
    const history: ChatMessage[] = [];
    // Tag the oldest with 'OLDEST' and the newest with 'NEWEST' so we can
    // assert the truncation kept the tail.
    history.push({ id: 'm0', role: 'user', content: 'OLDEST' + blockText, createdAt: '0' });
    for (let i = 1; i < 249; i++) {
      history.push({ id: `m${i}`, role: 'user', content: blockText, createdAt: String(i) });
    }
    history.push({ id: 'mLast', role: 'user', content: 'NEWEST' + blockText, createdAt: 'last' });

    const out = sut.builder.build({
      operatorAgent,
      workflowId: 'wf_1',
      channelId: 'ch_1',
      userInput: { text: 'now' },
      history,
    });
    const texts = out.messages
      .map((m) => Array.isArray(m.content) ? (m.content[0] as { text: string }).text : '');
    // Oldest dropped:
    expect(texts.find((t) => t.startsWith('OLDEST'))).toBeUndefined();
    // Newest tail kept:
    expect(texts.some((t) => t.startsWith('NEWEST'))).toBe(true);
    // Current user kept:
    expect(texts.at(-1)).toBe('now');
    // Total estimated token count is within budget (only the kept tail counts):
    const keptHistory = texts.slice(0, -1);
    const totalChars = keptHistory.reduce((acc, t) => acc + t.length, 0);
    expect(Math.ceil(totalChars / 4)).toBeLessThanOrEqual(OPERATOR_CHAT_HISTORY_BUDGET_TOKENS);
  });

  it('handles missing workflow gracefully', () => {
    const sut = buildSut();
    sut.setWorkflow(null);
    const out = sut.builder.build({
      operatorAgent,
      workflowId: 'wf_missing',
      channelId: 'ch_1',
      userInput,
      history: [],
    });
    expect(out.system[1].text).toMatch(/<workflow id="wf_missing" version="0">/);
    expect(out.system[1].text).toMatch(/\(workflow not found\)/);
  });

  // M8 D14: pinned-summary injection into the dynamic header.
  it('omits <channel_summary> when no summary exists', () => {
    const sut = buildSut();
    const out = sut.builder.build({
      operatorAgent,
      workflowId: 'wf_1',
      channelId: 'ch_1',
      userInput,
      history: [],
    });
    expect(out.system[1].text).not.toMatch(/<channel_summary>/);
  });

  it('includes <channel_summary> with the summary text when a summary exists', () => {
    const sut = buildSut();
    sut.setSummary({
      summaryText: 'User asked about workflow X; operator answered.',
      coversUntilSeq: 42,
    });
    const out = sut.builder.build({
      operatorAgent,
      workflowId: 'wf_1',
      channelId: 'ch_1',
      userInput,
      history: [],
    });
    expect(out.system[1].text).toMatch(
      /<channel_summary>\nUser asked about workflow X; operator answered\.\n<\/channel_summary>/,
    );
  });

  it('renders <channel_summary> BEFORE <active_goal>, <workflow>, etc. (M8 D14 layout)', () => {
    const sut = buildSut();
    sut.setSummary({ summaryText: 'recap', coversUntilSeq: 1 });
    sut.setGoal({
      id: 'goal_1',
      channelId: 'ch_1',
      goal: 'still working on X',
      status: 'in_progress',
      setByActorKind: 'user',
      setByActorId: 'user_1',
      startedAt: 0,
      lastUpdatedAt: 0,
    });
    const out = sut.builder.build({
      operatorAgent,
      workflowId: 'wf_1',
      channelId: 'ch_1',
      userInput,
      history: [],
    });
    const dyn = out.system[1].text;
    const summaryIdx = dyn.indexOf('<channel_summary');
    const goalIdx = dyn.indexOf('<active_goal');
    const wfIdx = dyn.indexOf('<workflow ');
    expect(summaryIdx).toBeGreaterThanOrEqual(0);
    expect(goalIdx).toBeGreaterThan(summaryIdx);
    expect(wfIdx).toBeGreaterThan(goalIdx);
  });
});
