/**
 * Integration harness for the Operator subsystem's M8 cooperation primitives.
 *
 * Boots a fully-wired {@link OperatorService} backed by an in-memory SQLite
 * DB (so all M5-M8 schemas migrate via {@link initDb}'s normal startup path),
 * a real {@link ChannelService}, real {@link OperatorQuestionService} /
 * {@link OperatorPlanService} / {@link ActiveGoalService} /
 * {@link OperatorMemoryService}, a real {@link OperatorToolRegistry} carrying
 * the read-only + graph-mutation + cooperation tool catalogs, and the
 * production {@link createOperatorRoutes} Hono app. The Anthropic SDK client
 * is the only seam that is mocked — the harness exposes a {@link FakeAnthropic}
 * with `queueResponses(...)` so tests can shape the model's reply sequence
 * deterministically.
 *
 * The harness is the shared fixture for Task 21 (`ask_user` full cycle), and
 * Tasks 22 and 23 will reuse it. Keep service wiring in lockstep with
 * `server.ts` so a regression that breaks production wiring also breaks the
 * harness — if the two drift, integration tests will give a false-positive
 * green that production cannot deliver.
 */
import { eq } from 'drizzle-orm';
import type { Anthropic } from '@anthropic-ai/sdk';
import { Hono } from 'hono';
import { ids } from '@runhq/server-shared';
import { initDb, getDb, closeDb, type DrizzleDb } from '../../db/index.js';
import {
  agentEntities,
  agentWorkflows,
  chatChannels,
  operatorTurns,
  operatorUserQuestions,
  type OperatorTurnRow,
} from '../../db/schema.js';
import { ChannelService } from '../../services/ChannelService.js';
import { ServerEventBus } from '../../events/ServerEventBus.js';
import { WorkflowService } from '../../workflow/service.js';
import { WorkflowRunService } from '../../workflow/runService.js';
import { WorkflowRunEventsStore } from '../../workflow/runEventsStore.js';
import { WorkflowPatchService } from '../../workflow/patchService.js';
import { WorkflowAuditLogService } from '../../workflow/auditLog.js';
import { OperatorService } from '../OperatorService.js';
import { OperatorAgentService } from '../OperatorAgentService.js';
import { OperatorPhaseMachine } from '../OperatorPhaseMachine.js';
import { OperatorContextBuilder } from '../OperatorContextBuilder.js';
import { OperatorToolRegistry } from '../OperatorToolRegistry.js';
import { OperatorApprovalService } from '../approvalService.js';
import { OperatorQuestionService } from '../OperatorQuestionService.js';
import { OperatorPlanService } from '../OperatorPlanService.js';
import { OperatorMemoryService } from '../OperatorMemoryService.js';
import { createOperatorMemorySummarizer } from '../OperatorMemorySummarizer.js';
import { ActiveGoalService } from '../ActiveGoalService.js';
import {
  READ_ONLY_TOOLS,
  GRAPH_MUTATION_TOOLS,
  COOPERATION_TOOLS,
  type OperatorServices,
} from '../tools/index.js';
import type { OperatorTurnAccessor } from '../tools/ToolDefinition.js';
import { createOperatorRoutes } from '../../http/routes/operator.js';
import type { Config } from '../../config.js';
import type { RoleService } from '../../services/RoleService.js';
import type { Variables } from '../../http/routes/deps.js';

const TEST_SERVER_ID = 'srv_integration';

/**
 * Shape consumed by {@link FakeAnthropic.queueResponses} — a high-level
 * description of one model round in terms of stop_reason + content blocks,
 * mirroring the surface real test authors will reason about. The harness
 * lowers it onto the SDK's `(stream events, finalMessage)` shape internally.
 */
export interface QueuedResponse {
  stop_reason: Anthropic.Message['stop_reason'];
  content: Anthropic.ContentBlock[];
  /**
   * Optional usage override. Defaults to small non-zero values so token
   * accounting on the turn row remains nonzero in tests.
   */
  usage?: Partial<Anthropic.Usage>;
}

