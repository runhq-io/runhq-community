import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import type { RouteDeps, Variables } from './deps.js';

/**
 * Regression: a merged ticket never became deployed.
 *
 * A ticket was created from a project's task channel, its PR merged, and a
 * successful production deploy shipped the merge commit — but the ticket stayed
 * at `merged` while tickets created later read `deployed`. The deploy's
 * promotion sweep lists the cloud's tasks BY PROJECT, and this task had no
 * project on the cloud: every client creation path sends only `channelId`, and
 * `POST /todos` forwarded `workspaceProjectId: null` even though the channel
 * belongs to a project. A later `PATCH` then wrote `''` (the local execution
 * state stores "no project" as an empty string, and `?? null` lets it through).
 *
 * The task's project is knowable at creation — it is the channel's project —
 * so the route must resolve it, and an empty string must never be forwarded
 * as a project id.
 */

const createTask = vi.fn(async (body: Record<string, unknown>) => ({
  id: 'task_1',
  serverId: 'ws_test',
  workspaceProjectId: body.workspaceProjectId ?? null,
  workspaceChannelId: body.workspaceChannelId ?? null,
  createdAt: new Date().toISOString(),
}));
const updateTask = vi.fn(async (_taskId: string, _body: Record<string, unknown>) => ({ id: 'task_1' }));
const addActivity = vi.fn(async (_taskId: string, input: Record<string, unknown>) => ({
  id: 'act_1',
  taskId: 'task_1',
  type: input.type,
  metadata: input.metadata ?? null,
  content: null,
  createdAt: new Date().toISOString(),
  createdByType: 'member',
}));

/** The single existing task under test, mutated per case. */
let existingTodo = { projectId: '' as string | null, channelId: 'ch_proj' as string | null };

vi.mock('../../services/WorkspaceTaskReadService.js', () => ({
  WorkspaceTaskReadService: class {
    async get(id: string) {
      if (id !== 'todo_1') return null;
      return {
        id: 'todo_1',
        canonicalTaskId: 'task_1',
        title: 'input height based on user',
        description: null,
        status: 'merged',
        projectId: existingTodo.projectId,
        channelId: existingTodo.channelId,
        createdBy: 'user_1',
        visibility: 'private',
        isPublished: true,
        commentsDisabled: false,
        type: 'regular',
      };
    }
  },
}));

const { createTodoRoutes } = await import('./todos.js');

/** Two task channels: one owned by a project, one free-standing. */
const CHANNELS: Record<string, { id: string; projectId: string | null; todoConfig?: unknown }> = {
  ch_proj: { id: 'ch_proj', projectId: 'proj_1' },
  ch_free: { id: 'ch_free', projectId: null },
};

/** The task channels a project got at creation (DEFAULT_PROJECT_CHANNELS). */
let TODO_CHANNELS: Array<{ id: string; projectId: string | null; type?: string; name?: string }> = [{ id: 'ch_proj', projectId: 'proj_1' }];
const createChannel = vi.fn((input: { name: string; type: string; projectId: string }) => {
  const ch = { id: `ch_new_${input.projectId}`, projectId: input.projectId, type: input.type, name: input.name };
  TODO_CHANNELS.push(ch);
  return ch;
});
const emit = vi.fn();

function buildApp() {
  const deps = {
    config: { authMode: 'token', serverId: 'ws_test', dataDir: '/tmp/runhq-test', cloudApiUrl: null, serverToken: null },
    db: {},
    roleService: { resolveAgentPermissions: () => ({ manage_todos: true, administrator: true }) },
    canonicalTaskApi: { createTask, updateTask, addActivity },
    todoService: {
      ensureCanonicalTaskExecutionState: () => ({ todoId: 'todo_1' }),
      getCanonicalTaskExecutionState: () => ({ todoId: 'todo_1' }),
      updateCanonicalTaskExecutionState: vi.fn(),
    },
    projectService: {
      get: (id: string) => (id === 'proj_1' || id === 'proj_bare' ? { id, name: 'RunHQ', deployConfig: { environments: [] } } : null),
    },
    eventBus: { emit },
    channelService: {
      get: (id: string) => CHANNELS[id] ?? null,
      list: (_serverId: string, opts?: { projectId?: string; type?: string }) =>
        opts?.type === 'todo' ? TODO_CHANNELS.filter((ch) => ch.projectId === opts.projectId) : [],
      create: createChannel,
    },
    agentEntityService: {},
    serverSettingsService: {},
  } as unknown as RouteDeps;

  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'user_1');
    c.set('userName', 'p2');
    c.set('isOwner', true);
    await next();
  });
  app.route('/api', createTodoRoutes(deps));
  return app;
}

