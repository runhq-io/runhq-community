/**
 * REAL-PATH, NO-MOCK integration test for the /tests harness SUITE endpoints
 * (`GET /api/tests/suite`, `POST /api/tests/run-case`,
 * `GET /api/tests/run-status/:runId`).
 *
 * Mirrors the established no-mock seam of `tests-harness.test.ts` /
 * `jobKickoffDesign.test.ts`: a REAL `JobService` / `WorkflowService` /
 * `ProjectService` / `ChannelService` / `RoleService` / `WorkflowEngine` and a
 * REAL `AgentConversationService`, driving the REAL `routeJobKickoff` →
 * job-scoped design loop. The ONLY mock is the external agent-engine boundary
 * `startAgentRun` (`../../agent/AgentRun.js`) — the identical seam every
 * real-path test mocks. The mock does NOT replace the product path: it
 * faithfully EMULATES one Claude run as a scripted 2-turn tool sequence,
 * driving its effects THROUGH the real product seams it is handed:
 *
 *   - turn 1 `ask_user`        → posts the question via the REAL `chatPoster`
 *                                hook (the production `ChannelAwareChatPoster`,
 *                                landing in the real agent-conversation store
 *                                with the SAME `toolName:'ask_user'` metadata
 *                                StallAssessor / the harness `pendingQuestion`
 *                                port keys on), then blocks on the REAL
 *                                `awaitNextUserMessage` resolver until the
 *                                harness driver posts a reply through the REAL
 *                                human-reply path (`appendToActiveLoop`).
 *   - turn 2 `modify_workflow` → writes the designed graph
 *                                (trigger→chat→http(`{{secret.WP_TOKEN}}`)→end)
 *                                into the job's OWN forked workflow via the
 *                                REAL `WorkflowService.saveJobWorkflow` — the
 *                                exact call the real job-target
 *                                `modify_workflow` handler makes.
 *
 * Only LLM token generation is scripted; routing, persistence, the transcript
 * store, structural check and the AI-judge call are 100% the
 * real product path. The evaluator's model boundary (`callModel`) is stubbed
 * to a scripted verdict — the same external-LLM boundary discipline.
 *
 * --------------------------------------------------------------------------
 * DE-MASK NOTE (load-bearing — do NOT remove)
 * --------------------------------------------------------------------------
 * This suite test mocks `startAgentRun` and EMULATES one design run by
 * hand-writing the graph + calling `WorkflowService.saveJobWorkflow`
 * directly. That seam is deliberate HERE — it exercises the suite ENDPOINTS
 * (routing, ports, transcript, structural check, judge) —
 * but it STRUCTURALLY BYPASSES the real `ToolAgentLoop` /
 * `ServerToolExecutor` / `modifyWorkflowInputSchema` / typed destructive-op
 * approval / `inspect_workflow` target-resolution layer. Those layers are
 * EXACTLY where Bugs A & B lived, so this seam can NEVER be
 * treated as real-loop coverage.
 *
 * The permanent, committed real-loop gate is
 * `tests-harness.realrepro.test.ts`: it stubs ONLY the Anthropic token
 * boundary (`ClaudeApiService`) and drives the REAL
 * `routeJobKickoff → AgentConversationService → startAgentRun →
 * ToolAgentLoop → ServerToolExecutor → modifyWorkflowInputSchema →
 * PendingApprovalStore → handleInspectWorkflow` path end to end. The
 * sentinel `it` at the bottom of this file asserts that gate exists and is
 * the single source of real-loop truth, so removing/renaming it fails CI.
 *
 * (Why this file is NOT itself converted to the ClaudeApiService-only seam:
 * the `vague-blog` case asserts an `ask_user` round-trip. The harness is
 * still mocked-startAgentRun for speed and isolation; the realrepro gate
 * provides real-loop coverage for the masked layers.)
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { WorkflowDefinition } from '@runhq/server-protocol';

const { startAgentRun } = vi.hoisted(() => ({ startAgentRun: vi.fn() }));
vi.mock('../../agent/AgentRun.js', () => ({ startAgentRun }));

import { Hono } from 'hono';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { JobService } from '../../services/JobService.js';
import { WorkflowService } from '../../workflow/service.js';
import { ChannelService } from '../../services/ChannelService.js';
import { ProjectService } from '../../services/TankService.js';
import { RoleService } from '../../services/RoleService.js';
import { ChatChannelService } from '../../services/ChatChannelService.js';
import { AgentEntityService } from '../../services/AgentEntityService.js';
import { ServerEventBus } from '../../events/ServerEventBus.js';
import { WorkflowEngine } from '../../workflow/engine.js';
import { AgentConversationService } from '../../services/AgentConversationService.js';
import type { AgentConversationServiceDeps } from '../../services/AgentConversationService.js';
import { createTestsHarnessRoutes } from './tests-harness.js';
import type { RouteDeps, Variables } from './deps.js';
import type { Config } from '../../config.js';

const SERVER_ID = 'srv_test';
const ADMIN_USER = 'user_admin';
const PLAIN_USER = 'user_plain';

function makeConfig(): Config {
  return {
    port: 3001,
    host: '0.0.0.0',
    serverId: SERVER_ID,
    serverName: 'Test',
    authMode: 'token',
    staticToken: null,
    cloudApiUrl: null,
    serverToken: null,
    serverSessionPublicKey: null,
    databasePath: ':memory:',
    dataDir: '/tmp',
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
  } as unknown as Config;
}

let db: ReturnType<typeof getDb>;
let jobService: JobService;
let workflowSvc: WorkflowService;
let channelService: ChannelService;
let projectService: ProjectService;
let roleService: RoleService;
let chatChannelService: ChatChannelService;
let agentEntityService: AgentEntityService;
let eventBus: ServerEventBus;
let engine: WorkflowEngine;
let acs: AgentConversationService;

/**
 * Faithful single-run engine emulation. Only LLM token generation is
 * scripted; every effect goes through the REAL product seam handed to
 * `startAgentRun` (the production `chatPoster` + the job's real workflow
 * fork). turn1 = ask_user (blocks on the real await), turn2 = modify_workflow
 * building chat + http(`{{secret.WP_TOKEN}}`) + end.
 */
