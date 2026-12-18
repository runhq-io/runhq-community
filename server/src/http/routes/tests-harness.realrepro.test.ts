/**
 * REAL-PATH, NO-MOCK reproduction of two bugs in the job-scoped design
 * loop. Running "make daily blog posts" against a deployed server hit:
 *
 *   BUG A — (FIXED) every `modify_workflow` the design agent emitted was
 *           rejected with `{"applied":false,"rejected":"validation_error",
 *           "message":"[{... too_small ... String must contain at least 1
 *           character ..."}]` — a JSON-stringified Zod issue array from
 *           `modifyWorkflowInputSchema` — because the build-first prompt
 *           called the seed "empty", so the model emitted `update_node
 *           nodeId:""` / `add_edge source:""`. The structural fix injects
 *           the seed's REAL job-started trigger id and mandates an
 *           additive/`localRef` batch. The Bug-A test below is now a GREEN
 *           regression guard: it scripts the FAITHFUL post-fix model output
 *           (proven by 4 real-LLM runs) and asserts the real validator
 *           ACCEPTS it and a real multi-node graph builds (no normalization,
 *           no assertion/schema weakening). The original buggy behavior is
 *           covered by the live end-to-end suite + git history.
 *   BUG B — after that, an `update_node`-only `modify_workflow` triggered the
 *           real destructive-op approval gate; the user clicked Approve;
 *           immediately after, `inspect_workflow` failed with
 *           `inspect_workflow: jobId required in this call site`
 *           (ServerToolExecutor.ts:2343).
 *
 * --------------------------------------------------------------------------
 * WHY THE ESTABLISHED HARNESS MASKS BOTH BUGS (seam finding)
 * --------------------------------------------------------------------------
 * `tests-harness.suite.test.ts` and `tests-harness.test.ts` BOTH stub the
 * agent-engine boundary `startAgentRun` (`../../agent/AgentRun.js`):
 *
 *     const { startAgentRun } = vi.hoisted(() => ({ startAgentRun: vi.fn() }));
 *     vi.mock('../../agent/AgentRun.js', () => ({ startAgentRun }));
 *
 * The suite test's mock then REIMPLEMENTS the design loop: it directly calls
 * `workflowSvc.saveJobWorkflow(jobId, designed)` with a hand-written graph.
 * Consequently the REAL `ToolAgentLoop`, REAL `ServerToolExecutor`, REAL
 * `modifyWorkflowInputSchema` validation, REAL `handleModifyWorkflow`, REAL
 * `PendingApprovalStore` gate and REAL `handleInspectWorkflow` target
 * resolution NEVER run in that seam. Bugs A and B are STRUCTURALLY
 * unreachable through the established harness — it bypasses the exact layer
 * that failed.
 *
 * --------------------------------------------------------------------------
 * THE FAITHFUL SEAM USED HERE
 * --------------------------------------------------------------------------
 * This test does the opposite: it does NOT mock `startAgentRun`. It mocks
 * ONLY the Anthropic HTTP/token boundary — `ClaudeApiService`
 * (`../../services/ClaudeApiService.js`), the single class `createAgentLoop`
 * constructs to talk to the model. Its `callWithTools` is scripted to return
 * exactly the model's text / tool-call output. EVERYTHING else is the real
 * product path:
 *
 *   REAL routeJobKickoff → REAL AgentConversationService.sendJobDesignMessage
 *   → REAL startAgentRun → REAL ToolAgentLoop → REAL ServerToolExecutor
 *   → REAL handleModifyWorkflow + REAL modifyWorkflowInputSchema
 *   → REAL PendingApprovalStore + REAL POST /api/workflow-approvals/:token
 *   → REAL handleInspectWorkflow target resolution.
 *
 * The Bug-A test is a GREEN regression guard for the SHIPPED fix (it scripts
 * the faithful post-fix additive/localRef model output and asserts the real
 * validator accepts it + a real graph builds). The Bug-B tests' assertions
 * encode the CORRECT expected behavior (inspect_workflow keeps the job
 * target). All run through the real seam — no normalization, no weakening.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { WorkflowDefinition } from '@runhq/server-protocol';

// ---------------------------------------------------------------------------
// The ONLY mock: the Anthropic HTTP/token boundary. createAgentLoop does
// `new ClaudeApiService(deps.apiUrl, opts.authToken, signal)` and the real
// ToolAgentLoop calls `claude.callWithTools(...)` each turn. We replace that
// one class with a scripted stand-in; nothing else in the product path is
// touched.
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
    /** Every call's params, for assertions/debugging. */
    calls: [] as Array<{ messages: unknown }>,
  },
}));