interface CapturedCall {
  params: Anthropic.MessageStreamParams;
  signal?: AbortSignal;
}

/**
 * Anthropic SDK shim used in integration tests. Implements just the surface
 * {@link OperatorService.runStreamingLoop} touches: `messages.stream(params,
 * { signal })` returning an async-iterable handle whose `finalMessage()`
 * resolves to a fully-shaped {@link Anthropic.Message}.
 *
 * Queued responses are consumed FIFO — one per `stream()` call — and the
 * harness errors loudly when the model demands more rounds than the test
 * scripted. {@link queueResponses} can be called repeatedly to extend the
 * queue mid-test (e.g. between `startTurn` and `resumeTurn`).
 */
export class FakeAnthropic {
  private readonly queue: QueuedResponse[] = [];
  /**
   * Queue of summary-tool responses for the {@link createOperatorMemorySummarizer}
   * code path (`messages.create` with `tool_choice: { type: 'tool', name:
   * 'summarize_history' }`). Each `summarizerResponse(text)` push adds one
   * pre-shaped reply; the harness's `messages.create` shim consumes them FIFO
   * and surfaces a clear error if the production summarizer asks for more
   * than the test scripted.
   */
  private readonly summarizerQueue: string[] = [];
  readonly calls: CapturedCall[] = [];

  queueResponses(...responses: QueuedResponse[]): void {
    for (const r of responses) this.queue.push(r);
  }

  /**
   * Queue a single summarizer response. The production
   * {@link createOperatorMemorySummarizer} forces a `summarize_history`
   * tool call; we emit a matching `Message` with one `tool_use` block whose
   * `summaryText` input is `text`. Push once per expected compaction.
   */
  summarizerResponse(text: string): void {
    this.summarizerQueue.push(text);
  }

  /**
   * Convenience alias for the captured call array. Reads better at test
   * sites that talk about "the second Anthropic call" vs. "the second
   * stream call" — the two are synonymous here since `messages.create`
   * (used by the summarizer) is captured separately in
   * {@link summarizerCalls}.
   */
  get allCalls(): readonly CapturedCall[] {
    return this.calls;
  }

  /**
   * Read the most recent stream params, throwing if none exist. Tests use
   * this to assert on the system prompt of the latest turn without having
   * to remember the call index.
   */
  get lastCallInput(): Anthropic.MessageStreamParams {
    if (this.calls.length === 0) {
      throw new Error('FakeAnthropic.lastCallInput: no stream calls observed yet');
    }
    return this.calls[this.calls.length - 1].params;
  }

