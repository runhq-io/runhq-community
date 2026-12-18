import { describe, it, expect, beforeEach } from 'vitest';
import { useTodoStore } from './todoStore';

describe('todoStore view-task request', () => {
  beforeEach(() => {
    useTodoStore.getState().clearViewTask();
  });

  it('starts with no view-task request', () => {
    expect(useTodoStore.getState().viewTaskRequest).toBeNull();
  });

  it('requestViewTask sets the requested todo id', () => {
    useTodoStore.getState().requestViewTask('todo-123');
    expect(useTodoStore.getState().viewTaskRequest).toEqual({ todoId: 'todo-123' });
  });

  it('a second request replaces the first (switch tasks without closing)', () => {
    useTodoStore.getState().requestViewTask('todo-a');
    useTodoStore.getState().requestViewTask('todo-b');
    expect(useTodoStore.getState().viewTaskRequest).toEqual({ todoId: 'todo-b' });
  });

  it('clearViewTask closes the modal', () => {
    useTodoStore.getState().requestViewTask('todo-123');
    useTodoStore.getState().clearViewTask();
    expect(useTodoStore.getState().viewTaskRequest).toBeNull();
  });
});