vi.mock('../../services/ClaudeApiService.js', () => {
  class ClaudeApiService {
    constructor(
      _apiUrl: string,
      _authToken?: string,
      _signal?: AbortSignal,
    ) {}
    async callWithTools(params: { messages: unknown }): Promise<ScriptedTurn> {
      scriptState.calls.push({ messages: params.messages });
      const turn =
        scriptState.turns[scriptState.idx] ??
        // Default tail: a plain end_turn so the loop terminates instead of
        // hanging if the script under-provisions turns.
        ({ content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' } as ScriptedTurn);
      scriptState.idx++;
      return turn;
    }
  }
  return { ClaudeApiService, CLAUDE_API_TIMEOUT_MS: 120_000 };
});

import { Hono } from 'hono';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { JobService } from '../../services/JobService.js';
import { WorkflowService } from '../../workflow/service.js';
import { ChannelService } from '../../services/ChannelService.js';
import { AgentService } from '../../services/AgentService.js';
import { ServerSettingsService } from '../../services/ServerSettingsService.js';
import { ChatChannelService } from '../../services/ChatChannelService.js';
import { AgentEntityService } from '../../services/AgentEntityService.js';
import { ServerEventBus } from '../../events/ServerEventBus.js';
import { WorkflowEngine } from '../../workflow/engine.js';
import { PendingApprovalStore } from '../../workflow/destructiveOpApproval.js';
import { pinDestructiveApprovalEnabled } from '../../workflow/destructiveApprovalPolicy.testenv.js';
import { AgentConversationService } from '../../services/AgentConversationService.js';
import type { AgentConversationServiceDeps } from '../../services/AgentConversationService.js';
import { routeJobKickoff } from '../../workflow/jobKickoff.js';
import { createWorkflowApprovalRoutes } from './workflow-approval.js';
import type { Variables } from './deps.js';
import { handleModifyWorkflow } from '../../workflow/modifyWorkflowTool.js';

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
let engine: WorkflowEngine;
let approvalStore: PendingApprovalStore;
let acs: AgentConversationService;

function resetScript(turns: ScriptedTurn[]): void {
  scriptState.turns = turns;
  scriptState.idx = 0;
  scriptState.calls = [];
}

/**
 * Create a real QuickTask job + its backing ['agent'] channel + its forked
 * unbuilt-seed workflow — byte-identical to what `startHarnessJob` /
 * production `jobs.ts` do before kickoff.
 */
function makeQuickTaskJob(): { jobId: string; channelId: string } {
  const job = jobService.create({ projectId: 'proj_test' } as never, SERVER_ID);
  const ch = channelService.createFromAgentInput(
    { serverId: SERVER_ID, name: `job-${job.id.slice(-6)}`, runtime: 'peonbot' } as never,
    undefined,
    { startupTools: ['terminal'] },
  );
  jobService.setChannelId(job.id, ch.id);
  // QuickTask fork: agent-less, planner-free 'general' seed (a lone
  // job-started trigger). isUnbuiltSeed(def) === true → routeJobKickoff
  // routes to the job-scoped design loop.
  workflowSvc.forkForJob(job.id, null);
  return { jobId: job.id, channelId: ch.id };
}

/** Drive the REAL production kickoff for an unbuilt-seed QuickTask job. */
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

/** Build a Hono app mounting the REAL POST /api/workflow-approvals/:token
 *  route against the SAME approvalStore instance the ACS design loop uses —
 *  exactly how http/server.ts wires it in production. */
function approvalApp(): Hono<{ Variables: Variables }> {
  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'user_admin');
    c.set('userName', 'Admin');
    c.set('userEmail', null);
    c.set('isOwner', true);
    await next();
  });
  app.route('/api', createWorkflowApprovalRoutes({ approvalStore }));
  return app;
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
  engine = new WorkflowEngine(
    {} as never,
    {} as never,
    {} as never,
    { subscribe: () => {} } as never,
    (() => {}) as never,
    {} as never,
    {} as never,
  );
  approvalStore = new PendingApprovalStore();

  // Real AgentConversationService — full AgentLoopFactoryDeps so the REAL
  // startAgentRun / ToolAgentLoop / ServerToolExecutor run. The SAME
  // approvalStore instance is threaded here AND into the approval route, so
  // POST /api/workflow-approvals/:token resolves the very entry the design
  // loop blocks on (production parity — http/server.ts does this).
  const acsDeps = {
    apiUrl: 'https://proxy.example',
    config: {
      workflowsServiceAuthToken: 'svc-token',
      serverId: SERVER_ID,
      dataDir: '/tmp',
    },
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

/** Poll the job's forked workflow until it is built (has a work node) or the
 *  attempt budget is exhausted. Returns the final definition. */
async function waitForGraph(
  jobId: string,
  predicate: (d: WorkflowDefinition) => boolean,
  maxPolls = 120,
): Promise<WorkflowDefinition> {
  for (let i = 0; i < maxPolls; i++) {
    const def = workflowSvc.getJobWorkflow(jobId)?.definition;
    if (def && predicate(def)) return def;
    await new Promise((r) => setTimeout(r, 25));
  }
  return workflowSvc.getJobWorkflow(jobId)?.definition ?? { nodes: [], edges: [] };
}

describe('REAL-PATH reproduction — job-scoped design loop bugs', () => {
  // These real-path repros drive the destructive-op confirmation gate as
  // their vehicle. Production defaults the gate OFF
  // (destructiveApprovalPolicy.ts); pin it ON here so the gate-flow repros
  // keep exercising the retained machinery. The production default (gate
  // bypassed) is covered by the dedicated bypass suites in
  // modifyWorkflowTool.test.ts / patchClassifier.test.ts / etc.
  pinDestructiveApprovalEnabled();

  it('BUG A (FIXED-DESIGN GUARD): the post-fix additive/localRef blog batch is accepted by the real Zod validator and builds a real multi-node graph', async () => {
    // ----------------------------------------------------------------------
    // Bug A was: the design prompt called a freshly-forked QuickTask seed
    // "an empty seed … build from scratch", so the real model treated the
    // seed's job-started trigger as nonexistent and emitted
    // `update_node nodeId:""` + `add_edge source:""`. `modifyWorkflowInputSchema`'s
    // `z.string().min(1)` (modifyWorkflow.ts) rejected the whole batch with
    // `validation_error` and nothing built. The fix was structural: the
    // build-first clarification layer (AgentConversationService.ts
    // `buildFirstClarificationLayer`, lines 260-302) now states the truth —
    // the seed already has a job-started trigger — and injects its REAL
    // server-generated id into the prompt, instructing the model to:
    //   • `add_node` every NEW node with a `localRef` (never `nodeId:""`)
    //   • `add_edge` the REAL existing job-started trigger id → first work node
    //   • ADD a separate `@cron` trigger node (NOT `update_node` the seed
    //     trigger into a cron) and wire it into the first work node too
    //
    // This was proven by 4 real-LLM runs of "make daily blog posts": the
    // fixed prompt makes the real model emit exactly the additive/localRef
    // batch scripted below — cron + job-started → chat → file → end with
    // zero rejections. The dead `normalizeSeedTriggerRefs` hack that the old
    // RED test relied on has been correctly removed.
    //
    // This test scripts that FAITHFUL post-fix model output and drives it
    // through the SAME real seam (real startAgentRun / ToolAgentLoop /
    // ServerToolExecutor / handleModifyWorkflow / real modifyWorkflowInputSchema
    // — no normalization, no schema/assertion weakening). It guards that the
    // real validator ACCEPTS the fixed batch shape and a real multi-node
    // pipeline gets built. The original buggy behavior is now covered by the
    // live end-to-end suite + git history (commits 9af89db3 / 1ccd18c6).
    // ----------------------------------------------------------------------
    const { jobId, channelId } = makeQuickTaskJob();

    // The seed's REAL job-started trigger id — read from the SAME source the
    // production loop reads it from to inject into the build-first prompt
    // (`buildFirstClarificationLayer` does `jobDef.nodes.find(... kind ===
    // 'job-started')`). This is the real id the fixed model is handed and
    // wires from — NOT an empty string and NOT a hardcoded fake.
    const seedDef = workflowSvc.getJobWorkflow(jobId)!.definition;
    const seedTriggerNode = seedDef.nodes.find(
      (n) =>
        n.type === 'trigger' &&
        (n.data as { kind?: unknown } | undefined)?.kind === 'job-started',
    );
    expect(
      seedTriggerNode,
      'forked QuickTask seed must contain its job-started trigger node',
    ).toBeTruthy();
    const seedTriggerId = seedTriggerNode!.id;
    expect(seedTriggerId.length).toBeGreaterThan(0);

    // FAITHFUL post-fix model output (the batch the real model now emits per
    // the 4 real-LLM runs): a single `modify_workflow` whose ops are ALL
    // additive — `add_node` with `localRef` (cron trigger, chat, file, end)
    // plus `add_edge`s whose source/target are `@localRef`s OR the REAL
    // injected seed job-started trigger id. NO `update_node` on the seed
    // trigger, NO empty-string ids anywhere.
    const blogBatch = {
      ops: [
        {
          kind: 'add_node',
          localRef: '@cron',
          node: {
            type: 'trigger',
            data: { kind: 'cron', schedule: '0 9 * * *' },
          },
        },
        {
          kind: 'add_node',
          localRef: '@gen',
          node: {
            type: 'chat',
            data: { instructions: 'Write a daily blog post about RunHQ.' },
          },
        },
        {
          kind: 'add_node',
          localRef: '@save',
          node: {
            type: 'file',
            data: { op: 'write', path: 'posts/daily.md', content: '{{@gen.message}}' },
          },
        },
        {
          kind: 'add_node',
          localRef: '@end',
          node: { type: 'end', data: {} },
        },
        // Wire the REAL existing job-started trigger into the first work node
        // so a manual run still works — using its real injected id, NOT "".
        { kind: 'add_edge', edge: { source: seedTriggerId, target: '@gen' } },
        // ALSO run on the new cron trigger.
        { kind: 'add_edge', edge: { source: '@cron', target: '@gen' } },
        { kind: 'add_edge', edge: { source: '@gen', target: '@save' } },
        { kind: 'add_edge', edge: { source: '@save', target: '@end' } },
      ],
      reason: 'Build the daily blog post pipeline (job-started + cron 9am → generate → save draft → end).',
    };

    resetScript([
      {
        content: [{ type: 'tool_use', id: 'tu_1', name: 'modify_workflow', input: blogBatch }],
        stop_reason: 'tool_use',
      },
      // The additive batch is non-destructive → no approval gate, applies
      // immediately. The model acknowledges the built pipeline and ends.
      {
        content: [{ type: 'text', text: 'Built the daily blog post pipeline.' }],
        stop_reason: 'end_turn',
      },
    ]);

    const r = await kickoff(jobId, channelId, 'make daily blog posts');
    expect(r.routedToDesign).toBe(true);

    // The real loop applies the additive batch. Wait for the job's forked
    // workflow to become a real built pipeline (a chat work node appears).
    const finalDef = await waitForGraph(
      jobId,
      (d) => d.nodes.some((n) => n.type === 'chat'),
    );

    // Capture the REAL modify_workflow tool_result the real handler produced
    // and fed back into the loop. The loop is async: the modify applies (and
    // the graph builds) on turn 1, then turn 2's Claude call carries the
    // tool_result in its message history. Poll across ALL recorded calls
    // until that tool_result lands (same robust pattern as the Bug-B tests —
    // do NOT read calls[1] eagerly: that races the loop's 2nd turn).
    let toolResultBlock: Record<string, unknown> | null = null;
    for (let i = 0; i < 200 && !toolResultBlock; i++) {
      await new Promise((res) => setTimeout(res, 25));
      for (const call of scriptState.calls as Array<{
        messages: Array<{ role: string; content: unknown }>;
      }>) {
        for (const m of call.messages) {
          if (!Array.isArray(m.content)) continue;
          for (const b of m.content as Array<Record<string, unknown>>) {
            if (b.type === 'tool_result' && b.tool_use_id === 'tu_1') {
              toolResultBlock = b;
            }
          }
        }
      }
    }

    // eslint-disable-next-line no-console
    console.log(
      '\n========== BUG A — REAL modify_workflow result (post-fix) ==========\n' +
        JSON.stringify(toolResultBlock, null, 2) +
        '\n====================================================================\n',
    );

    expect(
      toolResultBlock,
      'the real loop must feed the modify_workflow tool_result back (turn 2)',
    ).toBeTruthy();

    const toolResultText =
      toolResultBlock && typeof toolResultBlock.content === 'string'
        ? toolResultBlock.content
        : JSON.stringify(toolResultBlock?.content ?? '');

    // ---- STRENGTHENED assertions (encode the FIXED correct behavior) ----

    // (1) The real modifyWorkflowInputSchema / handleModifyWorkflow ACCEPTED
    //     the batch — NO Zod reject. The exact Bug-A failure was
    //     `rejected:"validation_error"` carrying a `z.string().min(1)`
    //     `too_small` issue array; assert that string is absent and that no
    //     rejection of any kind came back.
    expect(toolResultText).not.toContain('validation_error');
    expect(toolResultText).not.toContain('"rejected"');
    expect(toolResultText).not.toContain('String must contain at least 1 character');
    expect(toolResultText).not.toContain('too_small');
    // The applied result reports applied:true and the added node/edge ids.
    expect(toolResultText).toContain('"applied":true');

    // (2) No empty-id was needed anywhere in the scripted (faithful) batch —
    //     the regression guard against the original buggy shape ever
    //     re-appearing in this script.
    for (const op of blogBatch.ops as Array<Record<string, unknown>>) {
      if (op.kind === 'update_node') {
        throw new Error('fixed batch must not update_node the seed trigger');
      }
      if (op.kind === 'add_edge') {
        const e = op.edge as { source: string; target: string };
        expect(e.source.length).toBeGreaterThan(0);
        expect(e.target.length).toBeGreaterThan(0);
      }
      if (op.kind === 'add_node') {
        expect(String(op.localRef ?? '').length).toBeGreaterThan(0);
      }
    }

    // (3) The job workflow became a REAL multi-node graph through the real
    //     schema/loop: a trigger, a chat work node, ≥2 work nodes, and it
    //     terminates at an `end` node.
    const workNodes = finalDef.nodes.filter(
      (n) => n.type !== 'trigger' && n.type !== 'end',
    );
    expect(workNodes.length).toBeGreaterThanOrEqual(2);
    expect(finalDef.nodes.some((n) => n.type === 'trigger')).toBe(true);
    expect(finalDef.nodes.some((n) => n.type === 'chat')).toBe(true);
    expect(finalDef.nodes.some((n) => n.type === 'file')).toBe(true);
    expect(finalDef.nodes.some((n) => n.type === 'end')).toBe(true);

    // (4) The graph is wired: the REAL seed job-started trigger still reaches
    //     the first work node (manual-run path preserved), the cron trigger
    //     was added as a SEPARATE node (not a mutated job-started), and the
    //     pipeline flows into the end node.
    const chatNode = finalDef.nodes.find((n) => n.type === 'chat')!;
    const endNode = finalDef.nodes.find((n) => n.type === 'end')!;
    expect(
      finalDef.edges.some(
        (e) => e.source === seedTriggerId && e.target === chatNode.id,
      ),
      'seed job-started trigger must still wire into the first work node',
    ).toBe(true);
    const cronNode = finalDef.nodes.find(
      (n) =>
        n.type === 'trigger' &&
        (n.data as { kind?: unknown } | undefined)?.kind === 'cron',
    );
    expect(cronNode, 'a separate cron trigger node must have been ADDED').toBeTruthy();
    expect(cronNode!.id).not.toBe(seedTriggerId);
    expect(
      finalDef.edges.some((e) => e.target === endNode.id),
      'pipeline must terminate at the end node',
    ).toBe(true);
    // The seed job-started trigger was NOT mutated into a cron (Bug-A fix
    // mandate: ADD a cron trigger, never update_node the seed trigger).
    const stillJobStarted = finalDef.nodes.find((n) => n.id === seedTriggerId);
    expect(
      (stillJobStarted!.data as { kind?: unknown }).kind,
    ).toBe('job-started');
  });

  it('BUG B: post-approval inspect_workflow keeps the job target (does not throw "jobId required")', async () => {
    // turn 1: a destructive update_node modify_workflow on a node that
    // actually exists in the seed (so it passes validation and reaches the
    // REAL typed destructive-op approval gate). We resolve the gate via the
    // REAL POST /api/workflow-approvals/:token route.
    const { jobId, channelId } = makeQuickTaskJob();
    const seed = workflowSvc.getJobWorkflow(jobId)!.definition;
    const seedTriggerId = seed.nodes.find((n) => n.type === 'trigger')!.id;

    resetScript([
      {
        content: [
          {
            type: 'tool_use',
            id: 'tu_mod',
            name: 'modify_workflow',
            input: {
              ops: [
                {
                  kind: 'update_node',
                  nodeId: seedTriggerId,
                  patch: { kind: 'cron', schedule: '0 9 * * *' },
                },
              ],
              reason: 'Switch the trigger to a daily 9am cron.',
            },
          },
        ],
        stop_reason: 'tool_use',
      },
      // turn 2 (runs only AFTER the approval resolves and modify applies):
      // the agent inspects the graph it just changed — the production
      // continuation that threw `inspect_workflow: jobId required`.
      {
        content: [{ type: 'tool_use', id: 'tu_insp', name: 'inspect_workflow', input: {} }],
        stop_reason: 'tool_use',
      },
      {
        content: [{ type: 'text', text: 'Inspected the updated graph.' }],
        stop_reason: 'end_turn',
      },
    ]);

    const r = await kickoff(jobId, channelId, 'make daily blog posts');
    expect(r.routedToDesign).toBe(true);

    // The destructive modify posts a confirmation message carrying a
    // workflowApproval token in metadata, then blocks on the real
    // PendingApprovalStore decision promise. Poll the real
    // agent-conversation store for that token (production: the client reads
    // it off the message metadata and POSTs the user's Approve).
    let token: string | null = null;
    for (let i = 0; i < 160 && !token; i++) {
      await new Promise((res) => setTimeout(res, 25));
      const msgs = channelService.getConversationMessages(channelId);
      for (const m of msgs) {
        const meta = (m.metadata ?? {}) as {
          workflowApproval?: { token?: string };
        };
        if (meta.workflowApproval?.token) {
          token = meta.workflowApproval.token;
          break;
        }
      }
    }
    expect(token, 'destructive modify_workflow should post an approval token').toBeTruthy();

    // Resolve the gate the SAME way production does — the REAL approval
    // route against the SAME approvalStore instance the loop blocked on.
    const approveRes = await approvalApp().request(
      `/api/workflow-approvals/${token}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approve' }),
      },
    );
    expect(approveRes.status).toBe(200);
    expect((await approveRes.json()).success).toBe(true);

    // After approve, the real loop applies the modify and continues to
    // turn 2 (inspect_workflow). Wait for the inspect_workflow tool_result
    // to land in the message history of a subsequent Claude call.
    let inspectResult: Record<string, unknown> | null = null;
    for (let i = 0; i < 200 && !inspectResult; i++) {
      await new Promise((res) => setTimeout(res, 25));
      for (const call of scriptState.calls as Array<{
        messages: Array<{ role: string; content: unknown }>;
      }>) {
        for (const m of call.messages) {
          if (!Array.isArray(m.content)) continue;
          for (const b of m.content as Array<Record<string, unknown>>) {
            if (
              b.type === 'tool_result' &&
              typeof b.content === 'string' &&
              // The inspect_workflow result OR its failure both land here;
              // distinguish by the executor's signature error string.
              (b.content.includes('Nodes:') ||
                b.content.includes('inspect_workflow') ||
                b.content.includes('jobId required'))
            ) {
              inspectResult = b;
            }
          }
        }
      }
    }

    // eslint-disable-next-line no-console
    console.log(
      '\n========== BUG B — REAL post-approval inspect_workflow ==========\n' +
        JSON.stringify(inspectResult, null, 2) +
        '\n=================================================================\n',
    );

    const inspectText =
      inspectResult && typeof inspectResult.content === 'string'
        ? inspectResult.content
        : '';

    // ----------------------------------------------------------------------
    // SEAM FINDING (load-bearing — do NOT paper over):
    //
    // Driven through the REAL `sendJobDesignMessage` typed-approval path
    // (real PendingApprovalStore + real POST /api/workflow-approvals/:token),
    // post-approval `inspect_workflow` CORRECTLY KEEPS the job target and
    // returns a real topology. It does NOT throw `jobId required`.
    //
    // Reason (code-traced, not guessed): the design loop has exactly ONE
    // `ServerToolExecutor` (agentLoopFactory.ts:645). `AgentConversationService
    // .runTurn` (AgentConversationService.ts:728-770) passes BOTH `target`
    // (a `{kind:'job', jobId, …}` editTarget) AND `jobId`. The typed-approval
    // gate (modifyWorkflowTool.ts:471 `await decision`) blocks and resolves
    // IN-PLACE on that same executor — `this.target`/`this.jobId` are never
    // lost. So Bug B's `inspect_workflow: jobId required in this call site`
    // (ServerToolExecutor.ts:2343) is STRUCTURALLY UNREACHABLE through the
    // job-design continuation. This test is GREEN here precisely because the
    // design-loop continuation is NOT where Bug B lives.
    //
    // The real Bug B locus is the SEPARATE `workflow-node` agentic
    // surface that runs AFTER the design loop builds the graph and the
    // `runCloser`/`fireManual` fires the pipeline — see BUG B (TRUE LOCUS)
    // below, which reproduces the real ServerToolExecutor.ts:2343 throw on
    // the real path.
    // ----------------------------------------------------------------------
    expect(inspectText).not.toContain('inspect_workflow: jobId required in this call site');
    expect(inspectText).toContain('Nodes:');
  });

  it('BUG B (TRUE LOCUS): real workflow-node startAgentRun passes NO target; inspect_workflow throws "jobId required" when exec.jobId is falsy', async () => {
    // The post-design pipeline execution does NOT go through
    // sendJobDesignMessage. AgentNodeExecutor → `buildAgenticRunArgs`
    // (agenticBase.ts:105-131) starts `startAgentRun` with
    // `surface:'workflow-node'`, `jobId: exec.jobId`, `runId: exec.runId`,
    // `currentNodeId: node.id` and — critically — NO `target`.
    //
    // `createAgentLoop` therefore builds `new ServerToolExecutor(agentId,
    // opts.jobId ?? null, { target: opts.target /* undefined */, … })`. In
    // `executeInspectWorkflow` (ServerToolExecutor.ts:2339-2343):
    //
    //     this.target ? this.target
    //       : this.jobId ? {kind:'job', jobId:this.jobId, …}
    //       : throw new Error('inspect_workflow: jobId required in this call site')
    //
    // With NO target (workflow-node never passes one) the throw is gated
    // ONLY by `this.jobId`. When the workflow-node run's `exec.jobId` is
    // falsy (empty/undefined) — exactly the production condition — the real
    // executor throws the verbatim production error.
    //
    // This drives the REAL startAgentRun → REAL ToolAgentLoop → REAL
    // ServerToolExecutor.executeInspectWorkflow with the EXACT workflow-node
    // option shape `buildAgenticRunArgs` produces (no target, falsy jobId).
    const { startAgentRun } = await import('../../agent/AgentRun.js');
    const { buildAgentTools, composeAgentSystemPrompt } = await import(
      '../../services/agentLoopFactory.js'
    );

    const factoryDeps = {
      apiUrl: 'https://proxy.example',
      config: {
        workflowsServiceAuthToken: 'svc-token',
        serverId: SERVER_ID,
        dataDir: '/tmp',
      },
      agentService,
      serverSettingsService,
      eventBus,
      jobService,
      workflowService: workflowSvc,
    } as unknown as Parameters<typeof composeAgentSystemPrompt>[0];

    const agent = {
      id: '__wf_node_agent__',
      serverId: SERVER_ID,
      name: 'NodeAgent',
      rawSystemPrompt: false,
    } as never;

    resetScript([
      {
        content: [{ type: 'tool_use', id: 'tu_insp', name: 'inspect_workflow', input: {} }],
        stop_reason: 'tool_use',
      },
      { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' },
    ]);

    const controller = new AbortController();
    // EXACT buildAgenticRunArgs(agenticBase.ts:105) shape: surface
    // 'workflow-node', NO `target`, runId/currentNodeId set, jobId FALSY
    // (the production failure condition — a workflow-node run whose
    // exec.jobId is unset). buildAgentTools/composeAgentSystemPrompt are
    // the REAL universal builders.
    const handle = await startAgentRun(
      {
        surface: 'workflow-node',
        agent,
        jobId: '', // falsy exec.jobId — the production condition
        runId: 'wfrun_real',
        currentNodeId: 'node_agent_1',
        toolPolicy: { include: ['inspect_workflow'] },
        outgoingEdges: [],
        promptLayers: { stepInstructions: 'Inspect the workflow.' },
        trigger: { startedAt: new Date().toISOString() },
        precomposedSystemPrompt: await composeAgentSystemPrompt(factoryDeps, agent, {}),
        precomposedTools: await buildAgentTools(factoryDeps, agent),
        signal: controller.signal,
        userMessage: 'Inspect the workflow graph.',
      } as never,
      factoryDeps as never,
    );

    await handle.result;

    // Capture the REAL inspect_workflow tool_result the real executor
    // produced and fed back into the loop.
    let inspectResult: Record<string, unknown> | null = null;
    for (const call of scriptState.calls as Array<{
      messages: Array<{ role: string; content: unknown }>;
    }>) {
      for (const m of call.messages) {
        if (!Array.isArray(m.content)) continue;
        for (const b of m.content as Array<Record<string, unknown>>) {
          if (b.type === 'tool_result' && b.tool_use_id === 'tu_insp') {
            inspectResult = b;
          }
        }
      }
    }

    // eslint-disable-next-line no-console
    console.log(
      '\n===== BUG B (TRUE LOCUS) — REAL workflow-node inspect_workflow =====\n' +
        JSON.stringify(inspectResult, null, 2) +
        '\n===================================================================\n',
    );

    const inspectText =
      inspectResult && typeof inspectResult.content === 'string'
        ? inspectResult.content
        : '';

    // REPRODUCTION: the real executor (ServerToolExecutor.ts:2343) threw the
    // verbatim production error because the workflow-node surface passed NO
    // target and exec.jobId was falsy. The assertions encode the CORRECT
    // expected behavior — inspect_workflow must NOT throw and must return a
    // real topology — so this test is RED now (the bug is live) and GREEN
    // once the workflow-node surface threads a real edit target / the
    // executor resolves the target without requiring a jobId.
    expect(inspectText).not.toContain('inspect_workflow: jobId required in this call site');
    expect(inspectText).toContain('Nodes:');
  });

  // Handles BOTH result shapes: success→parse output, failure→parse error.
  // Mirrors the parseOut() helper in server/src/workflow/modifyWorkflowTool.test.ts
  // so that refineParsed.rejected is populated even when the tool returns
  // { success:false, error: JSON } instead of { success:true, output: JSON }.
  function parseToolResult(r: { success: boolean; output?: unknown; error?: unknown }): Record<string, unknown> {
    if (r.success) {
      return typeof r.output === 'string'
        ? (JSON.parse(r.output) as Record<string, unknown>)
        : (r as Record<string, unknown>);
    }
    return typeof r.error === 'string'
      ? (JSON.parse(r.error) as Record<string, unknown>)
      : (r as Record<string, unknown>);
  }

  it('REFINE GATE: update_node on an agent-authored node via the agent-start deps shape (NO chatPoster) APPLIES — not rejected "unsupported"', async () => {
    // Reproduces production: QuickTask build (turn 1) creates agent-authored
    // nodes; the user's refine answer lands on POST /api/agents/:id/start
    // (normal ToolAgentLoop) whose modify_workflow deps wire NO chatPoster.
    // Pre-fix: update_node classified destructive → !chatPoster →
    // { rejected: 'unsupported' }. Post-fix: classifyOpsForTarget sees the
    // node's non-empty addedInRunId (per-job fork) → additive → applies.
    const { jobId } = makeQuickTaskJob();
    const seedDef = workflowSvc.getJobWorkflow(jobId)!.definition;
    const seedTriggerId = seedDef.nodes.find(
      (n) =>
        n.type === 'trigger' &&
        (n.data as { kind?: unknown } | undefined)?.kind === 'job-started',
    )!.id;
    expect(seedTriggerId.length).toBeGreaterThan(0);

    const jobTarget = {
      kind: 'job' as const,
      jobId,
      agentEntityId: null,
      runId: jobId,
      nodeId: '__design__',
    };

    // Turn 1 (build): additive batch via REAL handleModifyWorkflow with the
    // REAL deps (NO chatPoster, NO approvalStore — the agent-start surface).
    // The added chat node gets addedInRunId stamped as ctx.runId = jobId.
    const buildRes = await handleModifyWorkflow(
      {
        ops: [
          {
            kind: 'add_node',
            localRef: '@gen',
            node: { type: 'chat', data: { instructions: 'write a post' } },
          },
          {
            kind: 'add_edge',
            edge: { source: seedTriggerId, target: '@gen' },
          },
        ],
        reason: 'build',
      },
      {
        target: jobTarget,
        workflowService: workflowSvc,
        runId: jobId,
        currentNodeId: '__design__',
        agentId: 'agent_test',
      },
    );
    // Build turn must succeed (additive ops have no gate).
    const buildParsed = parseToolResult(buildRes as never);
    expect(
      buildParsed.applied ?? (buildRes as { success?: boolean }).success,
      `build turn must apply; got: ${JSON.stringify(buildParsed)}`,
    ).toBeTruthy();

    const builtDef = workflowSvc.getJobWorkflow(jobId)!.definition;
    const genNode = builtDef.nodes.find(
      (n) => n.type === 'chat' && typeof n.addedInRunId === 'string' && n.addedInRunId.length > 0,
    );
    expect(genNode, 'turn-1 build must produce an agent-authored chat node with addedInRunId').toBeTruthy();

    // Follow-up (refine): update_node on the agent-authored node with the
    // EXACT deps the agent-start ToolAgentLoop uses — NO chatPoster, NO
    // approvalStore. This is the production failure path.
    const refineRes = await handleModifyWorkflow(
      {
        ops: [
          {
            kind: 'update_node',
            nodeId: genNode!.id,
            patch: { instructions: 'write a 600-word post, draft, 9am' },
          },
        ],
        reason: 'apply user refine answers',
      },
      {
        target: jobTarget,
        workflowService: workflowSvc,
        runId: 'run_agent_start_followup',
        currentNodeId: '',
        agentId: 'agent_test',
      },
    );

    const refineParsed = parseToolResult(refineRes as never);
    expect(
      refineParsed.rejected,
      `refine must NOT be rejected; got: ${JSON.stringify(refineParsed)}`,
    ).toBeFalsy();
    expect(
      refineParsed.applied ?? (refineRes as { success?: boolean }).success,
      `refine must be applied; got: ${JSON.stringify(refineParsed)}`,
    ).toBeTruthy();

    const refinedDef = workflowSvc.getJobWorkflow(jobId)!.definition;
    const refined = refinedDef.nodes.find((n) => n.id === genNode!.id)!;
    expect(refined, 'the updated chat node must still exist in the graph').toBeTruthy();
    expect(
      (refined.data as { instructions?: string }).instructions,
      'node instructions must reflect the refine patch',
    ).toContain('600-word');
  });

  // ---------------------------------------------------------------------------
  // ASK_USER ENGINE-LESS REGRESSION GUARD.
  //
  // Regression: in the engine-less job-design
  // loop the agent called `ask_user` after several workflow edits; the
  // question was never posted (ServerToolExecutor fell to the
  // `{ success:true, waitingForUser:true }` fallback) and the user only saw
  // a generic "needs your input" status banner. The DB transcript proved the
  // fallback fired (seq 26 toolResult `{"success":true}`, no output; question
  // survived only in tool-call metadata).
  //
  // The fix (engine?.getActiveLoop ?? awaiter ?? awaiterResolver?.())
  // is the relevant code. This test drives the REAL engine-less path —
  // sendJobDesignMessage → startAgentRun → ToolAgentLoop → ServerToolExecutor
  // — through the original high-level turn shape (built graph → inspect →
  // repeated modify_workflow calls → ask_user) and asserts the question
  // reaches the agent-conversation store the chat panel renders. It is a
  // permanent guard against re-breakage of that wiring. NOTE: the original
  // drop is NOT reproducible against current code.
  // ---------------------------------------------------------------------------
  it('ASK_USER engine-less guard: a built-graph job-design turn that calls ask_user after workflow edits POSTs the question to the conversation', async () => {
    const { jobId, channelId } = makeQuickTaskJob();

    // Make the seed a BUILT graph (add a chat node). Under the
    // ask-XOR-build policy, ask_user is always available (no tool removal);
    // the original ask_user fired post-build, which is still the target state.
    // Built graph including structured chat JSON refs. This keeps the
    // WordPress-post shape from the original bug while exercising the current
    // contract where chat nodes expose parsed JSON under `.output`.
    const seed = workflowSvc.getJobWorkflow(jobId)!.definition;
    const trigId = seed.nodes.find((n) => n.type === 'trigger')!.id;
    workflowSvc.saveJobWorkflow(jobId, {
      nodes: [
        ...seed.nodes,
        { id: 'cgen', type: 'chat', position: { x: 240, y: 0 }, data: { instructions: 'write a RunHQ blog post' } } as never,
        { id: 'wp', type: 'http', position: { x: 480, y: 0 }, data: { method: 'POST', url: 'https://site/wp-json/wp/v2/posts', body: { title: '{{cgen.output.title}}', content: '{{cgen.output.content}}', status: 'draft' } }, addedBy: 'agent', addedInRunId: 'run_prev' } as never,
      ],
      edges: [
        ...seed.edges,
        { id: 'e_seed_gen', source: trigId, target: 'cgen' } as never,
        { id: 'e_gen_wp', source: 'cgen', target: 'wp' } as never,
      ],
    });

    const QUESTION = 'Which WordPress site should the daily post publish to?';
    const workflowEdit = {
      content: [
        {
          type: 'tool_use' as const,
          id: 'tu_mod',
          name: 'modify_workflow',
          input: {
            ops: [{ kind: 'update_node', nodeId: 'wp', patch: { body: { title: 'X', content: '{{cgen.message}}', status: 'draft' } } }],
            reason: 'fix the chat-output ref',
          },
        },
      ],
      stop_reason: 'tool_use' as const,
    };
    resetScript([
      { content: [{ type: 'tool_use', id: 'tu_insp', name: 'inspect_workflow', input: {} }], stop_reason: 'tool_use' },
      workflowEdit,
      workflowEdit,
      workflowEdit,
      {
        content: [
          { type: 'text', text: 'I need one detail before I can wire the publish step.' },
          {
            type: 'tool_use',
            id: 'tu_ask',
            name: 'ask_user',
            input: {
              question: QUESTION,
              reason: 'The publish step needs a destination URL.',
              options: ['example.com', 'blog.example.com'],
            },
          },
        ],
        stop_reason: 'tool_use',
      },
      // After the user's reply resolves the blocking await, the loop wakes
      // and finishes. (Never reached while the bug drops the question.)
      {
        content: [{ type: 'text', text: 'Thanks — wiring it now.' }],
        stop_reason: 'end_turn',
      },
    ]);

    // Real engine-less job-design turn (production path for a QuickTask
    // follow-up message). Returns immediately; the loop runs async.
    await acs.sendJobDesignMessage({
      jobId,
      agentEntityId: null,
      message: 'run now',
      channelId,
      userId: 'user_admin',
      userName: 'Admin',
      runCloser: vi.fn().mockResolvedValue(null),
    });

    // The question MUST land in the agent-conversation store the job panel
    // reads — as a posted message (content carries the question, or
    // metadata.choiceRequest mirrors it). Poll the SAME helper the Bug-B
    // test uses.
    let questionMsg: { content?: string; metadata?: unknown } | undefined;
    for (let i = 0; i < 240 && !questionMsg; i++) {
      await new Promise((res) => setTimeout(res, 25));
      const msgs = channelService.getConversationMessages(channelId);
      questionMsg = msgs.find((m) => {
        const content = typeof m.content === 'string' ? m.content : '';
        const meta = (m.metadata ?? {}) as { choiceRequest?: { question?: string } };
        return content.includes(QUESTION) || meta.choiceRequest?.question === QUESTION;
      });
    }

    // Unblock the loop if the question DID post (fixed state) so the run
    // ends cleanly instead of hanging on awaitNextUserMessage.
    if (questionMsg) {
      await acs.sendJobDesignMessage({
        jobId,
        agentEntityId: null,
        message: 'example.com',
        channelId,
        userId: 'user_admin',
        userName: 'Admin',
        runCloser: vi.fn().mockResolvedValue(null),
      });
    }

    expect(
      questionMsg,
      'ask_user question must be posted to the job conversation — not dropped into tool metadata',
    ).toBeTruthy();
  });
});