  asAnthropic(): Anthropic {
    const messages = {
      stream: (
        params: Anthropic.MessageStreamParams,
        options?: { signal?: AbortSignal },
      ) => {
        this.calls.push({ params, signal: options?.signal });
        const r = this.queue.shift();
        if (!r) {
          throw new Error(
            `FakeAnthropic: no queued response (after ${this.calls.length} calls)`,
          );
        }
        // Substitute `__PLAN__` / `__STEP_N__` placeholders inside any
        // tool_use input blocks against the ids surfaced by prior
        // tool_result content in `params.messages`. This lets a test queue
        // an `update_plan_step` response before knowing the real planId
        // (which is generated by the service when `set_plan` is dispatched).
        const substituted = substitutePlaceholders(r, params.messages);
        const finalMessage = makeFinalMessage(substituted);
        // For each text/thinking block, emit a single matching content_block_delta
        // event so downstream code that watches the stream sees real bytes
        // before finalMessage() resolves.
        const events: Anthropic.RawMessageStreamEvent[] = [];
        let index = 0;
        for (const block of substituted.content) {
          if (block.type === 'text') {
            events.push({
              type: 'content_block_delta',
              index,
              delta: {
                type: 'text_delta',
                text: block.text,
              } as Anthropic.RawContentBlockDelta,
            });
          } else if (block.type === 'thinking') {
            events.push({
              type: 'content_block_delta',
              index,
              delta: {
                type: 'thinking_delta',
                thinking: block.thinking,
              } as Anthropic.RawContentBlockDelta,
            });
          }
          index++;
        }
        let yielded = false;
        const iterable: AsyncIterable<Anthropic.RawMessageStreamEvent> = {
          [Symbol.asyncIterator]: () => {
            let i = 0;
            return {
              next: async () => {
                if (i < events.length) {
                  return { value: events[i++], done: false };
                }
                yielded = true;
                return { value: undefined as never, done: true };
              },
            };
          },
        };
        return Object.assign(iterable, {
          finalMessage: async () => {
            // Drain the iterable if no consumer has — keeps token-counter
            // and abort-signal accounting consistent with the real SDK.
            if (!yielded) {
              for await (const _ev of iterable) {
                void _ev;
              }
            }
            return finalMessage;
          },
        });
      },
      // OperatorMemoryService's production summarizer
      // ({@link createOperatorMemorySummarizer}) calls `messages.create`
      // with `tool_choice: { type: 'tool', name: 'summarize_history' }` and
      // reads the resulting `tool_use.input.summaryText`. To exercise the
      // real summarizer end-to-end while keeping the test deterministic, we
      // emit a single `tool_use` block whose `summaryText` is the next text
      // popped off {@link summarizerQueue}. Tests must call
      // `summarizerResponse(text)` once per expected compaction; an
      // unscripted call surfaces with a clear error rather than a confusing
      // undefined-read deep inside the summarizer.
      create: async (params: Anthropic.MessageCreateParamsNonStreaming) => {
        const text = this.summarizerQueue.shift();
        if (text === undefined) {
          throw new Error(
            'FakeAnthropic.messages.create: no summarizer response queued — ' +
              'call summarizerResponse(text) before triggering compaction',
          );
        }
        const toolName =
          typeof params.tool_choice === 'object' &&
          params.tool_choice !== null &&
          'name' in params.tool_choice
            ? (params.tool_choice as { name: string }).name
            : 'summarize_history';
        const message: Anthropic.Message = {
          id: 'msg_' + Math.random().toString(36).slice(2, 8),
          type: 'message',
          role: 'assistant',
          model: params.model,
          stop_reason: 'tool_use',
          stop_sequence: null,
          container: null,
          context_management: null,
          content: [
            {
              type: 'tool_use',
              id: 'tu_summary_' + Math.random().toString(36).slice(2, 6),
              name: toolName,
              input: { summaryText: text },
            } as Anthropic.ToolUseBlock,
          ],
          usage: {
            input_tokens: 50,
            output_tokens: 20,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            service_tier: null,
            server_tool_use: null,
          },
        } as unknown as Anthropic.Message;
        return message;
      },
    } as unknown as Anthropic['messages'];
    return { messages } as Anthropic;
  }
}

/**
 * Walk a queued response's content blocks and, for every `tool_use`'s
 * `input` object (recursively), replace `__PLAN__` with the most recent
 * planId observed in prior `tool_result` content and `__STEP_N__` with the
 * Nth stepId from the same result. The harness uses this so a test can
 * queue all four model rounds of a `set_plan` + `update_plan_step`
 * round-trip up front, without needing to learn the service-generated ids.
 *
 * The substitution is read-only with respect to the queued response — we
 * deep-clone before mutating so the queued template stays reusable. A
 * malformed prior `tool_result` (non-JSON, or missing `planId`/`stepIds`)
 * just leaves the placeholders intact; the downstream tool dispatcher will
 * reject them with `plan_not_in_turn` and the test will surface that
 * mismatch loudly.
 */
function substitutePlaceholders(
  response: QueuedResponse,
  priorMessages: Anthropic.MessageParam[],
): QueuedResponse {
  const ctx = collectPlanContextFromMessages(priorMessages);
  if (!ctx) return response;
  const clonedContent = response.content.map((block) => {
    if (block.type !== 'tool_use') return block;
    return {
      ...block,
      input: substituteInValue(block.input, ctx),
    } as Anthropic.ToolUseBlock;
  });
  return { ...response, content: clonedContent };
}

