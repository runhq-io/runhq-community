/**
 * A canonical task's source reaches the todo the coder runs from. The
 * canonical source may only make the todo LESS trusted: a `workspace`
 * canonical never launders a todo the workspace already knows is a widget's.
 */
import { describe, it, expect } from 'vitest';
import type { Todo, TodoSourceType } from '@runhq/server-protocol';
import { TaskExecutionContextService } from './TaskExecutionContextService.js';
import type { TaskStore } from '../edition/contracts.js';

const service = new TaskExecutionContextService({} as TaskStore, {} as any, '/tmp');

function merged(local: TodoSourceType | undefined, canonical: string): TodoSourceType | undefined {
  const todo = { id: 't', serverId: 's', title: 't', isPublished: true, channelId: 'c', status: 'pending', sourceType: local } as Todo;
  const task = { id: 'k', title: 't', status: 'pending', sourceType: canonical, updatedAt: new Date(0).toISOString() };
  return (service as any).mergeTodoWithCanonicalTask(todo, task).sourceType;
}

describe('TaskExecutionContextService — the merged todo source', () => {
  it('a workspace canonical keeps what the workspace recorded', () => {
    expect(merged('widget', 'workspace')).toBe('widget');
    expect(merged('native', 'workspace')).toBe('native');
    expect(merged(undefined, 'workspace')).toBeUndefined();
  });

  it('an untrusted canonical overrides a native todo', () => {
    expect(merged('native', 'widget')).toBe('widget');
    expect(merged('native', 'evolve')).toBe('evolve');
    expect(merged(undefined, 'something_new')).toBe('evolve');
  });
});
