/**
 * The `task_status` tool is the agent-facing twin of the human status picker,
 * and it had the same hole: it wrote whatever status the agent named. An agent
 * wrapping up on a ticket the deploy pipeline had already promoted would report
 * "done" and silently un-ship it — a shipping fact no later deploy can restore.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const updateTask = vi.fn(async (_taskId: string, _body: Record<string, unknown>) => ({ id: 'task_1' }));
const addActivity = vi.fn(async () => ({
  id: 'act_1', taskId: 'task_1', type: 'status_change', metadata: null, content: null,
  createdAt: new Date().toISOString(),
}));

let taskStatus = 'deployed:denv_prod';

vi.mock('./WorkspaceTaskReadService.js', () => ({
  WorkspaceTaskReadService: class {
    async get(id: string) {
      if (id !== 'todo_1') return null;
      return { id: 'todo_1', canonicalTaskId: 'task_1', title: 'Fix failing tests', status: taskStatus, type: 'regular' };
    }
  },
}));

const { ServerToolExecutor } = await import('./ServerToolExecutor.js');

function makeExecutor() {
  return new ServerToolExecutor('agent_test', 'job_1', {
    agentService: { get: () => ({ id: 'agent_test', name: 'Coder', serverId: 'srv_test' }) },
    config: { dataDir: '/tmp' },
    todoService: { getCanonicalTaskExecutionState: () => ({ todoId: 'todo_1' }) },
    canonicalTaskApi: { updateTask, addActivity },
    eventBus: { emit: vi.fn() },
  } as never);
}

beforeEach(() => {
  updateTask.mockClear();
  addActivity.mockClear();
  taskStatus = 'deployed:denv_prod';
});

describe('task_status tool', () => {
  it('refuses to un-ship a deployed task and tells the agent why', async () => {
    const result = await makeExecutor().execute('task_status', { task_id: 'todo_1', status: 'done' });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/already deployed:denv_prod/i);
    expect(result.error).toMatch(/left unchanged/i);
    expect(result.error).toMatch(/in_progress/);
    expect(updateTask).not.toHaveBeenCalled();
    expect(addActivity).not.toHaveBeenCalled();
  });

  it('still lets an agent reopen a shipped task for more work', async () => {
    await makeExecutor().execute('task_status', { task_id: 'todo_1', status: 'in_progress' });

    expect(updateTask).toHaveBeenCalledWith('task_1', { status: 'in_progress' });
  });

  it('advances an in-flight task exactly as before', async () => {
    taskStatus = 'in_progress';
    await makeExecutor().execute('task_status', { task_id: 'todo_1', status: 'done' });

    expect(updateTask).toHaveBeenCalledWith('task_1', { status: 'done' });
  });

  it('writes no status_change when the status is unchanged ("In progress → In progress")', async () => {
    taskStatus = 'in_progress';
    const result = await makeExecutor().execute('task_status', { task_id: 'todo_1', status: 'in_progress' });

    expect(result.success).toBe(true);
    expect(result.message).toMatch(/already in_progress/);
    expect(updateTask).not.toHaveBeenCalled();
    expect(addActivity).not.toHaveBeenCalled();
  });
});