interface PlanContext {
  planId: string;
  stepIds: string[];
}

/**
 * Scan `messages` (which is the running Anthropic transcript) for the
 * most recent `tool_result` whose body parses to a `set_plan`-shaped
 * payload (`{ ok: true, result: { planId, stepIds: [...] } }`). Returns
 * `null` when no such block exists yet (e.g. before round 1 has emitted
 * `set_plan`).
 */
function collectPlanContextFromMessages(
  messages: Anthropic.MessageParam[],
): PlanContext | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'user' || typeof m.content === 'string') continue;
    for (const block of m.content) {
      if (block.type !== 'tool_result') continue;
      const body = block.content;
      const text =
        typeof body === 'string'
          ? body
          : Array.isArray(body)
            ? body
                .map((b) => (b.type === 'text' ? b.text : ''))
                .join('')
            : '';
      if (!text) continue;
      try {
        const parsed = JSON.parse(text) as {
          ok?: boolean;
          result?: { planId?: unknown; stepIds?: unknown };
        };
        const planId = parsed.result?.planId;
        const stepIds = parsed.result?.stepIds;
        if (
          parsed.ok === true &&
          typeof planId === 'string' &&
          Array.isArray(stepIds) &&
          stepIds.every((s): s is string => typeof s === 'string')
        ) {
          return { planId, stepIds };
        }
      } catch {
        // not the payload we're looking for; keep scanning
      }
    }
  }
  return null;
}

function substituteInValue(value: unknown, ctx: PlanContext): unknown {
  if (typeof value === 'string') {
    if (value === '__PLAN__') return ctx.planId;
    const stepMatch = value.match(/^__STEP_(\d+)__$/);
    if (stepMatch) {
      const idx = Number(stepMatch[1]);
      return ctx.stepIds[idx] ?? value;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((v) => substituteInValue(v, ctx));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = substituteInValue(v, ctx);
    }
    return out;
  }
  return value;
}

function makeFinalMessage(r: QueuedResponse): Anthropic.Message {
  return {
    id: 'msg_' + Math.random().toString(36).slice(2, 8),
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-4-7',
    stop_reason: r.stop_reason,
    stop_sequence: null,
    container: null,
    context_management: null,
    content: r.content,
    usage: {
      input_tokens: 100,
      output_tokens: 40,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      service_tier: null,
      server_tool_use: null,
      ...r.usage,
    },
  } as unknown as Anthropic.Message;
}

export interface IntegrationFetchInit {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface IntegrationFetchResponse {
  status: number;
  body: unknown;
}

/**
 * Public surface of the harness — every accessor a test might want to
 * exercise. Service references are deliberately the same instances wired
 * into the OperatorService, so a test reading the turn row via
 * `harness.turns.getById(id)` sees the same persisted state the operator
 * loop is mutating.
 */
export interface IntegrationHarness {
  readonly db: DrizzleDb;
  readonly operator: OperatorService;
  readonly channelService: ChannelService;
  readonly questions: OperatorQuestionService;
  readonly plans: OperatorPlanService;
  readonly memory: OperatorMemoryService;
  readonly activeGoals: ActiveGoalService;
  readonly anthropic: FakeAnthropic;
  readonly eventBus: ServerEventBus;
  readonly turns: {
    /**
     * Read the turn row by id. Returns `undefined` when no row exists —
     * tests can `!`-bang if they have just scheduled a turn that should
     * exist.
     */
    getById: (turnId: string) => OperatorTurnRow | undefined;
  };
  readonly questionsView: {
    /**
     * Convenience view over `operator_user_questions` — the production
     * `OperatorQuestionService` doesn't expose a list-by-channel surface
     * because production code paths look questions up by id or by
     * turn id, but the integration test asserts on "the channel's
     * pending question" which is most ergonomic via direct DB read.
     */
    listByChannel: (
      channelId: string,
    ) => Array<{ id: string; question: string; status: string }>;
  };