async function post(body: Record<string, unknown>) {
  return buildApp().request('/api/todos', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function patch(body: Record<string, unknown>) {
  return buildApp().request('/api/todos/todo_1', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  createTask.mockClear();
  updateTask.mockClear();
  addActivity.mockClear();
  createChannel.mockClear();
  emit.mockClear();
  TODO_CHANNELS = [{ id: 'ch_proj', projectId: 'proj_1' }];
  existingTodo = { projectId: '', channelId: 'ch_proj' };
});

describe('POST /todos — the task belongs to its channel\'s project', () => {
  it('stamps the channel\'s project when the client sends only channelId', async () => {
    const res = await post({ channelId: 'ch_proj', title: 'input height based on user' });

    expect(res.status).toBe(201);
    expect(createTask).toHaveBeenCalledTimes(1);
    expect(createTask.mock.calls[0][0]).toMatchObject({ workspaceProjectId: 'proj_1', workspaceChannelId: 'ch_proj' });
  });

  it('keeps an explicit projectId over the channel\'s', async () => {
    await post({ channelId: 'ch_proj', projectId: 'proj_explicit', title: 'x' });

    expect(createTask.mock.calls[0][0]).toMatchObject({ workspaceProjectId: 'proj_explicit' });
  });

  it('sends null (never an empty string) for a channel that has no project', async () => {
    await post({ channelId: 'ch_free', title: 'x' });

    expect(createTask.mock.calls[0][0].workspaceProjectId).toBeNull();
  });

  it('treats an empty-string projectId as unset and falls back to the channel', async () => {
    await post({ channelId: 'ch_proj', projectId: '', title: 'x' });

    expect(createTask.mock.calls[0][0]).toMatchObject({ workspaceProjectId: 'proj_1' });
  });
});

describe('POST /todos — a task filed against a project lands on its task list', () => {
  it('files a projectId-only task in the project\'s task channel', async () => {
    // A project created a moment ago: the client has not heard of its task
    // channel yet, so it can only name the project.
    const res = await post({ projectId: 'proj_1', title: 'a todo app' });

    expect(res.status).toBe(201);
    expect(createTask.mock.calls[0][0]).toMatchObject({ workspaceProjectId: 'proj_1', workspaceChannelId: 'ch_proj' });
  });

  it('keeps an explicit channel over the project\'s default', async () => {
    await post({ projectId: 'proj_1', channelId: 'ch_free', title: 'x' });

    expect(createTask.mock.calls[0][0]).toMatchObject({ workspaceChannelId: 'ch_free' });
  });

  it('gives a project left without a ticket list its list back, and files the ticket there', async () => {
    const res = await post({ projectId: 'proj_bare', title: 'Fix failing tests' });

    expect(res.status).toBe(201);
    expect(createChannel).toHaveBeenCalledTimes(1);
    expect(createChannel.mock.calls[0][0]).toMatchObject({ type: 'todo', projectId: 'proj_bare', serverId: 'ws_test' });
    expect(emit).toHaveBeenCalledWith('channel:change', expect.objectContaining({ id: 'ch_new_proj_bare' }), 'created');
    expect(createTask.mock.calls[0][0]).toMatchObject({ workspaceProjectId: 'proj_bare', workspaceChannelId: 'ch_new_proj_bare' });

    // The next ticket goes to the same list: it is made once.
    await post({ projectId: 'proj_bare', title: 'Improve test output' });
    expect(createChannel).toHaveBeenCalledTimes(1);
    expect(createTask.mock.calls[1][0]).toMatchObject({ workspaceChannelId: 'ch_new_proj_bare' });
  });

  it('makes no list for a project this workspace does not have', async () => {
    await post({ projectId: 'proj_none', title: 'x' });

    expect(createChannel).not.toHaveBeenCalled();
    expect(createTask.mock.calls[0][0].workspaceChannelId).toBeNull();
  });
});

describe('PATCH /todos/:id — never forwards an empty-string project', () => {
  it('resolves through the channel when the local state has no project', async () => {
    // The local execution-state row stores "no project" as '' (NOT NULL column).
    existingTodo = { projectId: '', channelId: 'ch_proj' };

    const res = await patch({ title: 'renamed' });

    expect(res.status).toBe(200);
    expect(updateTask.mock.calls[0][1]).toMatchObject({ workspaceProjectId: 'proj_1', workspaceProjectName: 'RunHQ' });
  });

  it('sends null when neither the task nor its channel has a project', async () => {
    existingTodo = { projectId: '', channelId: 'ch_free' };

    await patch({ title: 'renamed' });

    expect(updateTask.mock.calls[0][1].workspaceProjectId).toBeNull();
  });

  it('keeps the task\'s own project when it has one', async () => {
    existingTodo = { projectId: 'proj_own', channelId: 'ch_proj' };

    await patch({ title: 'renamed' });

    expect(updateTask.mock.calls[0][1].workspaceProjectId).toBe('proj_own');
  });

  it('an explicit projectId in the body wins', async () => {
    existingTodo = { projectId: 'proj_own', channelId: 'ch_proj' };

    await patch({ projectId: 'proj_moved' });

    expect(updateTask.mock.calls[0][1].workspaceProjectId).toBe('proj_moved');
  });
});