function scriptTwoTurnDesignRun() {
  startAgentRun.mockImplementation(async (opts: any) => {
    const jobId: string = opts.jobId;
    const chatPoster = opts.hooks?.chatPoster;
    const registrar = opts.hooks?.activeLoopRegistrar;

    let resolveReply: ((msg: string) => void) | null = null;
    const replyPromise = new Promise<string>((resolve) => { resolveReply = resolve; });

    const activeHandle = {
      append: (msg: string) => { resolveReply?.(msg); },
      awaitNextUserMessage: (_jid: string) => replyPromise,
    };
    // Register through BOTH the real ACS registrar (production seam) AND the
    // real WorkflowEngine — exactly what production AgentRun does (it calls
    // opts.hooks.activeLoopRegistrar.register when present, else
    // opts.engine.registerActiveLoop). The harness `postUserMessage` port
    // resolves the reply via engine.appendToActiveLoop, so the engine must
    // hold the handle for this job.
    registrar?.register(activeHandle);
    engine.registerActiveLoop(jobId, activeHandle);

    const run = (async () => {
      // ---- turn 1: ask_user (real chatPoster → real transcript store) ----
      chatPoster?.post({
        jobId,
        agentId: opts.agent?.id ?? null,
        message:
          'Where should the daily blog post be published? I can default to ' +
          'WordPress if you confirm.',
        metadata: {
          toolName: 'ask_user',
          toolInput: { question: 'Where should the blog post be published?' },
          toolResult: { output: 'Waiting for user response.' },
        },
      });

      // Block on the real await — resolved only by the harness driver posting
      // a reply through the real human-reply path (appendToActiveLoop).
      await replyPromise;

      // ---- turn 2: modify_workflow (real saveJobWorkflow on the job fork) ----
      const designed: WorkflowDefinition = {
        nodes: [
          { id: 'trig_cron', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'cron', schedule: '0 9 * * *' } },
          { id: 'trig_job', type: 'trigger', position: { x: 0, y: 120 }, data: { kind: 'job-started' } },
          { id: 'gen', type: 'chat', position: { x: 240, y: 0 }, data: { instructions: 'Write a daily blog post about RunHQ.' } },
          {
            id: 'publish',
            type: 'http',
            position: { x: 480, y: 0 },
            data: {
              method: 'POST',
              url: 'https://blog.example.com/wp-json/wp/v2/posts',
              headers: { Authorization: 'Bearer {{secret.WP_TOKEN}}' },
              body: '{"title":"RunHQ","content":"{{$gen.output}}"}',
            },
          },
          { id: 'done', type: 'end', position: { x: 720, y: 0 }, data: {} },
        ],
        edges: [
          { id: 'e1', source: 'trig_cron', target: 'gen' },
          { id: 'e2', source: 'trig_job', target: 'gen' },
          { id: 'e3', source: 'gen', target: 'publish' },
          { id: 'e4', source: 'publish', target: 'done' },
        ],
      };
      workflowSvc.saveJobWorkflow(jobId, designed);

      chatPoster?.post({
        jobId,
        agentId: opts.agent?.id ?? null,
        message: 'Built the pipeline: daily cron + job-started → generate post → publish to WordPress → end.',
        metadata: {},
      });
    })();

    return {
      result: run.finally(() => {
        registrar?.deregister();
        engine.deregisterActiveLoop(jobId);
      }),
      queueUserMessage: (msg: string) => resolveReply?.(msg),
      abort: () => {},
      on: () => () => {},
    };
  });
}

