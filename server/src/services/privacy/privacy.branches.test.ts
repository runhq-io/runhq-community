/**
 * A private job's branch and task, over the real stack: the merge guard asked `getByGitBranch`, which names only the
 * NEWEST job on a branch now. A private job whose branch was later cleared (its worktree cleaned up), or re-pointed,
 * left its pull request mergeable by anyone; another member could also start a job on its task, or check its branch
 * out into a shared worktree. Every branch a private job ever held is now its for good (`private_job_branches`).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { closeDb } from '../../db/index.js';
import { executeMergePullRequest } from '../github/mergeExecutor.js';
import { WorktreeManager } from '../WorktreeManager.js';
import { privacyHarness, h, OWNER, CHARLIE, DAVE, type PrivacyHarness } from './privacyHttpHarness.js';

describe('a private job’s branch and task', () => {
  let t: PrivacyHarness;
  const BRANCH = 'ticket-privjob1';

  beforeEach(async () => {
    t = await privacyHarness();
    t.jobService.setGitBranch(t.job.id, BRANCH, null);
  });

  afterEach(() => closeDb());

  function mergeDeps() {
    const merge = vi.fn(async () => ({ merged: true, message: 'ok' }));
    const deps = {
      github: { mergePullRequest: merge, getPullRequest: vi.fn(async () => ({ state: 'open', headRef: BRANCH })) },
      projectRepoService: { syncBaseAfterMerge: vi.fn(async () => ({ status: 'skipped' })) },
      jobService: t.jobService,
      serverId: t.config.serverId,
      privacy: t.privacy,
    };
    return { deps: deps as never, merge };
  }
  const args = (userId: string | null) => ({
    projectId: t.job.projectId, link: { installationId: 1, owner: 'o', repo: 'r' }, prNumber: 7, method: 'squash' as const, headRef: null,
    ...(userId ? { actor: { userId, userName: userId } } : {}),
  });

  it('keeps its pull request its member’s to merge after the branch left the job (newest-job lookup finds nothing)', async () => {
    // Its worktree cleaned up: the job no longer names the branch, which still exists on GitHub with its commits.
    t.jobService.setGitBranch(t.job.id, null, null);
    expect(t.jobService.getByGitBranch(t.config.serverId, BRANCH)).toBeNull();
    for (const who of ['alice', 'dave', null]) {
      const { deps, merge } = mergeDeps();
      await expect(executeMergePullRequest(deps, args(who) as never)).rejects.toMatchObject({ status: 403 });
      expect(merge).not.toHaveBeenCalled();
    }
    const { deps, merge } = mergeDeps();
    await expect(executeMergePullRequest(deps, args('charlie') as never)).resolves.toMatchObject({ merged: true });
    expect(merge).toHaveBeenCalled();
  });

  it('points no other job at the branch, so a newer team job cannot shadow it', () => {
    const before = t.jobService.get(t.teamJob.id)?.gitBranch ?? null;
    t.jobService.setGitBranch(t.teamJob.id, BRANCH, '/somewhere');
    expect(t.jobService.get(t.teamJob.id)?.gitBranch ?? null).toBe(before);
    expect(t.privacy.privateJobsOnBranch(BRANCH)).toEqual([t.job.id]);
  });

  it('refuses a merge whose head GitHub does not tell (fails closed while any job is private)', async () => {
    const { deps, merge } = mergeDeps();
    (deps as unknown as { github: { getPullRequest: () => Promise<unknown> } }).github.getPullRequest = async () => ({ state: 'open', headRef: null });
    await expect(executeMergePullRequest(deps, args('dave') as never)).rejects.toMatchObject({ status: 403 });
    expect(merge).not.toHaveBeenCalled();
  });

  it('makes no shared worktree on the branch, whoever asks', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-priv-'));
    try {
      const wm = new WorktreeManager(root);
      wm.setPrivateBranches((branch) => t.privacy.privateJobsOnBranch(branch).length > 0);
      await expect(wm.create(BRANCH, root, 'main')).rejects.toMatchObject({ status: 403 });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('lets no other member start a job on the task a private job works', async () => {
    const res = await t.start(CHARLIE, { command: 'pay the invoices', remoteBrowser: true, todoId: 'todo_private1' });
    expect(res.status).toBe(201);
    const privateJobId = (await res.json()).data.id;
    for (const who of [OWNER, DAVE]) {
      const other = await t.start(who, { command: 'continue that', todoId: 'todo_private1' });
      expect([who, other.status]).toEqual([who, 403]);
      expect((await other.json()).code).toBe('job_private');
    }
    // Its member starting the task again opens the job it has (one open job per task), never another.
    const again = await t.start(CHARLIE, { command: 'continue', todoId: 'todo_private1' });
    expect(again.status).toBe(200);
    expect((await again.json()).data.id).toBe(privateJobId);
    expect((await t.start(DAVE, { command: 'another task', todoId: 'todo_team1' })).status).toBe(201);
  });
});
