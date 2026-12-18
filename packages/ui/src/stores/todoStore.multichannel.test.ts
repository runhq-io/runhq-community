import { describe, it, expect } from 'vitest';
import { selectTodosByChannels, selectActiveTodoIdsKeyMulti } from './todoStore';

const make = (over: Partial<any>) => ({ isArchived: false, isDeleted: false, ...over });

function mapOf(...todos: any[]) {
  return new Map(todos.map((t) => [t.id, t]));
}

describe('selectTodosByChannels', () => {
  const todos = mapOf(
    make({ id: 't1', channelId: 'c1' }),
    make({ id: 't2', channelId: 'c2' }),
    make({ id: 't3', channelId: 'c2', isArchived: true }),
    make({ id: 't4', channelId: 'c3' }),
  );
  it('merges todos across the given channels (incl archived — no active filter here)', () => {
    expect(selectTodosByChannels(todos, ['c1', 'c2']).map((t) => t.id).sort()).toEqual(['t1', 't2', 't3']);
  });
  it('returns [] for empty channelIds', () => {
    expect(selectTodosByChannels(todos, [])).toEqual([]);
  });
  it('ignores channels not in the list', () => {
    expect(selectTodosByChannels(todos, ['c1']).map((t) => t.id)).toEqual(['t1']);
  });
});

describe('selectActiveTodoIdsKeyMulti', () => {
  const todos = mapOf(
    make({ id: 'b', channelId: 'c1' }),
    make({ id: 'a', channelId: 'c2' }),
    make({ id: 'z', channelId: 'c2', isArchived: true }),  // excluded
    make({ id: 'd', channelId: 'c2', isDeleted: true }),   // excluded
    make({ id: 'x', channelId: 'c9' }),                    // other channel
  );
  it('returns sorted, comma-joined active ids across channels', () => {
    expect(selectActiveTodoIdsKeyMulti(todos, ['c1', 'c2'])).toBe('a,b');
  });
  it('excludes archived and deleted', () => {
    expect(selectActiveTodoIdsKeyMulti(todos, ['c2'])).toBe('a'); // z,d excluded
  });
  it('empty channelIds → empty string', () => {
    expect(selectActiveTodoIdsKeyMulti(todos, [])).toBe('');
  });
});
