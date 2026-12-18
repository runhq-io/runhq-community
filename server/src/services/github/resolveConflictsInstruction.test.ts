import { describe, it, expect } from 'vitest';
import { buildResolveConflictsInstruction } from './resolveConflictsInstruction.js';

describe('buildResolveConflictsInstruction', () => {
  it('names the PR, branch, and base and gives concrete steps', () => {
    const msg = buildResolveConflictsInstruction({ prNumber: 42, branch: 'ticket-abc', baseBranch: 'main' });
    expect(msg).toMatch(/#42/);
    expect(msg).toMatch(/`ticket-abc`/);
    expect(msg).toMatch(/conflicts with its base `main`/);
    expect(msg).toMatch(/git fetch origin main/);
    expect(msg).toMatch(/resolve every conflict at the source/i);
    expect(msg).toMatch(/commit .*push/i);
  });

  it('phrases the lead without a PR number when acting on the branch directly', () => {
    // The auto-resolve path fires on job completion, before any merge attempt —
    // a PR may not be open yet, so a "#0" would be wrong. It still gives the same
    // concrete resolution steps.
    const msg = buildResolveConflictsInstruction({ prNumber: null, branch: 'ticket-abc', baseBranch: 'main' });
    expect(msg).not.toMatch(/#0\b/);
    expect(msg).not.toMatch(/Pull request #/);
    expect(msg).toMatch(/`ticket-abc` has conflicts with its base `main`/);
    expect(msg).toMatch(/git fetch origin main/);
    expect(msg).toContain('runhq ready-for-review');
  });

  it('instructs the coder to signal completion with `runhq ready-for-review`', () => {
    // Reopening the job downgrades its task to in_progress; only a job that
    // reaches `completed` returns it to ready-for-review. Pushing alone never
    // produces that event, so the finish-up directive must be present.
    const msg = buildResolveConflictsInstruction({ prNumber: 42, branch: 'ticket-abc', baseBranch: 'main' });
    expect(msg).toContain('runhq ready-for-review');
  });
});
