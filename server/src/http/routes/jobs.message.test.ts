/**
 * POST /api/jobs/:id/message — put a message into a job's chat and drive its
 * coder, resuming one that is not running.
 *
 * The bug this covers: the chat assistant could only talk to a job whose coder
 * process happened to be alive, so "continue there" on a finished job ended in
 * "press Resume yourself". Driving the coder is the server's job, and it is the
 * same chat-message trigger a person's own message fires.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, closeDb } from '../../db/index.js';
import { JobService } from '../../services/JobService.js';
import { createJobRoutes } from './jobs.js';
import { TriggerRouter } from '../../workflow/triggerRouter.js';

/**
 * A stand-in for the reason an automatic sweep gives. `archive()` requires one,
 * so every archive in these tests names itself the way production does.
 */
const SWEEP_REASON = {
  kind: 'deploy_promotion',
  environmentId: 'denv_test',
  environmentName: 'production',
  deployId: 'dep_test',
  commitSha: 'abc1234',
  gitBranch: 'ticket-test',
  triggeredByUserId: null,
} as const;


const CODER_GRAPH = {
  nodes: [
    { id: 'trigger_cm_terminal_1', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'chat-message' } },
    { id: 'terminal_1', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'claude', liveCoder: { kind: 'claude' } } },
  ],
  edges: [],
};

function buildApp(opts: { runId?: string | null } = {}) {
  const db = initDb({ path: ':memory:' });
  const jobService = new JobService(db);
  const job = jobService.create({ agentId: 'ae_1', projectId: 'p1', name: 'tool library' }, 'ws_msg_test');
  jobService.setChannelId(job.id, 'agent_chan_1');
  const emit = vi.fn();
  const fireChatMessage = vi.fn(async () => (opts.runId === undefined ? 'run_1' : opts.runId));
  const addConversationMessage = vi.fn(() => ({ id: 'cm_1' }));
  const app = createJobRoutes({
    config: { serverId: 'ws_msg_test', authMode: 'none' },
    roleService: {},
    jobService,
    eventBus: { emit },
    channelService: { addConversationMessage, addChatMessage: vi.fn(() => ({ id: 'cm_1' })) },
    workflowSubsystem: {
      triggerRouter: { fireChatMessage, fireWidgetMessage: vi.fn(async () => null) },
      workflowSvc: {
        getJobWorkflow: () => ({ definition: CODER_GRAPH }),
        getForAgent: () => null,
        forkForJob: () => ({ definition: CODER_GRAPH }),
        saveJobWorkflow: vi.fn(),
      },
    },
  } as any);
  return { app, jobService, job, emit, fireChatMessage, addConversationMessage };
}

