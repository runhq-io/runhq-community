/**
 * POST /todos/:id/suggest-assignment — the seam between the server-wide
 * `defaultTaskUseWorktree` setting and the AI suggestion helper.
 *
 * The route must read the setting and hand it to `suggestAgentForTodo`, so a
 * workspace that opted out of isolated branches never has the AI decide the
 * worktree question on its behalf.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { RouteDeps, Variables } from './deps.js';
import type { Config } from '../../config.js';

const suggestAgentForTodo = vi.fn();
vi.mock('../../services/suggestAgentForTodo.js', () => ({
  suggestAgentForTodo: (...args: unknown[]) => suggestAgentForTodo(...args),
}));

const TODO = { id: 'todo_1', title: 'Fix the bug', status: 'pending', canonicalTaskId: null };

vi.mock('../../services/WorkspaceTaskReadService.js', () => ({
  WorkspaceTaskReadService: vi.fn().mockImplementation(function () { return {
    get: vi.fn(async (id: string) => (id === TODO.id ? TODO : null)),
  }; }),
}));

vi.mock('../../services/TaskAttachmentStorageService.js', () => ({
  TaskAttachmentStorageService: vi.fn().mockImplementation(function () { return {}; }),
}));

vi.mock('../../services/TaskAttachmentMaterializationService.js', () => ({
  TaskAttachmentMaterializationService: vi.fn().mockImplementation(function () { return {}; }),
}));

const { createTodoRoutes } = await import('./todos.js');

const SERVER_ID = 'ws_suggest_test';

const AGENTS = [{ id: 'a1', name: 'Coder' }, { id: 'a2', name: 'Support' }];

/** Mount the real route factory over a settings service with the given defaults. */
function buildApp(defaultTaskUseWorktree: boolean, defaultJobAgentId: string | null = null): Hono<{ Variables: Variables }> {
  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'member_1');
    c.set('isOwner', true);
    await next();
  });

  const deps = {
    config: { serverId: SERVER_ID, dataDir: '/tmp', apiUrl: 'https://api.example.com', cloudApiUrl: null } as unknown as Config,
    db: {},
    roleService: { resolveAgentPermissions: () => ({ manage_todos: true, administrator: true }) },
    canonicalTaskApi: {},
    todoService: {},
    agentEntityService: {
      list: vi.fn(() => AGENTS),
      get: vi.fn((id: string) => AGENTS.find((a) => a.id === id) ?? null),
    },
    serverSettingsService: {
      getDefaultTaskUseWorktree: vi.fn(() => defaultTaskUseWorktree),
      getDefaultJobAgentId: vi.fn(() => defaultJobAgentId),
    },
    channelService: {},
    agentService: {},
  } as unknown as RouteDeps;

  app.route('/api', createTodoRoutes(deps));
  return app;
}

/** The `deps` object the route handed to suggestAgentForTodo. */
function helperDeps(): { worktreeSuggestionEnabled?: boolean } {
  return suggestAgentForTodo.mock.calls[0][3];
}

beforeEach(() => {
  suggestAgentForTodo.mockReset();
  suggestAgentForTodo.mockResolvedValue({ agentId: 'a1', command: 'Proceed with implementation', useWorktree: false });
});

describe('POST /todos/:id/suggest-assignment — worktree gate', () => {
  it('passes worktreeSuggestionEnabled=false when the server default is disabled', async () => {
    const res = await buildApp(false).request('/api/todos/todo_1/suggest-assignment', { method: 'POST' });

    expect(res.status).toBe(200);
    expect(suggestAgentForTodo).toHaveBeenCalledTimes(1);
    expect(helperDeps().worktreeSuggestionEnabled).toBe(false);
  });

  it('passes worktreeSuggestionEnabled=true when the server default is enabled', async () => {
    const res = await buildApp(true).request('/api/todos/todo_1/suggest-assignment', { method: 'POST' });

    expect(res.status).toBe(200);
    expect(helperDeps().worktreeSuggestionEnabled).toBe(true);
  });

  it('returns the helper suggestion to the caller', async () => {
    suggestAgentForTodo.mockResolvedValue({ agentId: 'a1', command: 'Proceed', useWorktree: false });

    const res = await buildApp(false).request('/api/todos/todo_1/suggest-assignment', { method: 'POST' });

    const body = await res.json() as { success: boolean; data: { useWorktree: boolean } };
    expect(body.success).toBe(true);
    expect(body.data.useWorktree).toBe(false);
  });

  it('offers every agent when no job agent is set', async () => {
    const res = await buildApp(false).request('/api/todos/todo_1/suggest-assignment', { method: 'POST' });

    expect(res.status).toBe(200);
    expect(suggestAgentForTodo).toHaveBeenCalledTimes(1);
    expect(suggestAgentForTodo.mock.calls[0][1]).toEqual(AGENTS);
  });

  it('offers only the job agent when one is set', async () => {
    const res = await buildApp(false, 'a2').request('/api/todos/todo_1/suggest-assignment', { method: 'POST' });

    expect(res.status).toBe(200);
    expect(suggestAgentForTodo).toHaveBeenCalledTimes(1);
    expect(suggestAgentForTodo.mock.calls[0][1]).toEqual([AGENTS[1]]);
  });
});
