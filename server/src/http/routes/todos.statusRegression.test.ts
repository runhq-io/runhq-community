import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import type { RouteDeps, Variables } from './deps.js';

/**
 * Regression: a task was silently un-deployed.
 *
 * A deploy promoted two tasks to `deployed:<env>`; a minute later a
 * member picked "Done" for each from the task list's status menu. `PATCH
 * /todos/:id` forwarded that verbatim, so the shipping fact was overwritten —
 * and because the next deploy's promotion sweep only picks up tasks at or past
 * `merged`, nothing could ever restore it. The tasks read "Done" forever while
 * their PRs were merged and deployed.
 *
 * The move is still permitted — a user may decide a shipped task is only "Done"
 * after all — but never on an unconfirmed request, because it cannot be undone.
 */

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

/** Current canonical status of the single task under test, mutated per case. */
let taskStatus = 'deployed:denv_prod';

vi.mock('../../services/WorkspaceTaskReadService.js', () => ({
  WorkspaceTaskReadService: class {
    async get(id: string) {
      if (id !== 'todo_1') return null;
      return {
        id: 'todo_1',
        canonicalTaskId: 'task_1',
        title: 'Fix failing tests blocking deploy to production',
        description: null,
        status: taskStatus,
        projectId: 'proj_1',
        channelId: null,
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

function buildApp() {
  const deps = {
    config: { authMode: 'token', serverId: 'ws_test', dataDir: '/tmp/runhq-test', cloudApiUrl: null, serverToken: null },
    db: {},
    roleService: { resolveAgentPermissions: () => ({ manage_todos: true, administrator: true }) },
    canonicalTaskApi: { updateTask, addActivity },
    todoService: {
      getCanonicalTaskExecutionState: () => ({ todoId: 'todo_1' }),
      updateCanonicalTaskExecutionState: vi.fn(),
    },
    projectService: {
      get: () => ({
        id: 'proj_1',
        name: 'Optimization',
        deployConfig: { environments: [{ id: 'denv_stg', name: 'staging' }, { id: 'denv_prod', name: 'production' }] },
      }),
    },
    eventBus: { emit: vi.fn() },
    channelService: {},
    agentEntityService: {},
    serverSettingsService: {},
  } as unknown as RouteDeps;

  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'user_1');
    c.set('userName', 'Dmitriy Petrov');
    c.set('isOwner', true);
    await next();
  });
  app.route('/api', createTodoRoutes(deps));
  return app;
}

async function patchStatus(status: string, confirm?: boolean) {
  return buildApp().request('/api/todos/todo_1', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(confirm === undefined ? { status } : { status, confirmStatusRegression: confirm }),
  });
}

/** The status the route actually persisted to the canonical task. */
function persistedStatus(): unknown {
  return updateTask.mock.calls[0]?.[1]?.status;
}

beforeEach(() => {
  updateTask.mockClear();
  addActivity.mockClear();
  taskStatus = 'deployed:denv_prod';
});

describe('PATCH /todos/:id status regressions', () => {
  it('refuses to un-deploy a shipped task on an unconfirmed request', async () => {
    const res = await patchStatus('done');

    expect(res.status).toBe(409);
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('names what would be lost so the caller can prompt', async () => {
    const body = await (await patchStatus('done')).json() as {
      code: string; error: string; data: { from: string; to: string; fromLabel: string; toLabel: string };
    };

    expect(body.code).toBe('status_regression_unconfirmed');
    expect(body.error).toContain('Deployed → production');
    expect(body.error).toContain('no future deploy will restore it');
    expect(body.data).toEqual({
      from: 'deployed:denv_prod', to: 'done', fromLabel: 'Deployed → production', toLabel: 'Done',
    });
  });

  it('records no status_change activity for a refused request', async () => {
    await patchStatus('done');

    expect(addActivity).not.toHaveBeenCalled();
  });

  it('applies the change once the caller confirms it', async () => {
    const res = await patchStatus('done', true);

    expect(res.status).toBe(200);
    expect(persistedStatus()).toBe('done');
    expect(addActivity.mock.calls.map((call) => (call[1] as { type: string }).type)).toContain('status_change');
  });

  it('never forwards the confirmation flag to the canonical task', async () => {
    await patchStatus('done', true);

    expect(updateTask.mock.calls[0]?.[1]).not.toHaveProperty('confirmStatusRegression');
  });

  it('does not prompt for reopening a shipped task — that is an ordinary edit', async () => {
    const res = await patchStatus('in_progress');

    expect(res.status).toBe(200);
    expect(persistedStatus()).toBe('in_progress');
  });

  it('does not prompt for cancelling a shipped task', async () => {
    await patchStatus('cancelled');
    expect(persistedStatus()).toBe('cancelled');
  });

  it('does not prompt for an ordinary forward completion', async () => {
    taskStatus = 'in_progress';
    await patchStatus('done');
    expect(persistedStatus()).toBe('done');
  });

  // Re-asserting the CURRENT status must reach the canonical task, unprompted
  // and with the status on the wire: the job header's "Mark ready" re-sends
  // `done` on an already-done task, and the BE decides the PR action from that
  // status — it is what un-drafts a pull request opened after the task first
  // reached done. It is not a status change, so no status_change activity.
  it('forwards a re-asserted equal status (done → done) without prompting or logging a change', async () => {
    taskStatus = 'done';
    const res = await patchStatus('done');

    expect(res.status).toBe(200);
    expect(persistedStatus()).toBe('done');
    expect(addActivity.mock.calls.map((call) => (call[1] as { type: string }).type)).not.toContain('status_change');
  });

  it('refuses to let a staging deploy status overwrite production unconfirmed', async () => {
    const res = await patchStatus('deployed:denv_stg');

    expect(res.status).toBe(409);
    expect(updateTask).not.toHaveBeenCalled();
  });
});
