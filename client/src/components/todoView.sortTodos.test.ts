import { describe, it, expect } from 'vitest';
import { sortTodos } from './TodoView.helpers';

describe('sortTodos', () => {
  type TodoFixture = {
    id: string;
    createdAt: number;
    updatedAt: number;
    upvotes: number;
    sortOrder: number;
    isPinned?: boolean;
  };

  const make = (over: Partial<TodoFixture> & { id: string }): TodoFixture => ({
    createdAt: 0, updatedAt: 0, upvotes: 0, sortOrder: 0, ...over,
  });

  it("'created' puts the most recently created item at the top", () => {
    const todos = [
      make({ id: 'old',    createdAt: 1000 }),
      make({ id: 'new',    createdAt: 3000 }),
      make({ id: 'middle', createdAt: 2000 }),
    ];
    expect(sortTodos(todos, 'created').map(t => t.id)).toEqual(['new', 'middle', 'old']);
  });

  it("'updated' puts the most recently updated item at the top, regardless of createdAt", () => {
    // Mirrors the real-world case from the Apr 25 bug report: an item created
    // long ago but updated recently should outrank a newer-but-stale one.
    const todos = [
      make({ id: 'old-but-bumped',     createdAt: 1000, updatedAt: 9000 }),
      make({ id: 'newer-but-stale',    createdAt: 5000, updatedAt: 5000 }),
      make({ id: 'newest-and-stale',   createdAt: 8000, updatedAt: 8000 }),
    ];
    expect(sortTodos(todos, 'updated').map(t => t.id)).toEqual([
      'old-but-bumped', 'newest-and-stale', 'newer-but-stale',
    ]);
  });

  it("'votes' puts the highest-voted item at the top", () => {
    const todos = [
      make({ id: 'one',  upvotes: 1 }),
      make({ id: 'ten',  upvotes: 10 }),
      make({ id: 'five', upvotes: 5 }),
    ];
    expect(sortTodos(todos, 'votes').map(t => t.id)).toEqual(['ten', 'five', 'one']);
  });

  it("'manual' uses sortOrder ascending", () => {
    const todos = [
      make({ id: 'c', sortOrder: 30 }),
      make({ id: 'a', sortOrder: 10 }),
      make({ id: 'b', sortOrder: 20 }),
    ];
    expect(sortTodos(todos, 'manual').map(t => t.id)).toEqual(['a', 'b', 'c']);
  });

  it('pinned items always come first, sorted among themselves by the active mode', () => {
    const todos = [
      make({ id: 'unpinned-new',    createdAt: 9000 }),
      make({ id: 'pinned-old',      createdAt: 1000, isPinned: true }),
      make({ id: 'unpinned-old',    createdAt: 2000 }),
      make({ id: 'pinned-newer',    createdAt: 5000, isPinned: true }),
    ];
    expect(sortTodos(todos, 'created').map(t => t.id)).toEqual([
      'pinned-newer', 'pinned-old', 'unpinned-new', 'unpinned-old',
    ]);
  });

  it('does not mutate its input', () => {
    const todos = [
      make({ id: 'a', createdAt: 1 }),
      make({ id: 'b', createdAt: 2 }),
    ];
    const before = todos.map(t => t.id);
    sortTodos(todos, 'created');
    expect(todos.map(t => t.id)).toEqual(before);
  });
});
