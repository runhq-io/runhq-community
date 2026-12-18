import { describe, it, expect } from 'vitest';
import type { RepoWorktree, WorktreeMetricsUpdatedPayload } from '@runhq/server-protocol';
import { applyWorktreeMetrics } from './worktreeMetrics';

function row(overrides: Partial<RepoWorktree> = {}): RepoWorktree {
  return {
    branch: 'ticket-a',
    worktreePath: '/wt/a',
    headCommit: 'h',
    task: null,
    sizeBytes: null,
    sizePending: true,
    createdAt: 1,
    updatedAt: 2,
    mergedIntoBase: null,
    aheadOfBase: null,
    divergencePending: true,
    ...overrides,
  };
}

const push = (overrides: Partial<WorktreeMetricsUpdatedPayload> = {}): WorktreeMetricsUpdatedPayload => ({
  projectId: 'p1',
  worktreePath: '/wt/a',
  sizeBytes: 4096,
  sizePending: false,
  mergedIntoBase: true,
  aheadOfBase: 0,
  divergencePending: false,
  ...overrides,
});

describe('applyWorktreeMetrics', () => {
  it('overwrites the measured columns of the matching row and leaves the rest untouched', () => {
    const list = [row(), row({ branch: 'ticket-b', worktreePath: '/wt/b' })];
    const next = applyWorktreeMetrics(list, push());
    expect(next[0]).toEqual(row({ sizeBytes: 4096, sizePending: false, mergedIntoBase: true, aheadOfBase: 0, divergencePending: false }));
    expect(next[1]).toBe(list[1]);
  });

  it('a push for one measurement keeps the other flagged pending until its own push lands', () => {
    const afterSize = applyWorktreeMetrics([row()], push({ mergedIntoBase: null, aheadOfBase: null, divergencePending: true }));
    expect(afterSize[0]).toMatchObject({ sizeBytes: 4096, sizePending: false, divergencePending: true });
    const afterBoth = applyWorktreeMetrics(afterSize, push());
    expect(afterBoth[0]).toMatchObject({ sizeBytes: 4096, sizePending: false, mergedIntoBase: true, divergencePending: false });
  });

  it('returns the same array when the push names a worktree not in the list', () => {
    const list = [row()];
    expect(applyWorktreeMetrics(list, push({ worktreePath: '/wt/elsewhere' }))).toBe(list);
  });

  it('returns the same array when the push carries what the row already holds (idempotent)', () => {
    const list = [row({ sizeBytes: 4096, sizePending: false, mergedIntoBase: true, aheadOfBase: 0, divergencePending: false })];
    expect(applyWorktreeMetrics(list, push())).toBe(list);
  });

  it('a settled-as-unavailable push clears pending with null values', () => {
    const next = applyWorktreeMetrics([row()], push({ sizeBytes: null, mergedIntoBase: null, aheadOfBase: null }));
    expect(next[0]).toMatchObject({ sizeBytes: null, sizePending: false, mergedIntoBase: null, aheadOfBase: null, divergencePending: false });
  });
});
