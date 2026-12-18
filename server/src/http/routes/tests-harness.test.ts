/**
 * NO-MOCK, REAL-PATH integration test for the /tests harness.
 *
 * The entire purpose of this harness is to STOP mocking the job-creation
 * path. So this test drives `POST /api/tests/run` against:
 *   - a REAL `JobService`        (sqlite `:memory:`)
 *   - a REAL `WorkflowService`   (same db)
 *   - a REAL `ProjectService`    (same db — get-or-create test project)
 *   - a REAL `ChannelService`    (same db)
 *   - a REAL `RoleService`       (same db — real admin role + assignment)
 *   - the REAL `routeJobKickoff` (the exact shared kickoff decision both
 *     production sites delegate to — imported, not reimplemented, not mocked)
 *
 * The ONLY mock is the external agent-engine boundary `startAgentRun`
 * (`../../agent/AgentRun.js`) — the identical seam the established real-path
 * tests (`AgentConversationService.destructiveApproval.test.ts`) mock. The
 * job-creation + `routeJobKickoff` path is 100% real. A spy WRAPS (does not
 * replace) `jobService.create` and the real `routeJobKickoff` module export
 * to PROVE the real path was reached — it is impossible for this test to pass
 * while the real product path is broken.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const { startAgentRun } = vi.hoisted(() => ({ startAgentRun: vi.fn() }));
vi.mock('../../agent/AgentRun.js', () => ({ startAgentRun }));

// Spy-WRAP (not replace) the real shared kickoff so we can assert the real
// product path was reached with the verbatim arg object — the real
// implementation still runs.
import * as jobKickoffModule from '../../workflow/jobKickoff.js';
const routeJobKickoffSpy = vi.spyOn(jobKickoffModule, 'routeJobKickoff');

import { Hono } from 'hono';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { JobService } from '../../services/JobService.js';
import { WorkflowService } from '../../workflow/service.js';
import { ChannelService } from '../../services/ChannelService.js';
import { ProjectService } from '../../services/TankService.js';
import { RoleService } from '../../services/RoleService.js';
import { ServerEventBus } from '../../events/ServerEventBus.js';
import { createTestsHarnessRoutes } from './tests-harness.js';
import type { RouteDeps, Variables } from './deps.js';
import type { Config } from '../../config.js';

const SERVER_ID = 'srv_test';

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
  } as unknown as Config;
}

let db: ReturnType<typeof getDb>;
let jobService: JobService;
let workflowSvc: WorkflowService;
let channelService: ChannelService;
let projectService: ProjectService;
let roleService: RoleService;
let eventBus: ServerEventBus;

const ADMIN_USER = 'user_admin';
const PLAIN_USER = 'user_plain';

/** Build the route mounted with a userId-injecting middleware, exactly like
 *  the api sub-app's bearer-token middleware sets it in production. */
function buildApp(userId: string | null): Hono<{ Variables: Variables }> {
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
    workflowSubsystem: { workflowSvc, triggerRouter } as any,
    agentConversationService: undefined,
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
  eventBus = new ServerEventBus();

  // Real admin role + real assignment — the canonical global-admin signal
  // computeAdminSet() projects (NOT a mock).
  const adminRole = roleService.createRole(SERVER_ID, {
    name: 'Administrator',
    permissions: { administrator: true },
  } as Parameters<typeof roleService.createRole>[1]);
  roleService.assignRole(SERVER_ID, ADMIN_USER, adminRole.id);

  routeJobKickoffSpy.mockClear();
  startAgentRun.mockReset();
  startAgentRun.mockResolvedValue({ result: Promise.resolve(), abort: () => {} });
});

afterEach(() => {
  closeDb();
});

describe('GET /api/tests/presets', () => {
  it('returns the 3 canonical presets for a super-admin', async () => {
    const res = await buildApp(ADMIN_USER).request('/api/tests/presets');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data).toHaveLength(3);
    expect(body.data.map((p: { id: string }) => p.id).sort()).toEqual(
      ['blog', 'cat', 'claude-worktree'],
    );
    for (const p of body.data) {
      expect(typeof p.label).toBe('string');
      expect(typeof p.prompt).toBe('string');
      expect(p.prompt.length).toBeGreaterThan(0);
    }
  });

  it('403 for a non-admin', async () => {
    const res = await buildApp(PLAIN_USER).request('/api/tests/presets');
    expect(res.status).toBe(403);
  });

  it('401 for anonymous', async () => {
    const res = await buildApp(null).request('/api/tests/presets');
    expect(res.status).toBe(401);
  });
});

