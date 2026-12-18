/**
 * REAL-PATH, NO-MOCK reproduction of the "silent /tests chat" bug.
 *
 * Mounts the SAME seam as `tests-harness.realrepro.test.ts` (real
 * AgentConversationService → real startAgentRun → real ToolAgentLoop →
 * real ServerToolExecutor → real handleModifyWorkflow; only the
 * `ClaudeApiService` HTTP boundary is scripted), subscribes to every
 * `agent:*` event on the SAME `ServerEventBus` the production server.ts
 * subscribers consume, and prints the resulting event timeline.
 *
 * This is the runtime proof for which events DO and DON'T fire during a
 * job-scoped design loop — i.e. what the /tests page's chat panel can and
 * cannot render. No live server needed.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Scripted ClaudeApiService — copy of realrepro's pattern.
// ---------------------------------------------------------------------------
interface ScriptedTurn {
  content: Array<
    | { type: 'text'; text: string }
    | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  >;
  stop_reason: 'end_turn' | 'tool_use';
}

const { scriptState } = vi.hoisted(() => ({
  scriptState: {
    turns: [] as ScriptedTurn[],
    idx: 0,
    calls: [] as Array<{ messages: unknown }>,
  },
}));

vi.mock('../../services/ClaudeApiService.js', () => {
  class ClaudeApiService {
    constructor(_apiUrl: string, _authToken?: string, _signal?: AbortSignal) {}
    async callWithTools(params: { messages: unknown }): Promise<ScriptedTurn> {
      scriptState.calls.push({ messages: params.messages });
      const turn =
        scriptState.turns[scriptState.idx] ??
        ({ content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' } as ScriptedTurn);
      scriptState.idx++;
      return turn;
    }
  }
  return { ClaudeApiService, CLAUDE_API_TIMEOUT_MS: 120_000 };
});

import { initDb, closeDb, getDb } from '../../db/index.js';
import { JobService } from '../../services/JobService.js';
import { WorkflowService } from '../../workflow/service.js';
import { ChannelService } from '../../services/ChannelService.js';
import { AgentService } from '../../services/AgentService.js';
import { ServerSettingsService } from '../../services/ServerSettingsService.js';
import { ChatChannelService } from '../../services/ChatChannelService.js';
import { AgentEntityService } from '../../services/AgentEntityService.js';
import { ServerEventBus } from '../../events/ServerEventBus.js';
import { PendingApprovalStore } from '../../workflow/destructiveOpApproval.js';
import { AgentConversationService } from '../../services/AgentConversationService.js';
import type { AgentConversationServiceDeps } from '../../services/AgentConversationService.js';
import { routeJobKickoff } from '../../workflow/jobKickoff.js';
import type { WorkflowDefinition } from '@runhq/server-protocol';

const SERVER_ID = 'srv_test';

let db: ReturnType<typeof getDb>;
let jobService: JobService;
let workflowSvc: WorkflowService;
let channelService: ChannelService;
let agentService: AgentService;
let serverSettingsService: ServerSettingsService;
let chatChannelService: ChatChannelService;
let agentEntityService: AgentEntityService;
let eventBus: ServerEventBus;
let approvalStore: PendingApprovalStore;
let acs: AgentConversationService;

function resetScript(turns: ScriptedTurn[]): void {
  scriptState.turns = turns;
  scriptState.idx = 0;
  scriptState.calls = [];
}

function makeQuickTaskJob(): { jobId: string; channelId: string } {
  const job = jobService.create({ projectId: 'proj_test' } as never, SERVER_ID);
  const ch = channelService.createFromAgentInput(
    { serverId: SERVER_ID, name: `job-${job.id.slice(-6)}`, runtime: 'peonbot' } as never,
    undefined,
    { startupTools: ['terminal'] },
  );
  jobService.setChannelId(job.id, ch.id);
  workflowSvc.forkForJob(job.id, null);
  return { jobId: job.id, channelId: ch.id };
}

async function kickoff(jobId: string, channelId: string, objective: string) {
  return routeJobKickoff({
    jobId,
    agentEntityId: undefined,
    projectId: 'proj_test',
    channelId,
    objective,
    userId: 'user_admin',
    userName: 'Admin',
    workflowSvc,
    agentConversationService: acs,
    triggerRouter: {
      fireJobStarted: vi.fn().mockResolvedValue('wfrun_js'),
      fireManual: vi.fn().mockResolvedValue('wfrun_m'),
    } as never,
    jobService,
    serverId: SERVER_ID,
    eventBus,
  });
}

async function waitForGraph(
  jobId: string,
  predicate: (d: WorkflowDefinition) => boolean,
  maxPolls = 240,
): Promise<WorkflowDefinition> {
  for (let i = 0; i < maxPolls; i++) {
    const def = workflowSvc.getJobWorkflow(jobId)?.definition;
    if (def && predicate(def)) return def;
    await new Promise((r) => setTimeout(r, 25));
  }
  return workflowSvc.getJobWorkflow(jobId)?.definition ?? { nodes: [], edges: [] };
}

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
  db = getDb();

  jobService = new JobService(db);
  workflowSvc = new WorkflowService(db);
  channelService = new ChannelService(db);
  agentService = new AgentService(db, channelService);
  serverSettingsService = new ServerSettingsService(db);
  chatChannelService = new ChatChannelService(db);
  agentEntityService = new AgentEntityService(db, workflowSvc);
  eventBus = new ServerEventBus();
  approvalStore = new PendingApprovalStore();

  const acsDeps = {
    apiUrl: 'https://proxy.example',
    config: { workflowsServiceAuthToken: 'svc-token', serverId: SERVER_ID, dataDir: '/tmp' },
    agentService,
    serverSettingsService,
    agentEntityService,
    workflowService: workflowSvc,
    chatChannelService,
    channelService,
    jobService,
    eventBus,
    approvalStore,
  } as unknown as AgentConversationServiceDeps;
  acs = new AgentConversationService(acsDeps);
});

afterEach(() => {
  closeDb();
  vi.restoreAllMocks();
});

interface Captured {
  ts: number;
  type: string;
  agentId: string;
  payload: unknown;
}

describe('design-loop event visibility (runtime evidence)', () => {
  it('captures every agent:* event fired during a real job-scoped design run', async () => {
    const events: Captured[] = [];
    const start = Date.now();
    const cap = (type: string) => (...args: unknown[]) => {
      events.push({
        ts: Date.now() - start,
        type,
        agentId: typeof args[0] === 'string' ? args[0] : '<non-string>',
        payload: args.slice(1),
      });
    };

    // Every event server.ts has a WS broadcast for.
    eventBus.on('agent:chunk',         cap('agent:chunk') as never);
    eventBus.on('agent:thinking',      cap('agent:thinking') as never);
    eventBus.on('agent:response',      cap('agent:response') as never);
    eventBus.on('agent:message',       cap('agent:message') as never);
    eventBus.on('agent:tool-start',    cap('agent:tool-start') as never);
    eventBus.on('agent:tool-end',      cap('agent:tool-end') as never);
    eventBus.on('agent:state-change',  cap('agent:state-change') as never);
    eventBus.on('agent:server-tool',   cap('agent:server-tool') as never);
    eventBus.on('agent:error',         cap('agent:error') as never);

    const { jobId, channelId } = makeQuickTaskJob();
    const seedDef = workflowSvc.getJobWorkflow(jobId)!.definition;
    const seedTriggerId = seedDef.nodes.find(
      (n) => n.type === 'trigger' && (n.data as { kind?: unknown } | undefined)?.kind === 'job-started',
    )!.id;

    // Smallest realistic 2-turn design run: text + modify_workflow, then end.
    resetScript([
      {
        content: [
          { type: 'text', text: 'Building the pipeline now.' },
          {
            type: 'tool_use',
            id: 'tu_1',
            name: 'modify_workflow',
            input: {
              ops: [
                { kind: 'add_node', localRef: '@gen', node: { type: 'chat', data: { instructions: 'Write a post.' } } },
                { kind: 'add_node', localRef: '@end', node: { type: 'end', data: {} } },
                { kind: 'add_edge', edge: { source: seedTriggerId, target: '@gen' } },
                { kind: 'add_edge', edge: { source: '@gen', target: '@end' } },
              ],
              reason: 'Build a minimal pipeline.',
            },
          },
        ],
        stop_reason: 'tool_use',
      },
      {
        content: [{ type: 'text', text: 'Built the pipeline.' }],
        stop_reason: 'end_turn',
      },
    ]);

    const r = await kickoff(jobId, channelId, 'make daily blog posts');
    expect(r.routedToDesign).toBe(true);

    // Wait for the design loop to apply the batch and the second turn to land.
    await waitForGraph(jobId, (d) => d.nodes.some((n) => n.type === 'chat'));
    // Give the run a moment to fully drain (final assistant message, state).
    await new Promise((res) => setTimeout(res, 200));

    // ----- Evidence dump -----
    const byType = new Map<string, number>();
    for (const e of events) byType.set(e.type, (byType.get(e.type) ?? 0) + 1);

    // eslint-disable-next-line no-console
    console.log(
      '\n========== design-loop bus events (runtime) ==========\n' +
        `channelId (the bus key the chat panel subscribes to): ${channelId}\n` +
        `counts: ${JSON.stringify(Object.fromEntries(byType), null, 2)}\n` +
        `timeline:\n${events.map((e) => `  +${e.ts}ms  ${e.type.padEnd(22)}  agentId=${e.agentId.slice(0, 12)}…  payload=${JSON.stringify(e.payload).slice(0, 200)}`).join('\n')}\n` +
        '======================================================\n',
    );

    // The chat panel's live-progress UX requires ALL of these bus events to
    // fire for the channel id the panel subscribes to. Missing any one of
    // them is the "BOOM-all-at-once" silent-chat bug:
    //   - state-change running → drives the "Agent is thinking…" badge
    //   - tool-start / tool-end → drive the live tool card
    //   - response / chunk      → drive the streamed assistant display
    //   - chunk                 → drives the "Agent is thinking…" indicator
    //                             (NOT a bubble — purely an indicator event)
    //   - message               → persists AND broadcasts the assistant bubble
    //                             (chatPoster → ChannelService.deliver →
    //                              agent:message, the authoritative bubble)
    //
    // This list used to also require `agent:response`. That was
    // wrong: when chatPoster is wired (every design-loop surface), the
    // assistant text already arrives via `agent:message`. Emitting it
    // ALSO as `agent:response` made the client (useAgentStore.onMessage
    // AND useAgentStore.onResponse both append) render the same bubble
    // twice. Removed from the required list and asserted-absent below.
    //
    // (thinking fires only when Claude's output includes a thinking
    // block; not asserted as required because not every turn emits one.)
    const required: Array<keyof typeof Object | string> = [
      'agent:state-change',
      'agent:tool-start',
      'agent:tool-end',
      'agent:chunk',
      'agent:message',
    ];
    for (const t of required) {
      expect(
        (byType.get(t as string) ?? 0),
        `expected at least one '${t}' event on channel ${channelId} during the design run; ` +
          `instead got: ${JSON.stringify(Object.fromEntries(byType))}`,
      ).toBeGreaterThan(0);
    }

    // ---- NO DOUBLE BUBBLES -----
    // The chatPoster path (text.delta → safePost → ChannelService.deliver
    // → agent:message) is the authoritative assistant-bubble broadcast.
    // No other event on the bus may carry the same assistant text, or the
    // chat panel renders it twice (agentStore.onResponse appends; comment
    // in client/src/stores/agentStore.ts: "server should not send
    // duplicates. If duplicates appear, fix at the source (server), not
    // here.").
    //
    // Extract the assistant text from every event class that could deliver
    // a bubble and assert each text appears in at most one event class.
    const assistantTexts = (() => {
      type Bubble = { source: string; text: string };
      const bubbles: Bubble[] = [];
      for (const e of events) {
        if (e.type === 'agent:message') {
          // payload: [{ role, content, ... }]
          const m = (e.payload as [{ role?: string; content?: string }])[0];
          if (m?.role === 'assistant' && typeof m.content === 'string') {
            bubbles.push({ source: e.type, text: m.content });
          }
        } else if (e.type === 'agent:response' || e.type === 'agent:thinking') {
          // payload: [text, ...costFields]
          const text = (e.payload as [unknown])[0];
          if (typeof text === 'string') {
            bubbles.push({ source: e.type, text });
          }
        }
      }
      return bubbles;
    })();

    const dupTexts = (() => {
      const seenSources = new Map<string, Set<string>>();
      for (const b of assistantTexts) {
        const sources = seenSources.get(b.text) ?? new Set();
        sources.add(b.source);
        seenSources.set(b.text, sources);
      }
      return [...seenSources.entries()]
        .filter(([_, sources]) => sources.size > 1)
        .map(([text, sources]) => ({ text: text.slice(0, 80), sources: [...sources] }));
    })();

    expect(
      dupTexts,
      `assistant text broadcast on multiple event classes — the chat panel will render duplicates. ` +
        `dup texts:\n${JSON.stringify(dupTexts, null, 2)}\n` +
        `full bubble list:\n${JSON.stringify(assistantTexts, null, 2)}`,
    ).toEqual([]);

    // Every emitted event must carry the SAME channel id the chat panel
    // subscribes to — the bus key. If any of these came through on a
    // different id (e.g. opts.agent.id), the panel wouldn't render them.
    const wrongId = events.filter(
      (e) => e.agentId !== channelId && e.type !== 'agent:state-change',
    );
    // Note: state-change emits include the activityMonitor's downstream
    // handler signature where agentId is the bus key. All of our emits use
    // broadcastAgentId === channelId, so wrongId should be empty.
    expect(
      wrongId,
      `all bridged events must use channelId=${channelId}; rogue events:\n` +
        wrongId.map((e) => `  ${e.type} on ${e.agentId}`).join('\n'),
    ).toEqual([]);
  });
});