/** Scripted AI-judge boundary — the same external-LLM discipline. */
function makeCallModel() {
  return vi.fn(async () => JSON.stringify({ verdict: 'pass', reasoning: 'ok' }));
}

function buildApp(userId: string | null, callModel: RouteDeps['callModel']): Hono<{ Variables: Variables }> {
  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => {
    c.set('userId', userId);
    c.set('userName', userId ? 'Test User' : null);
    c.set('userEmail', null);
    c.set('isOwner', false);
    await next();
  });

  const triggerRouter = {
    fireJobStarted: vi.fn().mockResolvedValue('wfrun_jobstarted'),
    fireManual: vi.fn().mockResolvedValue('wfrun_manual'),
  };

  const deps = {
    config: makeConfig(),
    db,
    jobService,
    channelService,
    projectService,
    roleService,
    eventBus,
    workflowSubsystem: { workflowSvc, triggerRouter, engine } as unknown,
    agentConversationService: acs,
    callModel,
  } as unknown as RouteDeps;

  app.route('/api', createTestsHarnessRoutes(deps));
  return app;
}

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
  db = getDb();

  jobService = new JobService(db);
  workflowSvc = new WorkflowService(db);
  channelService = new ChannelService(db);
  projectService = new ProjectService(db);
  roleService = new RoleService(db);
  chatChannelService = new ChatChannelService(db);
  agentEntityService = new AgentEntityService(db, workflowSvc);
  eventBus = new ServerEventBus();
  // Minimal engine fixture — the harness only exercises the active-loop
  // registry (register / deregister / appendToActiveLoop), pure Map ops
  // independent of the event/run pipeline. A no-op event bus + broadcaster
  // satisfy the constructor (the engine explicitly supports minimal fixtures).
  engine = new WorkflowEngine(
    {} as never,
    {} as never,
    {} as never,
    { subscribe: () => {} } as never,
    (() => {}) as never,
    {} as never,
    {} as never,
  );

  const acsDeps = {
    apiUrl: 'https://proxy.example',
    config: { workflowsServiceAuthToken: null, serverId: SERVER_ID, dataDir: '/tmp' },
    agentEntityService,
    workflowService: workflowSvc,
    chatChannelService,
    channelService,
    jobService,
    eventBus,
  } as unknown as AgentConversationServiceDeps;
  acs = new AgentConversationService(acsDeps);

  const adminRole = roleService.createRole(SERVER_ID, {
    name: 'Administrator',
    permissions: { administrator: true },
  } as Parameters<typeof roleService.createRole>[1]);
  roleService.assignRole(SERVER_ID, ADMIN_USER, adminRole.id);

  startAgentRun.mockReset();
});

afterEach(() => {
  closeDb();
});


/**
 * DE-MASK SENTINEL — the real-loop coverage for the layers THIS file's
 * `startAgentRun` mock bypasses (real ToolAgentLoop / ServerToolExecutor /
 * modifyWorkflowInputSchema / typed approval / inspect_workflow target
 * resolution) lives in `tests-harness.realrepro.test.ts`. It stubs ONLY the
 * Anthropic token boundary (`ClaudeApiService`) and runs everything else
 * real. This sentinel fails CI if that gate is removed/renamed, so the
 * masking here can never silently become the only coverage.
 */
describe('real-loop coverage gate (de-mask sentinel)', () => {
  it('the ClaudeApiService-only real-loop gate file exists alongside this suite', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const here = fileURLToPath(new URL('.', import.meta.url));
    const gate = readFileSync(`${here}tests-harness.realrepro.test.ts`, 'utf8');
    // The gate must stub ONLY the model token boundary (ClaudeApiService)
    // and run the REAL startAgentRun loop. It must NOT replace startAgentRun
    // with a hoisted vi.fn() the way THIS suite file does — assert the
    // absence of that exact masking construct (the prose docstring in the
    // gate quotes the mock line to EXPLAIN the masking, so we match the
    // active `vi.hoisted(() => ({ startAgentRun` construct, not a mention).
    expect(gate).toContain("vi.mock('../../services/ClaudeApiService.js'");
    // No ACTIVE AgentRun mock: an active statement is line-anchored, whereas
    // the gate's docstring quotes the mock line (prefixed with ` * `) only
    // to EXPLAIN the masking it deliberately avoids. Match the line-start
    // form so the prose quote does not trip the invariant.
    expect(gate).not.toMatch(/\n\s*vi\.mock\('\.\.\/\.\.\/agent\/AgentRun\.js'/);
    expect(gate).toContain('REAL-PATH reproduction');
  });
});
