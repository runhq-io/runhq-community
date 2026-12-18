import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { agentEntities, jobs, chatChannels } from '../../db/schema.js';
import { ids } from '@runhq/server-shared';
import { WorkflowService } from '../../workflow/service.js';
import { WorkflowRunService } from '../../workflow/runService.js';
import { WorkflowRunEventsStore } from '../../workflow/runEventsStore.js';
import { JobService } from '../../services/JobService.js';
import type { TriggerRouter } from '../../workflow/triggerRouter.js';
import { createWorkflowRoutes, RESUME_CUT_OFF_TURN_INSTRUCTION } from './workflows.js';
import type { WorkflowDefinition, WorkflowEvent } from '@runhq/server-protocol';
import type { RoleService } from '../../services/RoleService.js';
import { RoleService as RoleServiceImpl } from '../../services/RoleService.js';
import type { Config } from '../../config.js';

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const TEST_SERVER_ID = 'srv_test';

/**
 * Minimal Config stub — authMode 'none' makes requireAgentPermission /
 * requireServerPermission bypass all role checks, so legacy tests keep passing
 * without needing a real RoleService.
 */
function makeConfig(authMode: 'none' | 'token' = 'none'): Config {
  return {
    port: 3001,
    host: '0.0.0.0',
    serverId: TEST_SERVER_ID,
    serverName: 'Test',
    authMode,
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

/**
 * Build a fake RoleService.
 *
 * @param allow When true (default), all hasAgentPermission / hasServerPermission
 *              checks return true (permissive). When false, all checks return false
 *              (deny-by-default).
 */
function makeRoleService(allow: boolean): RoleService {
  return {
    resolveAgentPermissions: vi.fn(() =>
      allow
        ? { view_agent: true, manage_agent: true, manage_jobs: true, administrator: false }
        : {},
    ),
    hasAgentPermission: vi.fn(() => allow),
    hasServerPermission: vi.fn(() => allow),
    hasPermission: vi.fn(() => allow),
    // The rest are not called by workflow routes — stub to avoid missing-property errors
    listRoles: vi.fn(() => []),
    getAllUserRoleAssignments: vi.fn(() => []),
    filterVisibleAgents: vi.fn((_, __, agents) => agents),
    filterVisibleChannels: vi.fn((_, __, channels) => channels),
    filterVisibleUnifiedChannels: vi.fn((_, __, channels) => channels),
    computeAdminSet: vi.fn(() => new Set()),
    setAdminChangeListener: vi.fn(),
    getEveryoneRole: vi.fn(() => null),
    getUserRoles: vi.fn(() => []),
  } as unknown as RoleService;
}

/**
 * Build a stub TriggerRouter for route tests. The route under test only
 * collaborates with `fireManual`; the enqueue/trigger-finding behaviour itself
 * is covered by the engine + wireWorkflowSubsystem suites. `fireManual` is a
 * vi.fn so individual tests can assert call args or override the resolved value
 * (e.g. null → "no trigger node" 400 path).
 */
function makeTriggerRouter(): TriggerRouter {
  return {
    fireManual: vi.fn(async () => 'wrun_stub_123'),
    fireJobStarted: vi.fn(async () => null),
    fireCron: vi.fn(async () => 'wrun_cron'),
    fireWebhook: vi.fn(async () => 'wrun_webhook'),
  } as unknown as TriggerRouter;
}

// ---------------------------------------------------------------------------
// Legacy test suite — authMode 'none', permissive role service
// (All existing tests remain unchanged in behaviour)
// ---------------------------------------------------------------------------

let app: Hono;
let workflowSvc: WorkflowService;
let runSvc: WorkflowRunService;
let runEventsStore: WorkflowRunEventsStore;
let jobService: JobService;
let triggerRouter: TriggerRouter;
let agentId: string;
let jobId: string;

const validDef: WorkflowDefinition = {
  nodes: [
    { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
    { id: 'a', type: 'terminal', position: { x: 100, y: 0 }, data: { command: 'echo ok' } },
  ],
  edges: [{ id: 'e1', source: 't', target: 'a' }],
};

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
  const db = getDb();
  agentId = ids.agentEntity();
  jobId = ids.job();
  db.insert(agentEntities).values({
    id: agentId, serverId: TEST_SERVER_ID, name: 't', sortOrder: 0,
    createdAt: Date.now(), updatedAt: Date.now(),
  } as any).run();
  db.insert(jobs).values({
    id: jobId, agentId, serverId: TEST_SERVER_ID, projectId: 'proj_test',
    createdAt: Date.now(), updatedAt: Date.now(),
  } as any).run();
  workflowSvc = new WorkflowService(db);
  runSvc = new WorkflowRunService(db);
  runEventsStore = new WorkflowRunEventsStore(db);
  jobService = new JobService(db);
  triggerRouter = makeTriggerRouter();
  // Mount on /api so tests match the final mount point in createHttpServer.
  // authMode 'none' bypasses all RBAC — keeps legacy tests green.
  app = new Hono();
  app.route('/api', createWorkflowRoutes({
    workflowSvc,
    runSvc,
    runEventsStore,
    jobService,
    triggerRouter,
    roleService: makeRoleService(true),
    config: makeConfig('none'),
  }));
});

async function req(method: string, path: string, body?: unknown) {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  return app.request(path, init);
}

describe('workflow routes', () => {
  it('GET agent workflow auto-creates the planner-free default', async () => {
    const res = await req('GET', `/api/agent-entities/${agentId}/workflow`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.definition.nodes).toHaveLength(1);
    expect(body.definition.nodes[0].type).toBe('trigger');
    expect(body.definition.nodes[0].data.kind).toBe('job-started');
    expect(body.definition.edges).toHaveLength(0);
    expect(body.version).toBe(1);
  });

  it('PUT agent workflow validates and bumps version', async () => {
    await req('GET', `/api/agent-entities/${agentId}/workflow`); // create version 1
    const res = await req('PUT', `/api/agent-entities/${agentId}/workflow`, { definition: validDef });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.version).toBe(2);
  });

  it('PUT agent workflow rejects invalid definition', async () => {
    const res = await req('PUT', `/api/agent-entities/${agentId}/workflow`, {
      definition: { nodes: [{ id: 'x', type: 'unknown', position: { x: 0, y: 0 }, data: {} }], edges: [] },
    });
    expect(res.status).toBe(400);
  });

  it('GET job workflow lazy-forks when not forked', async () => {
    const res = await req('GET', `/api/jobs/${jobId}/workflow`);
    expect(res.status).toBe(200);
    expect(workflowSvc.getJobWorkflow(jobId)).not.toBeNull();
  });

  it('GET job workflow returns 200 after fork', async () => {
    workflowSvc.ensureDefaultForAgent(agentId);
    workflowSvc.forkForJob(jobId, agentId);
    const res = await req('GET', `/api/jobs/${jobId}/workflow`);
    expect(res.status).toBe(200);
  });

  it('PUT job workflow updates the forked def', async () => {
    workflowSvc.ensureDefaultForAgent(agentId);
    workflowSvc.forkForJob(jobId, agentId);
    const newDef: WorkflowDefinition = {
      nodes: [{ id: 't', type: 'trigger', position: { x: 5, y: 5 }, data: { kind: 'job-started' } }],
      edges: [],
    };
    const res = await req('PUT', `/api/jobs/${jobId}/workflow`, { definition: newDef });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.definition.nodes[0].position).toEqual({ x: 5, y: 5 });
  });

  it('GET runs lists by job', async () => {
    runSvc.createRun({ jobId, agentId, definitionSnapshot: validDef, triggerNodeId: 't', triggerInput: null });
    const res = await req('GET', `/api/jobs/${jobId}/workflow/runs`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveLength(1);
  });

  // --- POST /jobs/:jobId/workflow/run (manual "Run" button) ---

  it('POST run fires the job workflow and returns the runId', async () => {
    const res = await req('POST', `/api/jobs/${jobId}/workflow/run`);
    expect(res.status).toBe(200);
    const body = await res.json() as { runId: string };
    expect(body.runId).toBe('wrun_stub_123');
    // The job carries an agentId in the fixture — it must be forwarded so the
    // run forks against the right agent (mirrors the chat-dispatch manual path).
    expect(triggerRouter.fireManual).toHaveBeenCalledWith({ jobId, agentId, actingUserId: null });
  });

  it('POST run forwards an explicit triggerNodeId (node-properties Run button)', async () => {
    const res = await req('POST', `/api/jobs/${jobId}/workflow/run`, { triggerNodeId: 'trg_42' });
    expect(res.status).toBe(200);
    expect(triggerRouter.fireManual).toHaveBeenCalledWith({ jobId, agentId, triggerNodeId: 'trg_42', actingUserId: null });
  });

  // --- POST run places the coder where the person pressing Run is looking ---

  it('POST run leaves a Formatted job in Formatted', async () => {
    jobService.setCoderLaunchMode(jobId, 'chat');
    const res = await req('POST', `/api/jobs/${jobId}/workflow/run`);
    expect(res.status).toBe(200);
    expect(jobService.get(jobId)!.coderLaunchMode).toBe('chat');
  });

  it('POST run moves a terminal-launched job to Formatted', async () => {
    expect(jobService.get(jobId)!.coderLaunchMode).toBe('terminal');
    const res = await req('POST', `/api/jobs/${jobId}/workflow/run`);
    expect(res.status).toBe(200);
    expect(jobService.get(jobId)!.coderLaunchMode).toBe('chat');
  });

  it('POST run keeps a terminal-launched job in the terminal while a coder TUI still owns it', async () => {
    const local = new Hono();
    local.route('/api', createWorkflowRoutes({
      workflowSvc, runSvc, runEventsStore, jobService, triggerRouter,
      roleService: makeRoleService(true), config: makeConfig('none'),
      terminalCoderAlive: () => true,
    }));
    const res = await local.request(`/api/jobs/${jobId}/workflow/run`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(jobService.get(jobId)!.coderLaunchMode).toBe('terminal');
  });

  it('POST run returns 404 for a non-existent job', async () => {
    const res = await req('POST', `/api/jobs/job_does_not_exist/workflow/run`);
    expect(res.status).toBe(404);
    expect(triggerRouter.fireManual).not.toHaveBeenCalled();
  });

  it('POST run returns 400 when the workflow has no trigger node', async () => {
    (triggerRouter.fireManual as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
    const res = await req('POST', `/api/jobs/${jobId}/workflow/run`);
    expect(res.status).toBe(400);
  });

  // --- POST run on a job whose coder's last turn was cut off ---

  describe('Resume on a cut-off turn', () => {
    function build(opts: {
      resumes?: boolean;
      midTurn?: string | null;
      cutOff?: boolean;
      message?: (args: unknown) => Promise<{ runId: string } | { error: string; status: 403 | 404 | 409 | 503 }>;
    } = {}) {
      const messageJobCoder = vi.fn(opts.message ?? (async () => ({ runId: 'wrun_resume_1' })));
      const endsCutOff = vi.fn(async () => opts.cutOff ?? true);
      const local = new Hono();
      local.route('/api', createWorkflowRoutes({
        workflowSvc, runSvc, runEventsStore, jobService, triggerRouter,
        roleService: makeRoleService(true), config: makeConfig('none'),
        jobCoderDisposition: () => ({ kind: 'claude', resumes: opts.resumes ?? true }),
        jobCoderMidTurn: () => opts.midTurn ?? null,
        jobTranscripts: { endsCutOff } as never,
        messageJobCoder,
      }));
      const press = () => local.request(`/api/jobs/${jobId}/workflow/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ triggerNodeId: 't', senderId: 'user_1', senderName: 'Admin' }),
      });
      return { press, messageJobCoder, endsCutOff };
    }

    it('tells the coder to resume, as a person typing it, instead of only reattaching', async () => {
      const { press, messageJobCoder } = build();
      const res = await press();
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ runId: 'wrun_resume_1' });
      expect(messageJobCoder).toHaveBeenCalledWith({
        jobId,
        instruction: RESUME_CUT_OFF_TURN_INSTRUCTION,
        actingUserId: null,
        sender: { senderId: 'user_1', senderName: 'Admin' },
      });
      expect(RESUME_CUT_OFF_TURN_INSTRUCTION).toBe('resume');
      expect(triggerRouter.fireManual).not.toHaveBeenCalled();
    });

    it('runs as before when the last turn finished', async () => {
      const { press, messageJobCoder } = build({ cutOff: false });
      expect((await press()).status).toBe(200);
      expect(messageJobCoder).not.toHaveBeenCalled();
      expect(triggerRouter.fireManual).toHaveBeenCalled();
    });

    it('runs as before while the coder is working (a turn in flight reads like a cut-off one)', async () => {
      const { press, messageJobCoder, endsCutOff } = build({ midTurn: "the coder's chat turn is in flight" });
      expect((await press()).status).toBe(200);
      expect(endsCutOff).not.toHaveBeenCalled();
      expect(messageJobCoder).not.toHaveBeenCalled();
      expect(triggerRouter.fireManual).toHaveBeenCalled();
    });

    it('runs as before when the press starts the coder rather than resuming it', async () => {
      const { press, messageJobCoder, endsCutOff } = build({ resumes: false });
      expect((await press()).status).toBe(200);
      expect(endsCutOff).not.toHaveBeenCalled();
      expect(messageJobCoder).not.toHaveBeenCalled();
      expect(triggerRouter.fireManual).toHaveBeenCalled();
    });

    it('reports why the coder could not be told, without starting a run behind it', async () => {
      const { press } = build({ message: async () => ({ status: 503, error: 'The server is running as many jobs as it can. Try again in a moment.' }) });
      const res = await press();
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ success: false, error: expect.stringContaining('as many jobs') });
      expect(triggerRouter.fireManual).not.toHaveBeenCalled();
    });
  });

  // --- GET /jobs/:jobId/workflow/coder (what the Run button's label reads) ---

  it('GET coder reports the start-or-resume answer the subsystem gives for the job', async () => {
    const disposition = vi.fn(() => ({ kind: 'claude' as const, resumes: true }));
    const local = new Hono();
    local.route('/api', createWorkflowRoutes({
      workflowSvc, runSvc, runEventsStore, jobService, triggerRouter,
      roleService: makeRoleService(true), config: makeConfig('none'),
      jobCoderDisposition: disposition,
    }));
    const res = await local.request(`/api/jobs/${jobId}/workflow/coder`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ coder: { kind: 'claude', resumes: true } });
    expect(disposition).toHaveBeenCalledWith(jobId);
  });

  it('GET coder reports no coder when the wiring has no subsystem to ask', async () => {
    const res = await req('GET', `/api/jobs/${jobId}/workflow/coder`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ coder: null });
  });

  it('GET coder returns 404 for a non-existent job', async () => {
    const res = await req('GET', `/api/jobs/job_does_not_exist/workflow/coder`);
    expect(res.status).toBe(404);
  });

  it('GET steps returns 404 for missing run', async () => {
    const res = await req('GET', '/api/runs/wrun_missing/steps');
    expect(res.status).toBe(404);
  });

  it('GET steps lists ordered by startedAt', async () => {
    const run = runSvc.createRun({ jobId, agentId, definitionSnapshot: validDef, triggerNodeId: 't', triggerInput: null });
    const s1 = runSvc.startStep(run.id, { nodeId: 'n1', nodeType: 'terminal' });
    runSvc.finishStep(s1.id, { output: {} });
    const res = await req('GET', `/api/runs/${run.id}/steps`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveLength(1);
  });

  // --- Webhook secret rotation ---

  it('rotate replaces the webhook secretToken with a fresh 64-char hex string', async () => {
    const wfDef: WorkflowDefinition = {
      nodes: [
        {
          id: 'tw',
          type: 'trigger',
          position: { x: 0, y: 0 },
          data: { kind: 'webhook', secretToken: 'a'.repeat(32) },
        },
      ],
      edges: [],
    };
    workflowSvc.saveForAgent(agentId, wfDef as any);
    const res = await req('POST', `/api/agent-entities/${agentId}/workflow/webhook/tw/rotate`);
    expect(res.status).toBe(200);
    const body = await res.json();
    const updated = body.definition.nodes[0];
    expect(updated.data.secretToken).toMatch(/^[0-9a-f]{64}$/);
    expect(updated.data.secretToken).not.toBe('a'.repeat(32));
  });

  it('rotate returns 404 for non-webhook node', async () => {
    const wf = workflowSvc.ensureDefaultForAgent(agentId);
    // Default template's trigger is kind=job-started, not a webhook → 404.
    const triggerNode = wf.definition.nodes.find(n => n.type === 'trigger');
    expect(triggerNode).toBeDefined();
    const res = await req('POST', `/api/agent-entities/${agentId}/workflow/webhook/${triggerNode!.id}/rotate`);
    expect(res.status).toBe(404);
  });

  it('rotate returns 404 for non-existent node', async () => {
    workflowSvc.ensureDefaultForAgent(agentId);
    const res = await req('POST', `/api/agent-entities/${agentId}/workflow/webhook/missing-node/rotate`);
    expect(res.status).toBe(404);
  });

  // --- Import / Export ---

  it('GET agent workflow export returns schemaVersion, exportedAt, definition', async () => {
    workflowSvc.ensureDefaultForAgent(agentId);
    const res = await req('GET', `/api/agent-entities/${agentId}/workflow/export`);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.schemaVersion).toBe(1);
    expect(typeof body.exportedAt).toBe('string');
    expect(body.definition).toBeDefined();
    expect(Array.isArray(body.definition.nodes)).toBe(true);
  });

  it('GET job workflow export returns schemaVersion, exportedAt, definition', async () => {
    workflowSvc.ensureDefaultForAgent(agentId);
    workflowSvc.forkForJob(jobId, agentId);
    const res = await req('GET', `/api/jobs/${jobId}/workflow/export`);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.schemaVersion).toBe(1);
    expect(body.definition).toBeDefined();
  });

  it('GET job workflow export returns 404 when not forked', async () => {
    const res = await req('GET', `/api/jobs/${jobId}/workflow/export`);
    expect(res.status).toBe(404);
  });

  it('POST agent workflow import with schemaVersion 1 saves and version-bumps', async () => {
    workflowSvc.ensureDefaultForAgent(agentId); // version 1
    const res = await req('POST', `/api/agent-entities/${agentId}/workflow/import`, {
      schemaVersion: 1,
      definition: validDef,
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.version).toBe(2);
    expect(body.definition.nodes).toHaveLength(2);
  });

  it('POST job workflow import with schemaVersion 1 saves correctly', async () => {
    workflowSvc.ensureDefaultForAgent(agentId);
    workflowSvc.forkForJob(jobId, agentId);
    const res = await req('POST', `/api/jobs/${jobId}/workflow/import`, {
      schemaVersion: 1,
      definition: validDef,
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.definition.nodes).toHaveLength(2);
  });

  it('POST import with schemaVersion 2 returns 400', async () => {
    const res = await req('POST', `/api/agent-entities/${agentId}/workflow/import`, {
      schemaVersion: 2,
      definition: validDef,
    });
    expect(res.status).toBe(400);
  });

  it('POST import sanitizes webhook secretToken', async () => {
    const webhookDef: WorkflowDefinition = {
      nodes: [
        { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'webhook', secretToken: 'a'.repeat(64) } },
      ],
      edges: [],
    };
    const res = await req('POST', `/api/agent-entities/${agentId}/workflow/import`, {
      schemaVersion: 1,
      definition: webhookDef,
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    const token = body.definition.nodes[0].data.secretToken;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(token).not.toBe('a'.repeat(64));
  });

  it('POST import with invalid definition returns 400', async () => {
    const res = await req('POST', `/api/agent-entities/${agentId}/workflow/import`, {
      schemaVersion: 1,
      definition: { nodes: [{ id: 'x', type: 'unknown-type', position: { x: 0, y: 0 }, data: {} }], edges: [] },
    });
    expect(res.status).toBe(400);
  });

  // ---------------------------------------------------------------------------
  // GET /runs/:runId/events — reconnect-replay endpoint
  // ---------------------------------------------------------------------------

  /**
   * Build a synthetic WorkflowEvent suitable for store.append. The store
   * doesn't validate against the protocol's discriminated union — it only
   * needs `type`, `runId`, and `occurredAt` (plus optional jobId/channelId/
   * nodeId). Using `workflow.run.started` keeps payloads protocol-shaped
   * for any downstream consumers that JSON.parse the stored row.
   */
  const mkEvent = (runId: string, occurredAt: number): WorkflowEvent => ({
    type: 'workflow.run.started',
    runId,
    jobId,
    channelId: '',
    triggerNodeId: 't',
    occurredAt,
  });

  it('GET /runs/:runId/events returns 404 for unknown run', async () => {
    const res = await req('GET', '/api/runs/wrun_does_not_exist/events');
    expect(res.status).toBe(404);
  });

  it('GET /runs/:runId/events returns events ordered by seq ascending', async () => {
    const run = runSvc.createRun({ jobId, agentId, definitionSnapshot: validDef, triggerNodeId: 't', triggerInput: null });
    runEventsStore.append(mkEvent(run.id, 100));
    runEventsStore.append(mkEvent(run.id, 200));
    runEventsStore.append(mkEvent(run.id, 300));

    const res = await req('GET', `/api/runs/${run.id}/events`);
    expect(res.status).toBe(200);
    const body = await res.json() as { events: Array<{ seq: number; occurredAt: number }> };
    expect(body.events.map(e => e.seq)).toEqual([1, 2, 3]);
    expect(body.events.map(e => e.occurredAt)).toEqual([100, 200, 300]);
  });

  it('GET /runs/:runId/events?afterSeq=N skips earlier events', async () => {
    const run = runSvc.createRun({ jobId, agentId, definitionSnapshot: validDef, triggerNodeId: 't', triggerInput: null });
    for (let i = 0; i < 5; i++) runEventsStore.append(mkEvent(run.id, i + 1));

    const res = await req('GET', `/api/runs/${run.id}/events?afterSeq=2`);
    expect(res.status).toBe(200);
    const body = await res.json() as { events: Array<{ seq: number }> };
    expect(body.events.map(e => e.seq)).toEqual([3, 4, 5]);
  });

  it('GET /runs/:runId/events?limit=K caps the page size', async () => {
    const run = runSvc.createRun({ jobId, agentId, definitionSnapshot: validDef, triggerNodeId: 't', triggerInput: null });
    for (let i = 0; i < 5; i++) runEventsStore.append(mkEvent(run.id, i + 1));

    const res = await req('GET', `/api/runs/${run.id}/events?limit=2`);
    expect(res.status).toBe(200);
    const body = await res.json() as { events: Array<{ seq: number }> };
    expect(body.events.map(e => e.seq)).toEqual([1, 2]);
  });

  it('GET /runs/:runId/events default limit is 200', async () => {
    const run = runSvc.createRun({ jobId, agentId, definitionSnapshot: validDef, triggerNodeId: 't', triggerInput: null });
    for (let i = 0; i < 250; i++) runEventsStore.append(mkEvent(run.id, i + 1));

    const res = await req('GET', `/api/runs/${run.id}/events`);
    expect(res.status).toBe(200);
    const body = await res.json() as { events: Array<{ seq: number }> };
    expect(body.events).toHaveLength(200);
    expect(body.events[0].seq).toBe(1);
    expect(body.events[199].seq).toBe(200);
  });

  it('GET /runs/:runId/events clamps limit to max 1000', async () => {
    // Spy on the store to confirm the clamp happens at the route layer (we
    // don't need to actually persist 9999 rows). The route should pass 1000.
    const spy = vi.spyOn(runEventsStore, 'readAfterSeq');
    const run = runSvc.createRun({ jobId, agentId, definitionSnapshot: validDef, triggerNodeId: 't', triggerInput: null });
    const res = await req('GET', `/api/runs/${run.id}/events?limit=9999`);
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledWith(run.id, 0, 1000);
    spy.mockRestore();
  });

  it('GET /runs/:runId/events clamps limit to min 1', async () => {
    const spy = vi.spyOn(runEventsStore, 'readAfterSeq');
    const run = runSvc.createRun({ jobId, agentId, definitionSnapshot: validDef, triggerNodeId: 't', triggerInput: null });
    const res = await req('GET', `/api/runs/${run.id}/events?limit=0`);
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledWith(run.id, 0, 1);
    spy.mockRestore();
  });

  it('GET /runs/:runId/events handles invalid query strings by falling back to defaults', async () => {
    const spy = vi.spyOn(runEventsStore, 'readAfterSeq');
    const run = runSvc.createRun({ jobId, agentId, definitionSnapshot: validDef, triggerNodeId: 't', triggerInput: null });
    const res = await req('GET', `/api/runs/${run.id}/events?afterSeq=abc&limit=xyz`);
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledWith(run.id, 0, 200);
    spy.mockRestore();
  });

});

// ---------------------------------------------------------------------------
// RBAC test suite — authMode 'token', deny-by-default role service
// These tests verify that each route enforces the correct permission.
// ---------------------------------------------------------------------------

describe('workflow routes — RBAC enforcement', () => {
  /**
   * Build a fresh in-memory DB + services and mount the route with the given
   * roleService under authMode 'token' (so that permission checks are active).
   */
  function buildApp(allow: boolean) {
    const localApp = new Hono<{ Variables: { userId: string | null; userName: string | null; userEmail: string | null; isOwner: boolean } }>();

    // Simulate the api sub-app's bearer-token middleware setting userId
    localApp.use('*', async (c, next) => {
      c.set('userId', 'user_1');
      c.set('userName', 'Test User');
      c.set('userEmail', 'test@example.com');
      c.set('isOwner', false);
      await next();
    });

    localApp.route('/api', createWorkflowRoutes({
      workflowSvc,
      runSvc,
      runEventsStore,
      jobService,
      triggerRouter: makeTriggerRouter(),
      roleService: makeRoleService(allow),
      config: makeConfig('token'),
    }));
    return localApp;
  }

  async function rq(localApp: Hono<any>, method: string, path: string, body?: unknown) {
    const init: RequestInit = { method };
    if (body !== undefined) {
      init.headers = { 'content-type': 'application/json' };
      init.body = JSON.stringify(body);
    }
    return localApp.request(path, init);
  }

  // --- GET agent workflow ---

  it('GET agent workflow without view_agent → 403', async () => {
    const localApp = buildApp(false);
    const res = await rq(localApp, 'GET', `/api/agent-entities/${agentId}/workflow`);
    expect(res.status).toBe(403);
  });

  it('GET agent workflow with view_agent → 200', async () => {
    const localApp = buildApp(true);
    const res = await rq(localApp, 'GET', `/api/agent-entities/${agentId}/workflow`);
    expect(res.status).toBe(200);
  });

  // --- PUT agent workflow ---

  it('PUT agent workflow without manage_agent → 403', async () => {
    const localApp = buildApp(false);
    const res = await rq(localApp, 'PUT', `/api/agent-entities/${agentId}/workflow`, { definition: validDef });
    expect(res.status).toBe(403);
  });

  it('PUT agent workflow with manage_agent → 200', async () => {
    const localApp = buildApp(true);
    const res = await rq(localApp, 'PUT', `/api/agent-entities/${agentId}/workflow`, { definition: validDef });
    expect(res.status).toBe(200);
  });

  // --- GET job workflow ---

  it('GET job workflow without manage_jobs → 403', async () => {
    workflowSvc.ensureDefaultForAgent(agentId);
    workflowSvc.forkForJob(jobId, agentId);
    const localApp = buildApp(false);
    const res = await rq(localApp, 'GET', `/api/jobs/${jobId}/workflow`);
    expect(res.status).toBe(403);
  });

  it('GET job workflow with manage_jobs → 200', async () => {
    workflowSvc.ensureDefaultForAgent(agentId);
    workflowSvc.forkForJob(jobId, agentId);
    const localApp = buildApp(true);
    const res = await rq(localApp, 'GET', `/api/jobs/${jobId}/workflow`);
    expect(res.status).toBe(200);
  });

  // --- GET job workflow/coder ---

  it('GET job workflow coder without manage_jobs → 403', async () => {
    const localApp = buildApp(false);
    const res = await rq(localApp, 'GET', `/api/jobs/${jobId}/workflow/coder`);
    expect(res.status).toBe(403);
  });

  it('GET job workflow coder with manage_jobs → 200', async () => {
    const localApp = buildApp(true);
    const res = await rq(localApp, 'GET', `/api/jobs/${jobId}/workflow/coder`);
    expect(res.status).toBe(200);
  });

  // --- PUT job workflow ---

  it('PUT job workflow without manage_jobs → 403', async () => {
    workflowSvc.ensureDefaultForAgent(agentId);
    workflowSvc.forkForJob(jobId, agentId);
    const localApp = buildApp(false);
    const res = await rq(localApp, 'PUT', `/api/jobs/${jobId}/workflow`, { definition: validDef });
    expect(res.status).toBe(403);
  });

  it('PUT job workflow with manage_jobs → 200', async () => {
    workflowSvc.ensureDefaultForAgent(agentId);
    workflowSvc.forkForJob(jobId, agentId);
    const localApp = buildApp(true);
    const res = await rq(localApp, 'PUT', `/api/jobs/${jobId}/workflow`, { definition: validDef });
    expect(res.status).toBe(200);
  });

  // --- GET agent workflow export ---

  it('GET agent workflow export without view_agent → 403', async () => {
    workflowSvc.ensureDefaultForAgent(agentId);
    const localApp = buildApp(false);
    const res = await rq(localApp, 'GET', `/api/agent-entities/${agentId}/workflow/export`);
    expect(res.status).toBe(403);
  });

  it('GET agent workflow export with view_agent → 200', async () => {
    workflowSvc.ensureDefaultForAgent(agentId);
    const localApp = buildApp(true);
    const res = await rq(localApp, 'GET', `/api/agent-entities/${agentId}/workflow/export`);
    expect(res.status).toBe(200);
  });

  // --- POST agent workflow import ---

  it('POST agent workflow import without manage_agent → 403', async () => {
    const localApp = buildApp(false);
    const res = await rq(localApp, 'POST', `/api/agent-entities/${agentId}/workflow/import`, {
      schemaVersion: 1, definition: validDef,
    });
    expect(res.status).toBe(403);
  });

  it('POST agent workflow import with manage_agent → 200', async () => {
    workflowSvc.ensureDefaultForAgent(agentId);
    const localApp = buildApp(true);
    const res = await rq(localApp, 'POST', `/api/agent-entities/${agentId}/workflow/import`, {
      schemaVersion: 1, definition: validDef,
    });
    expect(res.status).toBe(200);
  });

  // --- GET job workflow export ---

  it('GET job workflow export without manage_jobs → 403', async () => {
    workflowSvc.ensureDefaultForAgent(agentId);
    workflowSvc.forkForJob(jobId, agentId);
    const localApp = buildApp(false);
    const res = await rq(localApp, 'GET', `/api/jobs/${jobId}/workflow/export`);
    expect(res.status).toBe(403);
  });

  it('GET job workflow export with manage_jobs → 200', async () => {
    workflowSvc.ensureDefaultForAgent(agentId);
    workflowSvc.forkForJob(jobId, agentId);
    const localApp = buildApp(true);
    const res = await rq(localApp, 'GET', `/api/jobs/${jobId}/workflow/export`);
    expect(res.status).toBe(200);
  });

  // --- POST job workflow import ---

  it('POST job workflow import without manage_jobs → 403', async () => {
    workflowSvc.ensureDefaultForAgent(agentId);
    workflowSvc.forkForJob(jobId, agentId);
    const localApp = buildApp(false);
    const res = await rq(localApp, 'POST', `/api/jobs/${jobId}/workflow/import`, {
      schemaVersion: 1, definition: validDef,
    });
    expect(res.status).toBe(403);
  });

  it('POST job workflow import with manage_jobs → 200', async () => {
    workflowSvc.ensureDefaultForAgent(agentId);
    workflowSvc.forkForJob(jobId, agentId);
    const localApp = buildApp(true);
    const res = await rq(localApp, 'POST', `/api/jobs/${jobId}/workflow/import`, {
      schemaVersion: 1, definition: validDef,
    });
    expect(res.status).toBe(200);
  });

  // --- POST rotate webhook secret ---

  it('POST rotate webhook secret without manage_agent → 403', async () => {
    const wfDef: WorkflowDefinition = {
      nodes: [
        { id: 'tw', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'webhook', secretToken: 'a'.repeat(32) } },
      ],
      edges: [],
    };
    workflowSvc.saveForAgent(agentId, wfDef as any);
    const localApp = buildApp(false);
    const res = await rq(localApp, 'POST', `/api/agent-entities/${agentId}/workflow/webhook/tw/rotate`);
    expect(res.status).toBe(403);
  });

  it('POST rotate webhook secret with manage_agent → 200', async () => {
    const wfDef: WorkflowDefinition = {
      nodes: [
        { id: 'tw', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'webhook', secretToken: 'a'.repeat(32) } },
      ],
      edges: [],
    };
    workflowSvc.saveForAgent(agentId, wfDef as any);
    const localApp = buildApp(true);
    const res = await rq(localApp, 'POST', `/api/agent-entities/${agentId}/workflow/webhook/tw/rotate`);
    expect(res.status).toBe(200);
  });

  // --- GET runs/steps ---

  it('GET run steps without manage_jobs → 403', async () => {
    const run = runSvc.createRun({ jobId, agentId, definitionSnapshot: validDef, triggerNodeId: 't', triggerInput: null });
    const localApp = buildApp(false);
    const res = await rq(localApp, 'GET', `/api/runs/${run.id}/steps`);
    expect(res.status).toBe(403);
  });

  it('GET run steps with manage_jobs → 200', async () => {
    const run = runSvc.createRun({ jobId, agentId, definitionSnapshot: validDef, triggerNodeId: 't', triggerInput: null });
    const localApp = buildApp(true);
    const res = await rq(localApp, 'GET', `/api/runs/${run.id}/steps`);
    expect(res.status).toBe(200);
  });

  // --- GET job workflow/runs ---

  it('GET job workflow/runs without manage_jobs → 403', async () => {
    const localApp = buildApp(false);
    const res = await rq(localApp, 'GET', `/api/jobs/${jobId}/workflow/runs`);
    expect(res.status).toBe(403);
  });

  it('GET job workflow/runs with manage_jobs → 200', async () => {
    const localApp = buildApp(true);
    const res = await rq(localApp, 'GET', `/api/jobs/${jobId}/workflow/runs`);
    expect(res.status).toBe(200);
  });

  // --- POST job workflow/run (manual "Run" button) ---

  it('POST job workflow/run without manage_jobs → 403', async () => {
    const localApp = buildApp(false);
    const res = await rq(localApp, 'POST', `/api/jobs/${jobId}/workflow/run`);
    expect(res.status).toBe(403);
  });

  it('POST job workflow/run with manage_jobs → 200', async () => {
    const localApp = buildApp(true);
    const res = await rq(localApp, 'POST', `/api/jobs/${jobId}/workflow/run`);
    expect(res.status).toBe(200);
  });

  // --- GET /runs/:runId/events ---
  //
  // Permission resolution:
  //   - If job.channelId is set → view_channel on that channel
  //   - If job.channelId is null (headless) → server-level manage_jobs

  it('GET run events (channel-bound) without view_channel → 403', async () => {
    // Seed a chat channel and re-link the existing job to it so the route
    // resolves run → job → channelId. We can't reassign jobId via Drizzle
    // easily without a setter; the route reads from JobService.get(jobId)
    // which queries the DB directly, so a raw UPDATE is sufficient.
    const channelId = 'ch_test_' + Math.random().toString(36).slice(2, 8);
    const db = getDb();
    db.insert(chatChannels).values({
      id: channelId,
      serverId: TEST_SERVER_ID,
      name: 'Test Channel',
      createdAt: new Date(),
    } as any).run();
    db.update(jobs).set({ channelId } as any).where((await import('drizzle-orm')).eq(jobs.id, jobId)).run();

    const run = runSvc.createRun({ jobId, agentId, definitionSnapshot: validDef, triggerNodeId: 't', triggerInput: null });
    const localApp = buildApp(false);
    const res = await rq(localApp, 'GET', `/api/runs/${run.id}/events`);
    expect(res.status).toBe(403);
  });

  it('GET run events (channel-bound) with view_channel → 200', async () => {
    const channelId = 'ch_test_' + Math.random().toString(36).slice(2, 8);
    const db = getDb();
    db.insert(chatChannels).values({
      id: channelId,
      serverId: TEST_SERVER_ID,
      name: 'Test Channel',
      createdAt: new Date(),
    } as any).run();
    db.update(jobs).set({ channelId } as any).where((await import('drizzle-orm')).eq(jobs.id, jobId)).run();

    const run = runSvc.createRun({ jobId, agentId, definitionSnapshot: validDef, triggerNodeId: 't', triggerInput: null });
    const localApp = buildApp(true);
    const res = await rq(localApp, 'GET', `/api/runs/${run.id}/events`);
    expect(res.status).toBe(200);
  });

  it('GET run events (headless run, no channel) without manage_jobs → 403', async () => {
    // Default fixture job has no channelId — exercises the headless fallback.
    const run = runSvc.createRun({ jobId, agentId, definitionSnapshot: validDef, triggerNodeId: 't', triggerInput: null });
    const localApp = buildApp(false);
    const res = await rq(localApp, 'GET', `/api/runs/${run.id}/events`);
    expect(res.status).toBe(403);
  });

  it('GET run events (headless run, no channel) with manage_jobs → 200', async () => {
    const run = runSvc.createRun({ jobId, agentId, definitionSnapshot: validDef, triggerNodeId: 't', triggerInput: null });
    const localApp = buildApp(true);
    const res = await rq(localApp, 'GET', `/api/runs/${run.id}/events`);
    expect(res.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// The job's own people vs. teammates who may only read it — real RoleService.
//
// "See everyone's jobs" (view_jobs, on for @everyone) lets every member READ a
// teammate's job. Run steps are not reading: they can carry a run's execution
// context (env vars, file contents), so they stay with the job's own people and
// `manage_jobs`, while the graph itself opens to readers.
// ---------------------------------------------------------------------------

describe('workflow routes — a job’s own people vs. its readers', () => {
  const OWNER_ID = 'u_joyce';
  const READER_ID = 'u_teammate';
  let jobChannel: string;

  function appAs(userId: string) {
    const roles = new RoleServiceImpl(getDb());
    roles.ensureDefaultRoles(TEST_SERVER_ID);
    roles.setJobPeople({
      ofChannel: (id) => jobService.jobPeopleOfChannel(id),
      ofChannels: (ids) => jobService.jobPeopleOfChannels(ids),
    });
    const localApp = new Hono<{ Variables: { userId: string | null; userName: string | null; userEmail: string | null; isOwner: boolean } }>();
    localApp.use('*', async (c, next) => {
      c.set('userId', userId);
      c.set('userName', userId);
      c.set('userEmail', `${userId}@t.test`);
      c.set('isOwner', false);
      await next();
    });
    localApp.route('/api', createWorkflowRoutes({
      workflowSvc, runSvc, runEventsStore, jobService,
      triggerRouter: makeTriggerRouter(),
      roleService: roles,
      config: makeConfig('token'),
    }));
    return localApp;
  }

  beforeEach(() => {
    jobChannel = `ch_${jobId}`;
    getDb().update(jobs).set({ channelId: jobChannel, startedByUserId: OWNER_ID, ownerUserId: OWNER_ID } as any).run();
    workflowSvc.forkForJob(jobId, agentId);
  });

  it('keeps run steps from a teammate who may only read the job', async () => {
    const run = runSvc.createRun({ jobId, agentId, definitionSnapshot: validDef, triggerNodeId: 't', triggerInput: null });
    const reader = appAs(READER_ID);
    // Reading the job is theirs ("See everyone's jobs" is on for @everyone)…
    expect((await reader.request(`/api/jobs/${jobId}/workflow`)).status).toBe(200);
    // …its run steps are not.
    expect((await reader.request(`/api/runs/${run.id}/steps`)).status).toBe(403);
  });

  it('gives run steps to the member whose job it is, with no role granting manage_jobs', async () => {
    const run = runSvc.createRun({ jobId, agentId, definitionSnapshot: validDef, triggerNodeId: 't', triggerInput: null });
    expect((await appAs(OWNER_ID).request(`/api/runs/${run.id}/steps`)).status).toBe(200);
  });
});
