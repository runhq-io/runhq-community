import { describe, expect, it } from 'vitest';
import { claudeTodoList } from './todos';
import type { ClaudeToolCall, ClaudeTurn } from './reducer';

let n = 0;
const turn = (...tools: ClaudeToolCall[]): ClaudeTurn => ({ id: `t${n++}`, role: 'assistant', blocks: tools.map((tool) => ({ kind: 'tool' as const, tool })) });
const call = (name: string, input: unknown, result?: string, isError = false): ClaudeToolCall => ({
  id: `c${n++}`,
  name,
  input,
  ...(result !== undefined ? { result: { content: result, isError } } : {}),
});

describe('claudeTodoList — TodoWrite', () => {
  it('is the latest whole list, with the item in progress', () => {
    const list = claudeTodoList([
      turn(call('TodoWrite', { todos: [{ content: 'Create a.txt', status: 'pending', activeForm: 'Creating a.txt' }, { content: 'List files', status: 'pending', activeForm: 'Listing files' }] })),
      turn(call('TodoWrite', { todos: [{ content: 'Create a.txt', status: 'completed', activeForm: 'Creating a.txt' }, { content: 'List files', status: 'in_progress', activeForm: 'Listing files' }] })),
    ]);
    expect(list).toMatchObject({ done: 1, complete: false, current: { content: 'List files', activeForm: 'Listing files' } });
    expect(list!.items.map((t) => t.status)).toEqual(['completed', 'in_progress']);
  });

  it('is complete when every item is done, and null when there is none', () => {
    expect(claudeTodoList([turn(call('TodoWrite', { todos: [{ content: 'x', status: 'completed', activeForm: 'x' }] }))])).toMatchObject({ complete: true, done: 1 });
    expect(claudeTodoList([turn(call('TodoWrite', { todos: [] }))])).toBeNull();
    expect(claudeTodoList([turn(call('Bash', { command: 'ls' }, 'a'))])).toBeNull();
  });

  it('ignores malformed items rather than inventing a status', () => {
    const list = claudeTodoList([turn(call('TodoWrite', { todos: [{ content: 'ok', status: 'pending' }, { content: 'bad', status: 'done' }, null] }))]);
    expect(list!.items.map((t) => t.content)).toEqual(['ok']);
  });
});

describe('claudeTodoList — TaskCreate / TaskUpdate', () => {
  it('builds the list from created tasks’ ids and applies updates', () => {
    const list = claudeTodoList([
      turn(
        call('TaskCreate', { subject: 'Create a.txt', description: 'd', activeForm: 'Creating a.txt' }, 'Task #1 created successfully: Create a.txt'),
        call('TaskCreate', { subject: 'Create b.txt', description: 'd' }, 'Task #2 created successfully: Create b.txt'),
        call('TaskCreate', { subject: 'Remove me', description: 'd' }, 'Task #3 created successfully: Remove me'),
      ),
      turn(call('TaskUpdate', { taskId: '1', status: 'completed' }, 'Updated task #1 status')),
      turn(call('TaskUpdate', { taskId: '2', status: 'in_progress', activeForm: 'Making b' }, 'Updated task #2 status')),
      turn(call('TaskUpdate', { taskId: '3', status: 'deleted' }, 'Updated task #3 deleted')),
    ]);
    expect(list!.items).toEqual([
      { key: '1', content: 'Create a.txt', activeForm: 'Creating a.txt', status: 'completed' },
      { key: '2', content: 'Create b.txt', activeForm: 'Making b', status: 'in_progress' },
    ]);
    expect(list!.current?.key).toBe('2');
  });

  it('skips a create that failed or has no result yet, and an update that failed', () => {
    const list = claudeTodoList([
      turn(call('TaskCreate', { subject: 'A' }, 'Task #1 created successfully: A'), call('TaskCreate', { subject: 'B' }), call('TaskCreate', { subject: 'C' }, 'boom', true)),
      turn(call('TaskUpdate', { taskId: '1', status: 'completed' }, 'Task not found', true)),
    ]);
    expect(list!.items).toEqual([{ key: '1', content: 'A', activeForm: null, status: 'pending' }]);
  });
});

describe('claudeTodoList — Codex todo_list', () => {
  it('reads the started items, then the completed item’s final state', () => {
    const started = call('todo_list', { items: [{ text: 'Plan', completed: false }, { text: 'Build', completed: false }] });
    expect(claudeTodoList([turn(started)])).toMatchObject({ done: 0, complete: false });
    const completed = { ...started, result: { content: JSON.stringify({ items: [{ text: 'Plan', completed: true }, { text: 'Build', completed: true }], status: 'completed' }), isError: false } };
    expect(claudeTodoList([turn(completed)])).toMatchObject({ done: 2, complete: true });
  });
});