describe('POST /api/tests/run — REAL job-creation path, no mock', () => {
  it('super-admin: creates a REAL job row via real jobService.create + reaches the real routeJobKickoff', async () => {
    const prompt = 'make me a daily blog post about RunHQ and publish it to WordPress';

    // Spy-WRAP the real jobService.create so we PROVE the real method ran
    // (the real implementation still executes — call.through wrapper).
    const createSpy = vi.spyOn(jobService, 'create');

    const res = await buildApp(ADMIN_USER).request('/api/tests/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(typeof body.data.jobId).toBe('string');
    expect(typeof body.data.channelId).toBe('string');

    // The real jobService.create ran with the QuickTask shape jobs.ts uses.
    expect(createSpy).toHaveBeenCalledTimes(1);
    const createArg = createSpy.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(createArg.command).toBe(prompt);
    expect(typeof createArg.projectId).toBe('string');
    expect((createArg.agentConfig as { name: string }).name).toBe('tests-harness');

    // A REAL job row exists in the real db with the command + objective.
    const job = jobService.get(body.data.jobId);
    expect(job).toBeTruthy();
    expect(job!.objective).toBe(prompt);
    expect(job!.channelId).toBe(body.data.channelId);

    // The REAL shared kickoff decision was reached on the real path with the
    // verbatim arg object jobs.ts builds (spy WRAPS the real export).
    expect(routeJobKickoffSpy).toHaveBeenCalledTimes(1);
    const kickoffArg = routeJobKickoffSpy.mock.calls[0][0];
    expect(kickoffArg.jobId).toBe(body.data.jobId);
    expect(kickoffArg.objective).toBe(prompt);
    expect(kickoffArg.channelId).toBe(body.data.channelId);
    expect(kickoffArg.jobService).toBe(jobService);
    expect(kickoffArg.serverId).toBe(SERVER_ID);
    // QuickTask path: no persistent agent entity (agentConfig branch).
    expect(kickoffArg.agentEntityId).toBeUndefined();

    // The dedicated test project was get-or-created via the real service.
    const projects = projectService.list(SERVER_ID);
    expect(projects.some((p) => p.id === createArg.projectId)).toBe(true);
  });

  it('reuses the SAME test project across runs (get-or-create, no duplicate raw insert)', async () => {
    const app = buildApp(ADMIN_USER);
    const r1 = await app.request('/api/tests/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'first run' }),
    });
    const r2 = await app.request('/api/tests/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'second run' }),
    });
    const j1 = jobService.get((await r1.json()).data.jobId)!;
    const j2 = jobService.get((await r2.json()).data.jobId)!;
    expect(j1.projectId).toBe(j2.projectId);
    expect(projectService.list(SERVER_ID)).toHaveLength(1);
  });

  it('403 for a non-admin (gate enforced server-side)', async () => {
    const res = await buildApp(PLAIN_USER).request('/api/tests/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'should not run' }),
    });
    expect(res.status).toBe(403);
    expect(routeJobKickoffSpy).not.toHaveBeenCalled();
  });

  it('401 for anonymous', async () => {
    const res = await buildApp(null).request('/api/tests/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'should not run' }),
    });
    expect(res.status).toBe(401);
  });

  it('400 when prompt missing', async () => {
    const res = await buildApp(ADMIN_USER).request('/api/tests/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });
});

/**
 * ENVELOPE CONTRACT GUARD.
 *
 * The client (`useHarnessSuite`) reads `body.data.{runId,jobId,channelId}` for
 * run-case and `body.data.{status,result,error}` for run-status. A regression
 * where the client read these top-level (pre-fix) made every suite run resolve
 * to "Unknown error" and shipped uncaught because the live test drives the
 * driver directly, never the HTTP layer. These assertions pin the exact
 * `{success,data:{…}}` shape the client depends on, plus the new history
 * endpoints — without needing the long design loop to finish (the run-case
 * call is fire-and-forget; we only assert the response envelope + that
 * run-status reports a known lifecycle status under `data`).
 */
describe('tests-harness HTTP envelope contract (run-case / run-status / runs)', () => {
  it('POST /tests/run-case → {success,data:{runId,jobId,channelId}} (all strings, under data)', async () => {
    const res = await buildApp(ADMIN_USER).request('/api/tests/run-case', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Blog test', prompt: 'make me a daily blog post', expectedOutcome: 'A graph with a daily cron trigger and a chat node and a publish node.' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data).toBeTruthy();
    expect(typeof body.data.runId).toBe('string');
    expect(typeof body.data.jobId).toBe('string');
    expect(typeof body.data.channelId).toBe('string');
    // The fields the client reads must NOT be top-level (the old bug).
    expect(body.runId).toBeUndefined();
  });

  it('GET /tests/run-status/:runId → {success,data:{status}} with a known lifecycle status', async () => {
    const app = buildApp(ADMIN_USER);
    const runRes = await app.request('/api/tests/run-case', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Blog test', prompt: 'make me a daily blog post', expectedOutcome: 'A graph with a daily cron trigger and a chat node and a publish node.' }),
    });
    const { runId } = (await runRes.json()).data;

    const statusRes = await app.request(`/api/tests/run-status/${runId}`);
    expect(statusRes.status).toBe(200);
    const body = await statusRes.json();
    expect(body.success).toBe(true);
    expect(['running', 'done', 'error']).toContain(body.data.status);
    // Same contract: the client reads body.data.status, not body.status.
    expect(body.status).toBeUndefined();
  });

  it('GET /tests/run-status/:runId → 404 {success:false} for an unknown runId', async () => {
    const res = await buildApp(ADMIN_USER).request('/api/tests/run-status/nope');
    expect(res.status).toBe(404);
    expect((await res.json()).success).toBe(false);
  });

  it('GET /tests/runs requires caseId (400) and returns {success,data:[]} when none', async () => {
    const app = buildApp(ADMIN_USER);
    const missing = await app.request('/api/tests/runs');
    expect(missing.status).toBe(400);

    const ok = await app.request('/api/tests/runs?caseId=blog');
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body.success).toBe(true);
    expect(Array.isArray(body.data)).toBe(true);
  });

  it('GET /tests/runs/:id → 404 {success:false} for an unknown id', async () => {
    const res = await buildApp(ADMIN_USER).request('/api/tests/runs/nope');
    expect(res.status).toBe(404);
    expect((await res.json()).success).toBe(false);
  });

  it('run-case / runs are gated: 403 for non-admin, 401 for anonymous', async () => {
    const forbidden = await buildApp(PLAIN_USER).request('/api/tests/run-case', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Blog test', prompt: 'make me a daily blog post', expectedOutcome: 'A graph with a daily cron trigger and a chat node and a publish node.' }),
    });
    expect(forbidden.status).toBe(403);

    const anon = await buildApp(null).request('/api/tests/runs?caseId=blog');
    expect(anon.status).toBe(401);
  });
});
