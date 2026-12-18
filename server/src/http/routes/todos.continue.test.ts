/**
 * POST /api/todos/:id/continue — write on a task and have its job carry on.
 *
 * Regression: a shipped task's fix was wrong. Its job had closed and been
 * archived after the deploy, the task's only composer recorded a comment that
 * no coder ever read, and the conversation that did the work was unreachable.
 * Writing on the task is now how that work continues: the comment is kept on
 * the task, and the same words resume the job's coder.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { RouteDeps, Variables } from './deps.js';
import { initDb, closeDb } from '../../db/index.js';
import { JobService } from '../../services/JobService.js';

const addComment = vi.fn(async (taskId: string, input: { content: string }) => ({
  id: 'cmt_1',
  taskId,
  content: input.content,
  attachments: [],
  createdById: 'user_1',
  createdByName: 'Admin',
  createdAt: new Date().toISOString(),
}));

/** The task's linked job, set per case (null = a task nothing has worked). */
let taskJobId: string | null = null;

vi.mock('../../services/WorkspaceTaskReadService.js', () => ({
  WorkspaceTaskReadService: class {
    async get(id: string) {
      if (id !== 'todo_1') return null;
      return {
        id: 'todo_1',
        canonicalTaskId: 'task_1',
        title: 'Missing eye icon to view CC details',
        status: 'deployed:denv_prod',
        jobId: taskJobId,
        createdBy: 'user_2',
        visibility: 'private',
        commentsDisabled: false,
      };
    }
  },
}));

const { createTodoRoutes } = await import('./todos.js');

const CODER_GRAPH = {
  nodes: [
    { id: 'trigger_cm_terminal_1', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'chat-message' } },
    { id: 'terminal_1', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'claude', liveCoder: { kind: 'claude' } } },
  ],
  edges: [],
};

function buildApp(permissions: Record<string, boolean> = { manage_jobs: true, manage_todos: true }) {
  const db = initDb({ path: ':memory:' });
  const jobService = new JobService(db);
  const job = jobService.create({ agentId: 'ae_1', projectId: 'p1', todoId: 'todo_1', name: 'eye icon' }, 'ws_test');
  jobService.setChannelId(job.id, 'agent_chan_1');
  const fireChatMessage = vi.fn(async () => 'run_1');
  const addConversationMessage = vi.fn(() => ({ id: 'cm_1' }));
  const deps = {
    config: { authMode: 'token', serverId: 'ws_test', dataDir: '/tmp/runhq-test', cloudApiUrl: null, serverToken: null },
    db,
    roleService: { resolveAgentPermissions: () => permissions },
    canonicalTaskApi: { addComment },
    todoService: { getCanonicalTaskExecutionState: () => ({ todoId: 'todo_1' }) },
    jobService,
    eventBus: { emit: vi.fn() },
    channelService: { addConversationMessage, addChatMessage: vi.fn(() => ({ id: 'cm_1' })) },
    agentEntityService: {},
    serverSettingsService: {},
    workflowSubsystem: {
      triggerRouter: { fireChatMessage, fireWidgetMessage: vi.fn(async () => null) },
      workflowSvc: {
        getJobWorkflow: () => ({ definition: CODER_GRAPH }),
        getForAgent: () => null,
        forkForJob: () => ({ definition: CODER_GRAPH }),
        saveJobWorkflow: vi.fn(),
      },
    },
  } as unknown as RouteDeps;

  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'user_1');
    c.set('userName', 'Admin');
    c.set('isOwner', !!permissions.administrator);
    await next();
  });
  app.route('/api', createTodoRoutes(deps));
  return { app, jobService, job, fireChatMessage, addConversationMessage };
}

const send = (app: Hono<{ Variables: Variables }>, body: unknown) =>
  app.request('/api/todos/todo_1/continue', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('POST /api/todos/:id/continue', () => {
  let ctx: ReturnType<typeof buildApp>;
  beforeEach(() => {
    addComment.mockClear();
    ctx = buildApp();
    taskJobId = ctx.job.id;
  });
  afterEach(() => closeDb());

  it('keeps the comment on the task and resumes the archived job with it', async () => {
    ctx.jobService.updateStatus(ctx.job.id, 'completed', { statusSummary: 'Task complete' });
    ctx.jobService.archive(ctx.job.id, { kind: 'deployed_threshold', canonicalTaskId: 'task_1', taskStatus: 'deployed:denv_prod', environmentId: 'denv_prod', environmentName: 'production', thresholdMs: 1 });

    const res = await send(ctx.app, { content: 'Still no eye icon for Queen Bee' });

    expect(res.status).toBe(201);
    const { data } = await res.json();
    expect(addComment).toHaveBeenCalledWith('task_1', expect.objectContaining({ content: 'Still no eye icon for Queen Bee' }));
    expect(data.comment).toMatchObject({ id: 'cmt_1', type: 'comment', content: 'Still no eye icon for Queen Bee' });
    expect(data.job).toMatchObject({ jobId: ctx.job.id, dispatched: true });
    expect(ctx.fireChatMessage).toHaveBeenCalledWith(expect.objectContaining({
      jobId: ctx.job.id,
      message: 'Still no eye icon for Queen Bee',
    }));
    expect(ctx.jobService.get(ctx.job.id)?.archivedAt).toBeNull();
  });

  it('refuses a task with no job before recording anything', async () => {
    taskJobId = null;
    const res = await send(ctx.app, { content: 'hello' });
    expect(res.status).toBe(409);
    expect(addComment).not.toHaveBeenCalled();
  });

  it('refuses a caller who may not drive jobs before recording anything', async () => {
    closeDb();
    ctx = buildApp({ manage_todos: true });
    taskJobId = ctx.job.id;
    const res = await send(ctx.app, { content: 'hello' });
    expect(res.status).toBe(403);
    expect(addComment).not.toHaveBeenCalled();
    expect(ctx.fireChatMessage).not.toHaveBeenCalled();
  });

  it('400s on an empty message without driving the job', async () => {
    const res = await send(ctx.app, { content: '   ' });
    expect(res.status).toBe(400);
    expect(ctx.fireChatMessage).not.toHaveBeenCalled();
  });
});