  /**
   * Drive an in-memory HTTP request against the production operator routes.
   * `body` is JSON-stringified when present and `content-type:
   * application/json` is set automatically. Response body is JSON-parsed
   * when the response is JSON; otherwise returned as text.
   */
  fetch: (path: string, init?: IntegrationFetchInit) => Promise<IntegrationFetchResponse>;

  /**
   * Poll `predicate()` every 10ms until it returns truthy, or throw after
   * `timeoutMs` (default 5000). Exists because resume / completion is
   * fire-and-forget from the HTTP layer; the harness can't synchronously
   * await it.
   */
  until: (predicate: () => boolean, timeoutMs?: number) => Promise<void>;

  /**
   * Seed a brand-new chat channel + agent entity + bound workflow. Returns
   * the channelId (which doubles as agentId in this codebase). Tests call
   * this before `startTurn` to set up the routable surface.
   */
  seedChannel: (opts?: { name?: string }) => string;

  /**
   * Tear down the in-memory DB. Call from `afterEach`.
   */
  teardown: () => void;
}

/**
 * Hono `Variables` injector that sets a fixed userId so the production
 * permission helpers resolve to `'none'` auth-mode (no real role check).
 */
function authVarsMiddleware(userId: string) {
  return async (
    c: { set: (k: keyof Variables, v: string | boolean | null) => void },
    next: () => Promise<void>,
  ) => {
    c.set('userId', userId);
    c.set('userName', 'Integration User');
    c.set('userEmail', null);
    c.set('isOwner', false);
    await next();
  };
}

function makeTestConfig(): Config {
  return {
    port: 3001,
    host: '0.0.0.0',
    serverId: TEST_SERVER_ID,
    serverName: 'Integration',
    authMode: 'none',
    staticToken: null,
    cloudApiUrl: null,
    serverToken: null,
    serverSessionPublicKey: null,
    databasePath: ':memory:',
    dataDir: './data',
    apiUrl: null,
    anthropicApiKey: null,
    publicUrl: null,
    previewDomain: null,
    clientUrl: null,
    previewWidgetJsUrl: null,
    version: '0.1.0',
    flags: { WORKFLOWS_V1: true },
    workflowsServiceAuthToken: null,
    workflowSecretsAllowlist: [],
  };
}

function makeAllowAllRoleService(): RoleService {
  // authMode='none' short-circuits every permission helper before reaching
  // the RoleService, but createOperatorRoutes still asks for one. Make every
  // method a noop returning permissive defaults so any direct call still
  // resolves cleanly.
  const yes = () => true;
  return {
    resolveAgentPermissions: () => ({ interact_agent: true, administrator: true }),
    hasAgentPermission: yes,
    hasServerPermission: yes,
    hasPermission: yes,
    listRoles: () => [],
    getAllUserRoleAssignments: () => [],
    filterVisibleAgents: (_s: unknown, _u: unknown, agents: unknown) => agents,
    filterVisibleChannels: (_s: unknown, _u: unknown, channels: unknown) => channels,
    filterVisibleUnifiedChannels: (_s: unknown, _u: unknown, channels: unknown) => channels,
    computeAdminSet: () => new Set(),
    setAdminChangeListener: () => {},
    getEveryoneRole: () => null,
    getUserRoles: () => [],
  } as unknown as RoleService;
}

/**
 * Construct the harness. The caller is responsible for `teardown()` (the
 * caller's `afterEach` block usually). The harness owns the in-memory DB so
 * that `getDb()` inside production services resolves to the same handle.
 */
export async function createIntegrationHarness(): Promise<IntegrationHarness> {
  // Cold-boot a fresh in-memory DB (initDb runs migrations on creation).
  closeDb();
  initDb({ path: ':memory:' });
  const db = getDb();

  const channelService = new ChannelService(db);
  const workflowService = new WorkflowService(db);
  const runService = new WorkflowRunService(db);
  const runEventsStore = new WorkflowRunEventsStore(db);
  const eventBus = new ServerEventBus();

  const operatorAgentService = new OperatorAgentService({ db, ids });
  const phaseMachine = new OperatorPhaseMachine({ db, channelService });
  const activeGoalService = new ActiveGoalService(db);

  // M6 surfaces.
  const patchService = new WorkflowPatchService(db, workflowService);
  const auditLogService = new WorkflowAuditLogService(db);
  const approvalService = new OperatorApprovalService(db);

  // M8 surfaces. Order matters: memoryService must be constructed *before*
  // contextBuilder so the latter can read `getLatestSummary` through the
  // `channelSummary` reader (D14). This mirrors the production wiring in
  // `server.ts`.
  const fakeAnthropic = new FakeAnthropic();
  const questionService = new OperatorQuestionService(db, channelService);
  const planService = new OperatorPlanService(db, channelService);
  const memoryService = new OperatorMemoryService(
    db,
    channelService,
    // Real production summarizer wired against the FakeAnthropic shim.
    // Tests script the summary text via `fakeAnthropic.summarizerResponse(...)`;
    // an unscripted compaction throws inside `messages.create`, so tests
    // that don't expect compaction stay safe.
    createOperatorMemorySummarizer(fakeAnthropic.asAnthropic()),
    eventBus,
    { contextWindow: () => 200_000 },
    (text: string) => Math.ceil(text.length / 4),
  );
  const contextBuilder = new OperatorContextBuilder({
    workflowService,
    workflowRunService: runService,
    runEventsStore,
    activeGoalService,
    // M8 D14: feeds the `<channel_summary>` block in the dynamic system
    // header. Reads through `OperatorMemoryService.getLatestSummary`, so
    // any summary persisted by a prior `maybeCompact` call shows up on the
    // next turn's payload.
    channelSummary: memoryService,
  });

  // Lightweight turn-row accessor — same shape as the production wiring.
  const turnAccessor: OperatorTurnAccessor = {
    get(turnId: string) {
      const row = db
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
    update(turnId: string, patch: { planId?: string; planMessageId?: string }) {
      const set: Record<string, unknown> = {};
      if (patch.planId !== undefined) set.planId = patch.planId;
      if (patch.planMessageId !== undefined) set.planMessageId = patch.planMessageId;
      if (Object.keys(set).length === 0) return;
      db.update(operatorTurns)
        .set(set)
        .where(eq(operatorTurns.id, turnId))
        .run();
    },
  };

  // requestApprovalCard — same shape as production wiring; not exercised by
  // the M8 ask_user test but must exist for graph_revert / propose_graph_patch
  // to remain instantiable.
  const requestApprovalCard = async (input: {
    channelId: string;
    approvalId: string;
    diffSummary: string;
    expiresAt: number;
  }): Promise<{ cardMessageId: string }> => {
    const msg = channelService.addConversationMessage(
      input.channelId,
      'system',
      `Approval requested: ${input.diffSummary}`,
      {
        operatorApprovalCard: {
          approvalId: input.approvalId,
          diffSummary: input.diffSummary,
          expiresAt: input.expiresAt,
        },
      } as unknown as Record<string, unknown>,
    );
    return { cardMessageId: msg.id };
  };

  const operatorTools: OperatorServices = {
    workflowService,
    workflowRunService: runService,
    runEventsStore,
    channelService,
    // graph_inspect / graph_validate / cooperation tools don't use jobService;
    // run_history / run_inspect do, but the test scenario doesn't reach them.
    // Pass a typed throwing proxy so any unexpected reliance is loud.
    jobService: new Proxy({} as never, {
      get(_t, prop) {
        throw new Error(`integration harness: jobService.${String(prop)} unavailable`);
      },
    }),
    patchService,
    approvalService,
    auditLogService,
    requestApprovalCard,
    activeGoals: activeGoalService,
    emitActiveGoalChanged: (payload) => {
      eventBus.emit('agent:active_goal', payload);
    },
    questions: questionService,
    plans: planService,
    turns: turnAccessor,
    hasChannelPermission: () => null,
  };
  const toolRegistry = new OperatorToolRegistry(operatorTools);
  for (const t of READ_ONLY_TOOLS) toolRegistry.register(t);
  for (const t of GRAPH_MUTATION_TOOLS) toolRegistry.register(t);
  for (const t of COOPERATION_TOOLS) toolRegistry.register(t);

  const operatorService = new OperatorService({
    db,
    operatorAgents: operatorAgentService,
    phaseMachine,
    contextBuilder,
    toolRegistry,
    channelService,
    channelPermission: () => null,
    workflowService,
    anthropic: fakeAnthropic.asAnthropic(),
    approvalService,
    patchService,
    questionService,
    memory: memoryService,
    clock: () => Date.now(),
  });

  // HTTP app — production Hono routes mounted with the same operator
  // wiring. authMode='none' makes the permission middleware a no-op so the
  // harness's fake authVars middleware just supplies a userId for audit
  // fields.
  const config = makeTestConfig();
  const roleService = makeAllowAllRoleService();
  const app = new Hono<{ Variables: Variables }>();
  app.use('*', authVarsMiddleware('user_integration'));
  app.route(
    '',
    createOperatorRoutes({
      config,
      roleService,
      approvalService,
      operatorService,
      activeGoalService,
      questionService,
      memory: memoryService,
    }),
  );

  function seedChannel(opts?: { name?: string }): string {
    const channelId = ids.chatChannel();
    const now = Date.now();
    db.insert(chatChannels)
      .values({
        id: channelId,
        serverId: TEST_SERVER_ID,
        type: 'chat',
        name: opts?.name ?? 'Integration Channel',
        createdAt: new Date(now),
      })
      .run();
    db.insert(agentEntities)
      .values({
        id: channelId,
        serverId: TEST_SERVER_ID,
        name: 'Integration Agent',
        runtime: 'peonbot',
        autoStartTasks: true,
        undeletable: false,
        sortOrder: 0,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const workflowId = ids.workflow();
    db.insert(agentWorkflows)
      .values({
        id: workflowId,
        agentId: channelId,
        version: 1,
        definition: JSON.stringify({
          nodes: [
            {
              id: 'trigger_a',
              type: 'trigger',
              position: { x: 0, y: 0 },
              data: { kind: 'job-started' },
            },
          ],
          edges: [],
        }),
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return channelId;
  }

  async function fetchFn(
    path: string,
    init: IntegrationFetchInit = {},
  ): Promise<IntegrationFetchResponse> {
    const method = init.method ?? 'GET';
    const headers: Record<string, string> = { ...(init.headers ?? {}) };
    let body: BodyInit | undefined;
    if (init.body !== undefined) {
      body = JSON.stringify(init.body);
      headers['content-type'] = headers['content-type'] ?? 'application/json';
    }
    const res = await app.request(path, { method, headers, body });
    const contentType = res.headers.get('content-type') ?? '';
    const parsedBody = contentType.includes('application/json')
      ? await res.json()
      : await res.text();
    return { status: res.status, body: parsedBody };
  }

  async function until(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`harness.until: predicate did not become truthy within ${timeoutMs}ms`);
  }

  return {
    db,
    operator: operatorService,
    channelService,
    questions: questionService,
    plans: planService,
    memory: memoryService,
    activeGoals: activeGoalService,
    anthropic: fakeAnthropic,
    eventBus,
    turns: {
      getById(turnId) {
        return db
          .select()
          .from(operatorTurns)
          .where(eq(operatorTurns.id, turnId))
          .all()[0];
      },
    },
    questionsView: {
      listByChannel(channelId) {
        return db
          .select({
            id: operatorUserQuestions.id,
            question: operatorUserQuestions.question,
            status: operatorUserQuestions.status,
          })
          .from(operatorUserQuestions)
          .where(eq(operatorUserQuestions.channelId, channelId))
          .all();
      },
    },
    fetch: fetchFn,
    until,
    seedChannel,
    teardown: () => {
      closeDb();
    },
  };
}
