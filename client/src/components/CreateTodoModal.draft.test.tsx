// @vitest-environment jsdom
// Create & start hands the job off in the background: the task's draft is
// done the moment the task exists, not when its job has finished starting.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import React from 'react';
import {
  useAuthStore,
  useChannelStore,
  useConnectionStore,
  useProjectStore,
  useJobStore,
} from '@runhq/ui';
import { useTodoStore } from '../stores/todoStore';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}));
vi.mock('../api/formDrafts', () => ({
  getFormDraft: vi.fn(async () => null),
  putFormDraft: vi.fn(async (_kind: string, record: unknown) => record),
}));

import { CreateTodoModal } from './CreateTodoModal';
import { readFormDraft, resetFormDraftSyncForTest } from '../stores/formDraftSync';

const CHANNEL = { id: 'ch-todo', projectId: 'proj-1', type: 'todo', name: 'todo' } as any;

describe('CreateTodoModal — the draft is done when the task exists', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    resetFormDraftSyncForTest();
    useConnectionStore.setState({ serverId: 'ws_1', connected: true });
    useAuthStore.setState({ user: { id: 'user_1' } as any });
    useChannelStore.setState({ channels: new Map([[CHANNEL.id, CHANNEL]]) });
    useProjectStore.setState({ projects: new Map([['proj-1', { id: 'proj-1', name: 'Proj' }]]) } as any);
    useTodoStore.setState({
      createTodo: vi.fn().mockResolvedValue('todo-1'),
      fetchTodos: vi.fn().mockResolvedValue(undefined),
    } as any);
    // Starting the job never finishes (a slow worktree setup).
    useJobStore.setState({ createJob: vi.fn(() => new Promise(() => {})) } as any);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
    useConnectionStore.setState({ serverId: null, connected: false });
  });

  it('clears the draft before the assigned job has finished starting', async () => {
    const onClose = vi.fn();
    act(() => {
      root.render(<CreateTodoModal channelId="ch-todo" isAdmin onClose={onClose} />);
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const textarea = document.body.querySelector('textarea') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(textarea, 'implement the widget');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(readFormDraft('todo')).not.toBeNull();

    const assign = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Create & start')!;
    act(() => { assign.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

    expect(useJobStore.getState().createJob).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
    expect(readFormDraft('todo')).toBeNull();
  });
});
