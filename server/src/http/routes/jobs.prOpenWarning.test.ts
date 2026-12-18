import { describe, it, expect } from 'vitest';
import { prOpenWarningForReadyJob } from './jobs.js';
import type { PrOpenResult } from '../../edition/contracts.js';

const linkedBranchJob = { isBranchJob: true, isLinkedProject: true };

describe('prOpenWarningForReadyJob', () => {
  it('surfaces the reconnect reason when a linked branch job could not open a PR (skipped)', () => {
    const r: PrOpenResult = { status: 'skipped', reason: 'This project is no longer connected to a GitHub repository, so a pull request can’t be opened. Reconnect GitHub for the project and try again.' };
    expect(prOpenWarningForReadyJob(r, linkedBranchJob)).toMatch(/reconnect github/i);
  });

  it('surfaces a humanized GitHub error', () => {
    const r: PrOpenResult = { status: 'error', message: 'Not Found' };
    const warning = prOpenWarningForReadyJob(r, linkedBranchJob);
    expect(warning).toMatch(/reconnect github/i);
  });

  it('returns null (clears the warning) on success', () => {
    const opened: PrOpenResult = { status: 'opened', prNumber: 7, url: 'u' };
    const linked: PrOpenResult = { status: 'linked_existing', prNumber: 7, url: 'u' };
    expect(prOpenWarningForReadyJob(opened, linkedBranchJob)).toBeNull();
    expect(prOpenWarningForReadyJob(linked, linkedBranchJob)).toBeNull();
  });

  it('never warns for a NON-branch job, even if the PR-open was skipped', () => {
    // The BE returns "No pushed commits" for any task without a branch — an
    // ordinary non-GitHub job must not get a spurious "couldn't open PR" warning.
    const r: PrOpenResult = { status: 'skipped', reason: 'No pushed commits found for this branch yet — commit and push your changes, then try again.' };
    expect(prOpenWarningForReadyJob(r, { isBranchJob: false, isLinkedProject: true })).toBeNull();
  });

  it('never warns when the project is not linked to GitHub', () => {
    const r: PrOpenResult = { status: 'skipped', reason: 'No pushed commits found for this branch yet.' };
    expect(prOpenWarningForReadyJob(r, { isBranchJob: true, isLinkedProject: false })).toBeNull();
  });

  it('surfaces the "no pushed commits" reason for a linked branch job — the silent push-failure case', () => {
    // A worktree job on a linked repo that pushed NOTHING is the exact symptom of
    // a broken git-credential mint: the push 403'd, so no branch reached GitHub.
    const r: PrOpenResult = { status: 'skipped', reason: 'No pushed commits found for this branch yet — commit and push your changes, then try again.' };
    expect(prOpenWarningForReadyJob(r, linkedBranchJob)).toMatch(/no pushed commits/i);
  });

  it('is a no-op when the BE returned no prResult', () => {
    expect(prOpenWarningForReadyJob(null, linkedBranchJob)).toBeNull();
  });
});
