/**
 * Ctrl+Shift+K opens the new-task modal over the current tab.
 *
 * The new-task form was promoted out of TodoView into a page-level
 * CreateTodoModal (mounted in ServerPage, like QuickTaskModal for jobs). The
 * shortcut drives it through `todoStore.createTaskRequest` instead of forcing a
 * navigation to the Todo tab. These tests pin the request flag's contract:
 * set carries the target channel + seed description, clear resets it.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { useTodoStore } from './todoStore';

describe('todoStore — createTaskRequest drives the page-level new-task modal', () => {
  beforeEach(() => {
    useTodoStore.setState({ createTaskRequest: null });
  });

  it('requestCreateTask records the target channel and seed description', () => {
    useTodoStore.getState().requestCreateTask('channel-runhq-todo', 'review the spec');
    expect(useTodoStore.getState().createTaskRequest).toEqual({
      channelId: 'channel-runhq-todo',
      initialDescription: 'review the spec',
    });
  });

  it('defaults the seed description to an empty string when omitted', () => {
    useTodoStore.getState().requestCreateTask('ch-1');
    expect(useTodoStore.getState().createTaskRequest).toEqual({
      channelId: 'ch-1',
      initialDescription: '',
    });
  });

  it('a second request replaces the first (only one modal at a time)', () => {
    useTodoStore.getState().requestCreateTask('ch-1', 'first');
    useTodoStore.getState().requestCreateTask('ch-2', 'second');
    expect(useTodoStore.getState().createTaskRequest).toEqual({
      channelId: 'ch-2',
      initialDescription: 'second',
    });
  });

  it('clearCreateTask closes the modal', () => {
    useTodoStore.getState().requestCreateTask('ch-1', 'draft');
    useTodoStore.getState().clearCreateTask();
    expect(useTodoStore.getState().createTaskRequest).toBeNull();
  });
});
