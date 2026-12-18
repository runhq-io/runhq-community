/**
 * The guard that decides whether ending a session may also delete the job's
 * worktree.
 *
 * The bar is "merged, or nothing to lose". Both halves are load-bearing, and
 * neither is expressible with a single git signal:
 *
 *  - `mergedIntoBase` is computed with `rev-list --cherry-pick`, so it stays
 *    true for squash/rebase merges where the branch tip is NOT an ancestor of
 *    base — the common GitHub flow. But it is deliberately FALSE for a branch
 *    with no unique commits, because it tracks divergence, not landing.
 *  - `ahead === 0` covers exactly that second case: nothing over base to lose.
 *
 * A dirty working tree vetoes both, because deleting the worktree destroys
 * uncommitted work (and its git-ignored files) irreversibly.
 */

import { describe, it, expect, vi } from 'vitest';
import type { Job } from '@runhq/server-protocol';
import { JobWorktreeCleanup, type JobWorktreeCleanupDeps } from './JobWorktreeCleanup.js';
import { WorktreeDirtyError } from './WorktreeManager.js';

const JOB = {
  id: 'job_1',
  projectId: 'p1',
  gitBranch: 'ticket-abc',
  gitWorktreePath: '/wt/ticket-abc',
} as unknown as Job;

/**
 * A cleanup wired to stub git answers. `status` is what branch-statuses reports
 * for the branch; `work` is what the worktree's own git status reports.
 */
function makeCleanup(overrides: {
  status?: { mergedIntoBase: boolean | null; ahead: number | null } | null;
  work?: { uncommittedFiles: number };
  deleteImpl?: () => Promise<void>;
  job?: Job;
  /** What `worktreeManager.list()` reports as the repo's linked worktrees. */
  listed?: Array<{ branch: string; worktreePath: string }>;
  /** Every job in the project (the closing one included), for the shared-tree check. */
  jobsInProject?: Job[];
  /** Git refuses the (unforced) removal because the tree turned dirty. */
  dirtyAtRemoval?: boolean;
}) {
  const getBranchStatuses = vi.fn(async (_projectId: string, branches: string[]) => ({
    statuses: overrides.status
      ? [{
        branch: branches[0],
        baseBranch: 'master',
        ahead: overrides.status.ahead,
        mergedIntoBase: overrides.status.mergedIntoBase,
        mergedIntoBaseAt: null,
        conflictsWithBase: null,
      }]
      : [],
    unknown: overrides.status ? [] : [branches[0]],
  }));
  const deleted: Array<{ path: string; branch: string; folder: string; force: boolean | undefined }> = [];
  const cleared: string[] = [];
  const stopped: Array<{ jobId: string; reason: string }> = [];
  const emitted: Array<[string, unknown, string]> = [];

  const deps: JobWorktreeCleanupDeps = {
    projectService: {
      get: () => ({ startingFolder: '/proj', baseBranch: 'master' }),
    } as JobWorktreeCleanupDeps['projectService'],
    worktreeManager: {
      list: async () => overrides.listed ?? [{ branch: 'ticket-abc', worktreePath: '/wt/ticket-abc' }],
      deleteAt: overrides.deleteImpl
        ? overrides.deleteImpl
        : async (path: string, branch: string, folder: string, opts?: { force?: boolean }) => {
          if (overrides.dirtyAtRemoval) throw new WorktreeDirtyError(path);
          deleted.push({ path, branch, folder, force: opts?.force });
        },
      getBranchWorkState: async () => ({
        branch: 'ticket-abc',
        uncommittedFiles: overrides.work?.uncommittedFiles ?? 0,
        aheadOfBase: 0,
        pushedUpToDate: true,
        classification: 'pushed' as const,
      }),
    } as unknown as JobWorktreeCleanupDeps['worktreeManager'],
    projectRepoService: { getBranchStatuses } as unknown as JobWorktreeCleanupDeps['projectRepoService'],
    jobService: {
      get: () => overrides.job ?? JOB,
      listByProject: (_p: string, opts?: { includeArchived?: boolean }) =>
        (overrides.jobsInProject ?? [overrides.job ?? JOB]).filter((j) => opts?.includeArchived || !(j as any).archivedAt),
      setGitBranch: (id: string) => { cleared.push(id); },
    } as unknown as JobWorktreeCleanupDeps['jobService'],
    prPreviewService: {
      stopForJob: (jobId: string, reason: string) => { stopped.push({ jobId, reason }); },
    } as unknown as JobWorktreeCleanupDeps['prPreviewService'],
    eventBus: {
      emit: (name: string, payload: unknown, kind: string) => { emitted.push([name, payload, kind]); },
    } as unknown as JobWorktreeCleanupDeps['eventBus'],
  };

  return { cleanup: new JobWorktreeCleanup(deps), deleted, cleared, stopped, emitted, getBranchStatuses };
}