const send = (app: ReturnType<typeof buildApp>['app'], id: string, body: unknown) =>
  app.request(`/jobs/${id}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('POST /api/jobs/:id/message', () => {
  let ctx: ReturnType<typeof buildApp>;
  beforeEach(() => { ctx = buildApp(); });
  afterEach(() => closeDb());

  it('drives the coder of a finished job — the resume the caller should never have to press', async () => {
    ctx.jobService.updateStatus(ctx.job.id, 'completed', { statusSummary: 'Task complete' });

    const res = await send(ctx.app, ctx.job.id, { text: 'enabled tools first, available in a second tab' });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toMatchObject({ jobId: ctx.job.id, channelId: 'agent_chan_1', dispatched: true });
    expect(ctx.fireChatMessage).toHaveBeenCalledWith(expect.objectContaining({
      jobId: ctx.job.id,
      message: 'enabled tools first, available in a second tab',
    }));
    // Visible where the person reads the job, not only inside the coder.
    expect(ctx.addConversationMessage).toHaveBeenCalledWith(
      'agent_chan_1', 'user', 'enabled tools first, available in a second tab', expect.anything(),
    );
    // No longer reads as finished while its coder works.
    expect(ctx.jobService.get(ctx.job.id)?.status).toBe('idle');
  });

  it('brings an archived job back into the list once its coder is driven', async () => {
    ctx.jobService.updateStatus(ctx.job.id, 'completed');
    ctx.jobService.archive(ctx.job.id, SWEEP_REASON);
    expect(ctx.jobService.get(ctx.job.id)?.archivedAt).toEqual(expect.any(Number));

    await send(ctx.app, ctx.job.id, { text: 'carry on' });

    expect(ctx.jobService.get(ctx.job.id)?.archivedAt).toBeNull();
  });

  it('reports an undelivered message instead of claiming success', async () => {
    ctx = buildApp({ runId: null });
    ctx.jobService.updateStatus(ctx.job.id, 'completed', { statusSummary: 'Task complete' });

    const res = await send(ctx.app, ctx.job.id, { text: 'carry on' });

    expect(res.status).toBe(200);
    expect((await res.json()).data.dispatched).toBe(false);
    // And the optimistic reopen is rolled back.
    expect(ctx.jobService.get(ctx.job.id)?.status).toBe('completed');
  });

  it('400s on an empty message', async () => {
    const res = await send(ctx.app, ctx.job.id, { text: '   ' });
    expect(res.status).toBe(400);
    expect(ctx.fireChatMessage).not.toHaveBeenCalled();
  });

  it('404s for an unknown job', async () => {
    const res = await send(ctx.app, 'job_missing', { text: 'hi' });
    expect(res.status).toBe(404);
  });

  it('409s for a job with no chat channel to speak into', async () => {
    const orphan = ctx.jobService.create({ agentId: 'ae_1', projectId: 'p1' }, 'ws_msg_test');
    const res = await send(ctx.app, orphan.id, { text: 'hi' });
    expect(res.status).toBe(409);
  });
});

/**
 * The same route over the REAL TriggerRouter and a workflow store that actually
 * round-trips what is saved — so the graph lookup, and the backfill a coder
 * graph older than the live-coder feature needs, are exercised rather than
 * stubbed. Only the run engine is a stub.
 */
describe('POST /api/jobs/:id/message — over the real trigger router', () => {
  function buildReal(definition: unknown) {
    const db = initDb({ path: ':memory:' });
    const jobService = new JobService(db);
    const job = jobService.create({ agentId: 'ae_1', projectId: 'p1', name: 'tool library' }, 'ws_msg_real');
    jobService.setChannelId(job.id, 'agent_chan_1');
    jobService.updateStatus(job.id, 'completed', { statusSummary: 'Task complete' });

    let stored: any = definition;
    const workflowSvc = {
      getJobWorkflow: () => ({ definition: stored }),
      getForAgent: () => null,
      forkForJob: () => ({ definition: stored }),
      saveJobWorkflow: (_jobId: string, def: unknown) => { stored = def; },
    } as any;
    const enqueue = vi.fn(() => 'run_1');
    const app = createJobRoutes({
      config: { serverId: 'ws_msg_real', authMode: 'none' },
      roleService: {},
      jobService,
      eventBus: { emit: vi.fn() },
      channelService: { addConversationMessage: vi.fn(() => ({ id: 'cm' })), addChatMessage: vi.fn(() => ({ id: 'cm' })) },
      workflowSubsystem: { triggerRouter: new TriggerRouter({ enqueue } as any, workflowSvc), workflowSvc },
    } as any);
    return { app, jobService, job, enqueue, graph: () => stored };
  }

  afterEach(() => closeDb());

  it('fires the graph\'s chat-message trigger', async () => {
    const ctx = buildReal(CODER_GRAPH);

    const res = await send(ctx.app, ctx.job.id, { text: 'carry on' });

    expect((await res.json()).data.dispatched).toBe(true);
    expect(ctx.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      jobId: ctx.job.id,
      triggerNodeId: 'trigger_cm_terminal_1',
      triggerInput: expect.objectContaining({ kind: 'chat-message', message: 'carry on' }),
    }));
  });

  it('backfills the live-coder path into a coder graph that predates it, then fires it', async () => {
    const legacy = {
      nodes: [
        { id: 'start', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'terminal_1', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'claude --resume' } },
      ],
      edges: [{ id: 'e1', source: 'start', target: 'terminal_1' }],
    };
    const ctx = buildReal(legacy);

    const res = await send(ctx.app, ctx.job.id, { text: 'carry on' });

    expect((await res.json()).data.dispatched).toBe(true);
    expect(ctx.graph().nodes.some((n: any) => n.data?.kind === 'chat-message')).toBe(true);
    expect(ctx.enqueue).toHaveBeenCalledTimes(1);
  });
});
