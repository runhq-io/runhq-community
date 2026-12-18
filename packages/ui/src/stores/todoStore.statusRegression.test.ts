/**
 * Every status picker on every surface — task rows, detail panel, job header,
 * sidebar menus, kanban drag, the mobile sheet — writes through
 * `todoStore.updateTodo`. Confirming a shipped task's un-shipping HERE is what
 * makes it impossible for a picker to bypass, which is how the original bug
 * escaped: one click in the task list overwrote `deployed:<env>` with `done`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useTodoStore, registerStatusRegressionConfirmer, type StatusRegressionRequest } from './todoStore';
import { useProjectStore } from './projectStore';

const update = vi.fn(async (_id: string, updates: Record<string, unknown>) => ({
  id: 'todo_1', status: updates.status, title: 'Fix failing tests', projectId: 'proj_1',
}));

/** What `ensureTodoBody` fetches when the store holds no row for a todo. */
const get = vi.fn(async (_id: string) => ({
  id: 'todo_1', title: 'Fix failing tests', status: 'deployed:prod', projectId: 'proj_1', description: '',
}));

function seed(status: string) {
  useProjectStore.setState({
    projects: new Map([['proj_1', {
      id: 'proj_1',
      deployConfig: { environments: [{ id: 'stg', name: 'staging' }, { id: 'prod', name: 'production' }] },
    } as never]]),
  } as never);
  useTodoStore.setState({
    todos: new Map([['todo_1', { id: 'todo_1', title: 'Fix failing tests', status, projectId: 'proj_1' } as never]]),
  } as never);
}

beforeEach(() => {
  update.mockClear();
  get.mockClear();
  (globalThis as { window?: unknown }).window = { server: { todos: { update, get } } };
  seed('deployed:prod');
});

describe('updateTodo status-regression confirmation', () => {
  it('asks before discarding a shipped status, naming what is at stake', async () => {
    let seen: StatusRegressionRequest | null = null;
    registerStatusRegressionConfirmer(async (request) => { seen = request; return true; });

    await useTodoStore.getState().updateTodo('todo_1', { status: 'done' });

    expect(seen).toEqual({
      todoId: 'todo_1',
      title: 'Fix failing tests',
      from: 'deployed:prod',
      to: 'done',
      fromLabel: 'Deployed → production',
      toLabel: 'Done',
    });
  });

  it('writes the change, flagged as confirmed, when the user says yes', async () => {
    registerStatusRegressionConfirmer(async () => true);

    await useTodoStore.getState().updateTodo('todo_1', { status: 'done' });

    expect(update).toHaveBeenCalledWith('todo_1', { status: 'done', confirmStatusRegression: true });
  });

  it('writes nothing and keeps the shipped status when the user says no', async () => {
    registerStatusRegressionConfirmer(async () => false);

    await useTodoStore.getState().updateTodo('todo_1', { status: 'done' });

    expect(update).not.toHaveBeenCalled();
    expect(useTodoStore.getState().todos.get('todo_1')?.status).toBe('deployed:prod');
  });

  it('does not ask when reopening a shipped task for more work', async () => {
    const confirmer = vi.fn(async () => true);
    registerStatusRegressionConfirmer(confirmer);

    await useTodoStore.getState().updateTodo('todo_1', { status: 'in_progress' });

    expect(confirmer).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith('todo_1', { status: 'in_progress' });
  });

  it('does not ask for an ordinary forward completion', async () => {
    seed('in_progress');
    const confirmer = vi.fn(async () => true);
    registerStatusRegressionConfirmer(confirmer);

    await useTodoStore.getState().updateTodo('todo_1', { status: 'done' });

    expect(confirmer).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith('todo_1', { status: 'done' });
  });

  // A status equal to the current one is NOT a no-op to skip: the job header's
  // "Mark ready" re-asserts `done` on an already-done task, and that write is
  // what makes the BE un-draft a pull request opened after the task first
  // reached done. Dropping equal-status writes here would break it silently.
  it('still sends a status equal to the current one (the re-assert-done un-draft signal)', async () => {
    seed('done');
    const confirmer = vi.fn(async () => true);
    registerStatusRegressionConfirmer(confirmer);

    await useTodoStore.getState().updateTodo('todo_1', { status: 'done' });

    expect(confirmer).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith('todo_1', { status: 'done' });
  });

  it('does not ask for a non-status edit', async () => {
    const confirmer = vi.fn(async () => true);
    registerStatusRegressionConfirmer(confirmer);

    await useTodoStore.getState().updateTodo('todo_1', { title: 'Renamed' });

    expect(confirmer).not.toHaveBeenCalled();
  });

  /**
   * A shipped ticket is SETTLED, and a lean hydration keeps rows for only the
   * most recent slice of settled history — so the row behind a status picker is
   * routinely absent. It used to be read as "no such task": the guard never
   * ran, the write went out unconfirmed, the server refused it as a regression,
   * and the refusal was swallowed. The picker (the job row's "Update Status"
   * submenu, which has nothing but an id) then reported a change that had not
   * happened.
   */
  describe('when the ticket\'s row is not loaded', () => {
    /** The lean store's view of an old shipped ticket: an index entry, no row. */
    const seedIndexOnly = () => {
      seed('deployed:prod');
      useTodoStore.setState({
        todos: new Map(),
        todoIndex: new Map([['todo_1', { id: 'todo_1', channelId: 'ch_1', status: 'deployed:prod', isArchived: false, updatedAt: 1 } as never]]),
      } as never);
    };

    it('loads the row and still asks before discarding the shipped status', async () => {
      seedIndexOnly();
      let seen: StatusRegressionRequest | null = null;
      registerStatusRegressionConfirmer(async (request) => { seen = request; return true; });

      await useTodoStore.getState().updateTodo('todo_1', { status: 'done' });

      expect(get).toHaveBeenCalledWith('todo_1');
      expect(seen).toMatchObject({ from: 'deployed:prod', to: 'done', fromLabel: 'Deployed → production' });
      expect(update).toHaveBeenCalledWith('todo_1', { status: 'done', confirmStatusRegression: true });
    });

    it('sends nothing when the user declines', async () => {
      seedIndexOnly();
      registerStatusRegressionConfirmer(async () => false);

      await useTodoStore.getState().updateTodo('todo_1', { status: 'done' });

      expect(update).not.toHaveBeenCalled();
    });

    it('does not ask for a forward move', async () => {
      seedIndexOnly();
      const confirmer = vi.fn(async () => true);
      registerStatusRegressionConfirmer(confirmer);

      await useTodoStore.getState().updateTodo('todo_1', { title: 'Renamed' });

      expect(confirmer).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledWith('todo_1', { title: 'Renamed' });
    });
  });

  it('ranks deploy environments so staging cannot quietly overwrite production', async () => {
    const confirmer = vi.fn(async () => false);
    registerStatusRegressionConfirmer(confirmer);

    await useTodoStore.getState().updateTodo('todo_1', { status: 'deployed:stg' });

    expect(confirmer).toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
});