describe('JobWorktreeCleanup', () => {
  it('deletes a squash-merged branch that still carries commits over base', async () => {
    // The GitHub squash flow: the work IS in base, but the original commits are
    // not ancestors of it, so `ahead` stays > 0. Only --cherry-pick can tell.
    const { cleanup, deleted } = makeCleanup({ status: { mergedIntoBase: true, ahead: 3 } });

    const result = await cleanup.removeIfSafe(JOB);

    expect(result).toEqual({ deleted: true, reason: 'merged', branch: 'ticket-abc' });
    // Removed at the job's RECORDED path, unforced — git re-checks the tree itself.
    expect(deleted).toEqual([{ path: '/wt/ticket-abc', branch: 'ticket-abc', folder: '/proj', force: false }]);
  });

  it('deletes a branch with no commits over base', async () => {
    // `mergedIntoBase` is deliberately false here (no divergence to report), so
    // a merged-only bar would wrongly keep this worktree forever.
    const { cleanup, deleted } = makeCleanup({ status: { mergedIntoBase: false, ahead: 0 } });

    const result = await cleanup.removeIfSafe(JOB);

    expect(result).toEqual({ deleted: true, reason: 'no_commits', branch: 'ticket-abc' });
    expect(deleted).toHaveLength(1);
  });

  it('keeps a branch whose commits are not in base', async () => {
    const { cleanup, deleted } = makeCleanup({ status: { mergedIntoBase: false, ahead: 2 } });

    const result = await cleanup.removeIfSafe(JOB);

    expect(result).toEqual({ deleted: false, reason: 'unmerged', branch: 'ticket-abc' });
    expect(deleted).toEqual([]);
  });

  it('keeps a merged branch whose working tree is dirty', async () => {
    // Deleting would destroy the uncommitted edits — and any git-ignored file
    // (.env) with them. Merged-ness does not license that.
    const { cleanup, deleted } = makeCleanup({
      status: { mergedIntoBase: true, ahead: 3 },
      work: { uncommittedFiles: 2 },
    });

    const result = await cleanup.removeIfSafe(JOB);

    expect(result).toEqual({ deleted: false, reason: 'uncommitted', branch: 'ticket-abc' });
    expect(deleted).toEqual([]);
  });

  it('keeps the worktree when git cannot answer for the branch', async () => {
    // An unresolvable branch reports `unknown`, not an error. Absent an answer
    // the only safe reading is "do not delete".
    const { cleanup, deleted } = makeCleanup({ status: null });

    const result = await cleanup.removeIfSafe(JOB);

    expect(result).toEqual({ deleted: false, reason: 'unknown', branch: 'ticket-abc' });
    expect(deleted).toEqual([]);
  });

  it('stops the PR preview and clears the job branch pointers when it deletes', async () => {
    // Anything still pointing INTO the worktree has to be torn down before the
    // checkout vanishes, exactly as the manual delete endpoint does.
    const { cleanup, cleared, stopped, emitted } = makeCleanup({ status: { mergedIntoBase: true, ahead: 1 } });

    await cleanup.removeIfSafe(JOB);

    expect(stopped).toEqual([{ jobId: 'job_1', reason: 'worktree_deleted' }]);
    expect(cleared).toEqual(['job_1']);
    expect(emitted.map(([name, , kind]) => [name, kind])).toEqual([['job:change', 'updated']]);
  });

  it('reports a git failure rather than claiming the worktree is gone', async () => {
    const { cleanup } = makeCleanup({
      status: { mergedIntoBase: true, ahead: 1 },
      deleteImpl: async () => { throw new Error('worktree is locked'); },
    });

    await expect(cleanup.removeIfSafe(JOB)).rejects.toThrow('worktree is locked');
  });

  it('keeps the worktree when the job has none', async () => {
    const noWorktree = { ...JOB, gitWorktreePath: null } as unknown as Job;
    const { cleanup, deleted } = makeCleanup({ status: { mergedIntoBase: true, ahead: 1 }, job: noWorktree });

    const result = await cleanup.removeIfSafe(noWorktree);

    expect(result).toEqual({ deleted: false, reason: 'no_worktree', branch: 'ticket-abc' });
    expect(deleted).toEqual([]);
  });

  it('asks branch-statuses for this branch under the project base', async () => {
    // The verdict must be measured against the project's OWN base branch — a
    // project whose base is `main` must not be judged against `master`.
    const { cleanup, getBranchStatuses } = makeCleanup({ status: { mergedIntoBase: false, ahead: 0 } });

    await cleanup.removeIfSafe(JOB);

    expect(getBranchStatuses).toHaveBeenCalledWith('p1', ['ticket-abc'], { baseBranch: 'master' });
  });

  // ── The tree must be exactly what the job recorded ────────────────────────
  it('removes the worktree at the path the job recorded, not one rebuilt from the branch', async () => {
    // A legacy per-job session worktree lives OUTSIDE ~/worktrees/<key>; rebuilding
    // the path from the branch would miss it, report success, and orphan it.
    const legacy = { ...JOB, gitBranch: 'session/job_1/ticket-abc', gitWorktreePath: '/data/sessions/job_1' } as unknown as Job;
    const { cleanup, deleted } = makeCleanup({
      job: legacy,
      status: { mergedIntoBase: true, ahead: 1 },
      listed: [{ branch: 'session/job_1/ticket-abc', worktreePath: '/data/sessions/job_1' }],
    });

    const result = await cleanup.removeIfSafe(legacy);

    expect(result.deleted).toBe(true);
    expect(deleted.map((d) => d.path)).toEqual(['/data/sessions/job_1']);
  });

  it('refuses a recorded path that is not a linked worktree of the repo', async () => {
    // The path column is data, not proof. If git doesn't list it as a linked
    // worktree (stale row, or it points at the MAIN checkout, which list()
    // excludes), nothing here may rm -rf it.
    const { cleanup, deleted } = makeCleanup({
      status: { mergedIntoBase: true, ahead: 1 },
      listed: [{ branch: 'ticket-other', worktreePath: '/wt/ticket-other' }],
    });

    const result = await cleanup.removeIfSafe(JOB);

    expect(result).toEqual({ deleted: false, reason: 'no_worktree', branch: 'ticket-abc' });
    expect(deleted).toEqual([]);
  });

  it('never removes a worktree that has the base branch checked out', async () => {
    const onBase = { ...JOB, gitBranch: 'master', gitWorktreePath: '/wt/master' } as unknown as Job;
    const { cleanup, deleted } = makeCleanup({
      job: onBase,
      status: { mergedIntoBase: false, ahead: 0 },
      listed: [{ branch: 'master', worktreePath: '/wt/master' }],
    });

    const result = await cleanup.removeIfSafe(onBase);

    expect(result).toEqual({ deleted: false, reason: 'base_branch', branch: 'master' });
    expect(deleted).toEqual([]);
  });

  // ── A worktree is per TASK, and a task can have several jobs ─────────────
  it('refuses while another live job is working in the same worktree', async () => {
    // A later job on the same ticket reuses the worktree. Ending the first job
    // must not pull the tree out from under the second one's terminals.
    const other = { ...JOB, id: 'job_2', status: 'working' } as unknown as Job;
    const { cleanup, deleted } = makeCleanup({
      status: { mergedIntoBase: true, ahead: 1 },
      jobsInProject: [JOB, other],
    });

    const result = await cleanup.removeIfSafe(JOB);

    expect(result).toEqual({ deleted: false, reason: 'in_use', branch: 'ticket-abc' });
    expect(deleted).toEqual([]);
  });

  it('proceeds when the only other job on the worktree is already completed, and clears its pointer too', async () => {
    // A finished job has no processes in the tree; leaving its pointer would
    // dangle at a path that no longer exists.
    const done = { ...JOB, id: 'job_done', status: 'completed' } as unknown as Job;
    const { cleanup, deleted, cleared } = makeCleanup({
      status: { mergedIntoBase: true, ahead: 1 },
      jobsInProject: [JOB, done],
    });

    const result = await cleanup.removeIfSafe(JOB);

    expect(result.deleted).toBe(true);
    expect(deleted).toHaveLength(1);
    expect(cleared.sort()).toEqual(['job_1', 'job_done']);
  });

  // ── The final word is git's, at removal time ──────────────────────────────
  it('reports uncommitted, not deleted, when the tree turned dirty after the assessment', async () => {
    // Between the safety check and the removal a file appeared. The unforced
    // `git worktree remove` refuses; that refusal is the honest outcome.
    const { cleanup, cleared } = makeCleanup({
      status: { mergedIntoBase: true, ahead: 1 },
      dirtyAtRemoval: true,
    });

    const result = await cleanup.removeIfSafe(JOB);

    expect(result).toEqual({ deleted: false, reason: 'uncommitted', branch: 'ticket-abc' });
    // The job still points at its (surviving) worktree.
    expect(cleared).toEqual([]);
  });


  it('remove() refuses a recorded path git does not list, even when forced', async () => {
    // deleteAt() falls through to rm -rf when git reports "not a working tree".
    // A stale row must never be able to aim that at an arbitrary directory —
    // the explicit delete endpoint goes through here too.
    const { cleanup, deleted } = makeCleanup({
      listed: [{ branch: 'ticket-other', worktreePath: '/wt/ticket-other' }],
    });

    await expect(cleanup.remove(JOB, undefined, { force: true })).rejects.toThrow(/not a linked worktree/i);
    expect(deleted).toEqual([]);
  });


  it('counts an ARCHIVED idle job as still in the worktree', async () => {
    // The post-deploy auto-archive archives an idle job WITHOUT tearing down its
    // session; its terminal is still in the tree. "Archived" is not "gone".
    const archived = { ...JOB, id: 'job_arch', status: 'idle', archivedAt: 123 } as unknown as Job;
    const { cleanup, deleted } = makeCleanup({
      status: { mergedIntoBase: true, ahead: 1 },
      jobsInProject: [JOB, archived],
    });

    const result = await cleanup.removeIfSafe(JOB);

    expect(result).toEqual({ deleted: false, reason: 'in_use', branch: 'ticket-abc' });
    expect(deleted).toEqual([]);
  });

  it('remove() refuses a shared worktree even when forced', async () => {
    // The explicit delete endpoint is forced, but "forced" discards the TREE's
    // contents — it does not license pulling it out from under another job.
    const other = { ...JOB, id: 'job_2', status: 'working' } as unknown as Job;
    const { cleanup, deleted } = makeCleanup({ jobsInProject: [JOB, other] });

    await expect(cleanup.remove(JOB, undefined, { force: true })).rejects.toThrow(/still working/);
    expect(deleted).toEqual([]);
  });

  describe('discardWork — the user decided the change is not worth keeping', () => {
    it('marks unmerged and uncommitted verdicts discardable, nothing else', async () => {
      const unmerged = makeCleanup({ status: { mergedIntoBase: false, ahead: 2 } });
      expect(await unmerged.cleanup.assess(JOB)).toEqual({ safe: false, reason: 'unmerged', branch: 'ticket-abc', discardable: true });

      const dirty = makeCleanup({ status: { mergedIntoBase: true, ahead: 1 }, work: { uncommittedFiles: 3 } });
      expect(await dirty.cleanup.assess(JOB)).toEqual({ safe: false, reason: 'uncommitted', branch: 'ticket-abc', discardable: true });

      const safe = makeCleanup({ status: { mergedIntoBase: true, ahead: 1 } });
      expect((await safe.cleanup.assess(JOB)).discardable).toBe(false);

      const unknown = makeCleanup({ status: null });
      expect(await unknown.cleanup.assess(JOB)).toMatchObject({ reason: 'unknown', discardable: false });

      const other = { ...JOB, id: 'job_2', status: 'working' } as unknown as Job;
      const shared = makeCleanup({ status: { mergedIntoBase: false, ahead: 2 }, jobsInProject: [JOB, other] });
      expect(await shared.cleanup.assess(JOB)).toMatchObject({ reason: 'in_use', discardable: false });
    });

    it('removes an unmerged worktree, forced, only when asked to discard', async () => {
      const kept = makeCleanup({ status: { mergedIntoBase: false, ahead: 2 } });
      expect(await kept.cleanup.removeIfSafe(JOB)).toEqual({ deleted: false, reason: 'unmerged', branch: 'ticket-abc' });
      expect(kept.deleted).toEqual([]);

      const gone = makeCleanup({ status: { mergedIntoBase: false, ahead: 2 } });
      expect(await gone.cleanup.removeIfSafe(JOB, undefined, { discardWork: true }))
        .toEqual({ deleted: true, reason: 'unmerged', branch: 'ticket-abc' });
      expect(gone.deleted).toEqual([{ path: '/wt/ticket-abc', branch: 'ticket-abc', folder: '/proj', force: true }]);
      expect(gone.cleared).toEqual(['job_1']);
    });

    it('removes a tree with uncommitted changes when asked to discard', async () => {
      const { cleanup, deleted } = makeCleanup({ status: { mergedIntoBase: true, ahead: 1 }, work: { uncommittedFiles: 3 } });
      expect(await cleanup.removeIfSafe(JOB, undefined, { discardWork: true }))
        .toEqual({ deleted: true, reason: 'uncommitted', branch: 'ticket-abc' });
      expect(deleted).toHaveLength(1);
      expect(deleted[0].force).toBe(true);
    });

    it('still refuses what is not the job\'s own work to discard', async () => {
      const other = { ...JOB, id: 'job_2', status: 'working' } as unknown as Job;
      const shared = makeCleanup({ status: { mergedIntoBase: false, ahead: 2 }, jobsInProject: [JOB, other] });
      expect(await shared.cleanup.removeIfSafe(JOB, undefined, { discardWork: true }))
        .toEqual({ deleted: false, reason: 'in_use', branch: 'ticket-abc' });
      expect(shared.deleted).toEqual([]);

      const unknown = makeCleanup({ status: null });
      expect(await unknown.cleanup.removeIfSafe(JOB, undefined, { discardWork: true }))
        .toMatchObject({ deleted: false, reason: 'unknown' });
      expect(unknown.deleted).toEqual([]);

      const onBase = makeCleanup({ job: { ...JOB, gitBranch: 'master' } as Job, status: { mergedIntoBase: false, ahead: 2 } });
      expect(await onBase.cleanup.removeIfSafe({ ...JOB, gitBranch: 'master' } as Job, undefined, { discardWork: true }))
        .toMatchObject({ deleted: false, reason: 'base_branch' });
      expect(onBase.deleted).toEqual([]);
    });
  });
});
