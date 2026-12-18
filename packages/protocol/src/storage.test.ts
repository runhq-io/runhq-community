import { describe, it, expect } from 'vitest';
import {
  storageWorktreeVerdict,
  applyStorageWorktreeMetrics,
  isStorageCacheId,
  type StorageWorktree,
  type StorageWorktreeSignals,
} from './storage.js';

const landedClean: StorageWorktreeSignals = {
  mergedIntoBase: true,
  aheadOfBase: 3,
  divergencePending: false,
  dirtyFiles: 0,
  inUseByJobId: null,
};

describe('storageWorktreeVerdict', () => {
  it('is safe for a merged, clean tree nobody works in', () => {
    expect(storageWorktreeVerdict(landedClean)).toBe('safe');
  });

  it('is safe for a branch that never diverged (zero ahead), even when merged reads false', () => {
    expect(storageWorktreeVerdict({ ...landedClean, mergedIntoBase: false, aheadOfBase: 0 })).toBe('safe');
  });

  it('a live job outranks every branch signal', () => {
    expect(storageWorktreeVerdict({ ...landedClean, inUseByJobId: 'job-1' })).toBe('in_use');
    expect(storageWorktreeVerdict({ ...landedClean, mergedIntoBase: false, aheadOfBase: 2, inUseByJobId: 'job-1' })).toBe('in_use');
  });

  it('is unmerged when the branch carries commits base lacks — even with a dirty tree', () => {
    expect(storageWorktreeVerdict({ ...landedClean, mergedIntoBase: false, aheadOfBase: 2 })).toBe('unmerged');
    expect(storageWorktreeVerdict({ ...landedClean, mergedIntoBase: false, aheadOfBase: 2, dirtyFiles: 4 })).toBe('unmerged');
  });

  it('is uncommitted when landed but the tree holds modified or untracked files', () => {
    expect(storageWorktreeVerdict({ ...landedClean, dirtyFiles: 1 })).toBe('uncommitted');
  });

  it('is unknown while divergence is still being measured', () => {
    expect(storageWorktreeVerdict({ ...landedClean, mergedIntoBase: null, aheadOfBase: null, divergencePending: true })).toBe('unknown');
  });

  it('is unknown when no base resolves (nothing measured, nothing pending)', () => {
    expect(storageWorktreeVerdict({ ...landedClean, mergedIntoBase: null, aheadOfBase: null, divergencePending: false })).toBe('unknown');
  });

  it('is unknown — never safe — when the tree could not be read', () => {
    expect(storageWorktreeVerdict({ ...landedClean, dirtyFiles: null })).toBe('unknown');
  });

  it('a stale (pending) but landed reading still counts as landed', () => {
    // Stale-while-revalidate: the memo serves the previous answer with pending set.
    expect(storageWorktreeVerdict({ ...landedClean, divergencePending: true })).toBe('safe');
  });
});

describe('applyStorageWorktreeMetrics', () => {
  const row: StorageWorktree = {
    projectId: 'p1',
    projectName: 'Proj',
    branch: 'ticket-aaaa1111',
    worktreePath: '/wt/a',
    headCommit: 'a',
    task: null,
    sizeBytes: null,
    sizePending: true,
    mergedIntoBase: null,
    aheadOfBase: null,
    divergencePending: true,
    dirtyFiles: 0,
    inUseByJobId: null,
    createdAt: null,
    updatedAt: null,
    verdict: 'unknown',
  };

  it('overwrites the measured columns and re-derives the verdict', () => {
    const next = applyStorageWorktreeMetrics([row], {
      worktreePath: '/wt/a',
      sizeBytes: 1234,
      sizePending: false,
      mergedIntoBase: true,
      aheadOfBase: 1,
      divergencePending: false,
    });
    expect(next).not.toBe([row]);
    expect(next[0]).toMatchObject({ sizeBytes: 1234, sizePending: false, mergedIntoBase: true, verdict: 'safe' });
  });

  it('returns the same array for a push about a worktree that is not listed', () => {
    const rows = [row];
    expect(applyStorageWorktreeMetrics(rows, { ...row, worktreePath: '/wt/other' })).toBe(rows);
  });

  it('returns the same array when the values are already applied', () => {
    const rows = [row];
    expect(applyStorageWorktreeMetrics(rows, row)).toBe(rows);
  });
});

describe('isStorageCacheId', () => {
  it('accepts the catalog and nothing else', () => {
    expect(isStorageCacheId('npm')).toBe(true);
    expect(isStorageCacheId('tmp')).toBe(true);
    expect(isStorageCacheId('../etc')).toBe(false);
    expect(isStorageCacheId(null)).toBe(false);
  });
});
