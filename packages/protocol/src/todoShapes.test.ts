/**
 * The list-shaped todo: what /api/init and paged lists carry instead of the
 * full row. On the dogfood workspace the full rows were 2.7 MB of a 5 MB
 * init — description 756 KB, attachments 345 KB, metadata 297 KB — for lists
 * that render a title, a two-line preview and status.
 */
import { describe, it, expect } from 'vitest';
import { descriptionPreview, toTodoSummary, toTodoIndexEntry, isActiveTodoStatus, TODO_DESCRIPTION_PREVIEW_CHARS } from './index';

describe('todo list shapes', () => {
  it('keeps a one-line preview of the body and drops body, attachments and metadata', () => {
    const full = { id: 't1', title: 'T', status: 'pending', description: 'line one\n\n  line   two\n' + 'x'.repeat(500), attachments: [{ filename: 'a' }], metadata: { k: 1 }, channelId: 'c', updatedAt: 5, createdAt: 1 } as any;
    const summary = toTodoSummary(full);
    expect('description' in summary).toBe(false);
    expect('attachments' in summary).toBe(false);
    expect('metadata' in summary).toBe(false);
    expect(summary.descriptionPreview!.startsWith('line one line two xxx')).toBe(true);
    expect(summary.descriptionPreview!.length).toBe(TODO_DESCRIPTION_PREVIEW_CHARS);
    expect(summary.descriptionPreview!.endsWith('…')).toBe(true);
    expect(summary.title).toBe('T');
  });

  it('an empty body previews as null', () => {
    expect(descriptionPreview(null)).toBeNull();
    expect(descriptionPreview('   \n ')).toBeNull();
    expect(descriptionPreview('short')).toBe('short');
  });

  it('the index entry is the handful of fields counts and filters need', () => {
    expect(toTodoIndexEntry({ id: 't', channelId: 'c', projectId: 'p', status: 'done', isArchived: undefined, updatedAt: 9, gitBranch: 'ticket-t', sourceType: 'widget' } as any))
      .toEqual({ id: 't', channelId: 'c', status: 'done', isArchived: false, updatedAt: 9, gitBranch: 'ticket-t', sourceType: 'widget' });
    // A row that predates the field carries an explicit null, never undefined.
    const legacy = toTodoIndexEntry({ id: 't', channelId: 'c', status: 'done', isArchived: false, updatedAt: 9 } as any);
    expect(legacy.gitBranch).toBeNull();
    // ...and a row without a source is the workspace's own.
    expect(legacy.sourceType).toBe('native');
  });

  it('active = still in flight; done/deployed/cancelled are settled', () => {
    expect(['pending', 'planned', 'in_progress'].every(isActiveTodoStatus)).toBe(true);
    expect(['done', 'reviewed', 'merged', 'deployed', 'deployed:denv_1', 'cancelled'].some(isActiveTodoStatus)).toBe(false);
  });
});
