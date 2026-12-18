/**
 * `shouldProvisionWorktree` — who decides whether a job gets an isolated branch.
 *
 * A caller that states its intent (`createBranch`) is deciding for this run and
 * must win: that value came from the "Run on an isolated branch" checkbox the
 * user just looked at. The task's stored `useWorktree` flag is only a default,
 * consulted when the caller says nothing.
 *
 * Before this rule existed the two were OR'd, so unchecking the box on a task
 * whose stored flag was `true` still provisioned a worktree — the UI lied.
 */
import { describe, it, expect } from 'vitest';
import { shouldProvisionWorktree } from './jobWorktree.js';

describe('shouldProvisionWorktree', () => {
  describe('the caller states its intent', () => {
    it('provisions when the caller asks for a branch', () => {
      expect(shouldProvisionWorktree(true, false)).toBe(true);
    });

    it('does NOT provision when the caller declines, even if the task opted in', () => {
      // The regression: user unchecked the box on a task created with it checked.
      expect(shouldProvisionWorktree(false, true)).toBe(false);
    });

    it('provisions when the caller asks and the task also opted in', () => {
      expect(shouldProvisionWorktree(true, true)).toBe(true);
    });

    it('does not provision when the caller declines and the task never opted in', () => {
      expect(shouldProvisionWorktree(false, false)).toBe(false);
    });
  });

  describe('the caller says nothing — fall back to the task', () => {
    it('provisions for a task that opted in', () => {
      expect(shouldProvisionWorktree(undefined, true)).toBe(true);
    });

    it('does not provision for a task that did not', () => {
      expect(shouldProvisionWorktree(undefined, false)).toBe(false);
    });

    it('does not provision when there is no linked task at all', () => {
      expect(shouldProvisionWorktree(undefined, undefined)).toBe(false);
    });
  });

  it('treats a non-boolean createBranch as "said nothing"', () => {
    // Hono hands us whatever JSON the client sent; only a real boolean is intent.
    expect(shouldProvisionWorktree('true' as unknown as boolean, false)).toBe(false);
    expect(shouldProvisionWorktree(null as unknown as boolean, true)).toBe(true);
  });
});
