// @vitest-environment jsdom
//
// CreateTodoModal is the page-level "New Task" overlay opened by Ctrl+Shift+K.
// Its defining behavior — the reason it exists — is that creating a task does
// NOT navigate anywhere: plain create AND create-and-start both leave the
// user exactly where they are (the job runs in the background).
// These tests pin both.
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import React from 'react';
import { CreateTodoModal } from './CreateTodoModal';
import {
  useChannelStore,
  useProjectStore,
  useTabStore,
  useJobStore,
} from '@runhq/ui';
import { useTodoStore } from '../stores/todoStore';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}));

const CHANNEL = { id: 'ch-todo', projectId: 'proj-1', type: 'todo', name: 'todo' } as any;
const PROJECT = { id: 'proj-1', name: 'Proj' } as any;

function clickButtonByText(text: string) {
  const btn = Array.from(document.body.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === text,
  );
  if (!btn) throw new Error(`button "${text}" not found`);
  act(() => {
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

async function flush() {
  // Drain the chain of awaited store calls in the create handlers.
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('CreateTodoModal', () => {
  let container: HTMLDivElement;
  let root: Root;
  let onClose: Mock<() => void>;

  beforeEach(() => {
    useChannelStore.setState({ channels: new Map([[CHANNEL.id, CHANNEL]]) });
    useProjectStore.setState({
      projects: new Map([[PROJECT.id, PROJECT]]),
      selectProject: vi.fn(),
    } as any);
    useTabStore.setState({ selectTab: vi.fn() } as any);
    useTodoStore.setState({
      createTodo: vi.fn().mockResolvedValue('todo-1'),
      updateTodo: vi.fn().mockResolvedValue(undefined),
      fetchTodos: vi.fn().mockResolvedValue(undefined),
      assignTodo: vi.fn().mockResolvedValue(undefined),
    } as any);
    useJobStore.setState({
      createJob: vi.fn().mockResolvedValue('job-1'),
      selectJob: vi.fn(),
    } as any);

    onClose = vi.fn();
    while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
  });

  it('plain "Create task" creates the task and stays put — no tab switch, no job selection', async () => {
    act(() => {
      root.render(
        <CreateTodoModal
          channelId="ch-todo"
          initialDescription="do the thing"
          isAdmin={false}
          onClose={onClose}
        />,
      );
    });

    clickButtonByText('Create task');
    await flush();

    expect(useTodoStore.getState().createTodo).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: 'ch-todo', description: 'do the thing' }),
    );
    expect(onClose).toHaveBeenCalled();
    // The whole point: creating a task must NOT navigate anywhere.
    expect(useTabStore.getState().selectTab).not.toHaveBeenCalled();
    expect(useJobStore.getState().selectJob).not.toHaveBeenCalled();
    expect(useJobStore.getState().createJob).not.toHaveBeenCalled();
  });

  it('"Create & start" starts a job, naming no agent, but stays put — no project/tab/job navigation', async () => {
    act(() => {
      root.render(
        <CreateTodoModal
          channelId="ch-todo"
          initialDescription="implement the widget"
          isAdmin={true}
          onClose={onClose}
        />,
      );
    });

    clickButtonByText('Create & start');
    await flush();

    expect(useTodoStore.getState().createTodo).toHaveBeenCalled();
    expect(useJobStore.getState().createJob).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'proj-1', todoId: 'todo-1' }),
    );
    expect(vi.mocked(useJobStore.getState().createJob).mock.calls[0][0]).not.toHaveProperty('agentId');
    // The user stays where they are — the job runs in the background.
    expect(useProjectStore.getState().selectProject).not.toHaveBeenCalled();
    expect(useTabStore.getState().selectTab).not.toHaveBeenCalled();
    expect(useJobStore.getState().selectJob).not.toHaveBeenCalled();
  });


});
