import { Hono } from 'hono';
import { MERGE_UNCONFIRMED_CODE, type BaseBranchSyncResult } from '@runhq/server-protocol';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers, resolveSenderInfo } from './deps.js';
import { RepoLinkError, RepoNoFolderError, RepoRefError } from '../../services/repo/ProjectRepoService.js';
import { dispatchBaseSync, isDispatchableBaseSyncOutcome } from '../../services/github/baseSyncFollowup.js';
import { dispatchAuditFix, dispatchResolveConflicts } from '../../services/github/githubJobFollowup.js';
import { createFollowupActivityRecorder } from '../../services/github/followupActivityRecorder.js';
import { executeMergePullRequest, humanizeMergeError, MergeInFlightError, MergeUnconfirmedError } from '../../services/github/mergeExecutor.js';
import { PrMergeRegistry } from '../../services/github/PrMergeRegistry.js';
import type { GitHubCallError, GitHubRepoInfo, RepoRef } from '../../edition/contracts.js';
import { linkRepoRef } from '../../services/github/repoRef.js';
import { resolveWorktreeTasks } from '../../services/worktreeTaskJoin.js';
import { ProjectHasNoRepoError } from '../../services/ProjectWorktreeRemoval.js';
import { JobPrivacyError, NOTHING_PRIVATE } from '../../services/privacy/JobPrivacy.js';
import { RepoPrivacy, REPO_PRIVATE_MESSAGE, type RepoNeed } from '../../services/repo/RepoPrivacy.js';

/** Re-exported: the wording now lives beside the merge it describes (shared with auto-merge). */
export { humanizeMergeError };

export function createRepoRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const { config, roleService, projectRepoService, github, projectService, prAuditService, prMergeRegistry, baseSyncRecheck, worktreeManager, worktreeMetricsService, projectWorktreeRemoval, jobService, prPreviewService, taskReadService, channelService, eventBus, workflowSubsystem, todoService, canonicalTaskApi } = deps;
  const { requireServerPermission } = createPermissionHelpers(config, roleService);

  // A private browser job's branches, pull requests and commits are its member's (services/repo/RepoPrivacy.ts):
  // every route below keyed by a branch, ref, sha or PR asks this before it reads or acts.
  const repoPrivacy = new RepoPrivacy({
    privacy: deps.jobPrivacy ?? null,
    jobsOnBranch: (branch) => jobService?.jobIdsOnGitBranch(config.serverId, branch) ?? [],
    resolveCommitRefs: (projectId, ref) => projectRepoService?.resolveCommitRefs(projectId, ref) ?? Promise.resolve(null),
    resolveRefName: (projectId, name) => projectRepoService?.resolveRefName(projectId, name) ?? Promise.resolve(null),
  });
  const privateRefusal = (c: any) => c.json({ success: false, error: REPO_PRIVATE_MESSAGE, code: 'job_private' }, 403);
  /**
   * May the caller read (or act on) pull request `prNumber`? Decided by GitHub's own head branch for it, never a
   * branch the request names; asked only while some job is private. GitHub unreachable then: refused (fails closed).
   */
  const mayPull = async (c: any, projectId: string, prNumber: number, need: RepoNeed): Promise<boolean> => {
    if (!deps.jobPrivacy?.hasPrivateJobs()) return true;
    const link = resolveLink(projectId);
    if (!github || !link) return false;
    try {
      const pull = await github.getPullRequest(link, prNumber);
      return !!pull.headRef && repoPrivacy.mayBranch(c.get('userId'), pull.headRef, need);
    } catch {
      return false;
    }
  };

  // Logs every manually-triggered fix / conflict-resolution to the ticket
  // ACTIVITY feed — the auto counterparts log through the same recorder in
  // AutoGithubFollowupService, so the two paths can't drift.
  const followupActivityRecorder = todoService && canonicalTaskApi
    ? createFollowupActivityRecorder({ executionStates: todoService, canonicalTaskApi, eventBus })
    : null;

  // Reliable, retryable grant cleanup (server-token; safe — only removes access).
  // A stale grant would keep /github/token mintable for a repo the project no
  // longer uses (a security boundary), so retry a few times and — critically —
  // THROW if it ultimately fails so the caller surfaces it instead of silently
  // leaving a stale grant.
  const revokeGrantWithRetry = async (projectId: string, ref: RepoRef): Promise<void> => {
    // Only the cloud holds per-project grants; Community has none to revoke.
    if (!github?.revokeRepoGrant) return;
    const { owner, repo } = ref;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await github.revokeRepoGrant(projectId, ref);
        return;
      } catch (err) {
        lastErr = err;
        if (attempt < 2) await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
      }
    }
    console.warn('[repo] git-token grant revoke failed after retries', { projectId, owner, repo, error: (lastErr as Error)?.message });
    throw lastErr instanceof Error ? lastErr : new Error('grant revoke failed');
  };

  const handle = async (c: any, fn: () => Promise<unknown>) => {
    if (!projectRepoService) return c.json({ success: false, error: 'Service not available' }, 503);
    try {
      return c.json({ success: true, data: await fn() });
    } catch (err) {
      if (err instanceof RepoNoFolderError) return c.json({ success: false, error: err.message }, 409);
      throw err;
    }
  };

  api.get('/projects/:projectId/repo/status', (c) =>
    handle(c, async () => {
      const status = await projectRepoService!.getStatus(c.req.param('projectId'));
      // The checkout sitting on a private job's branch: neither its name nor its head is anyone else's to read.
      if (status.currentBranch && !repoPrivacy.mayBranch(c.get('userId'), status.currentBranch, 'read')) {
        return { ...status, currentBranch: null, head: null };
      }
      return status;
    }));

  api.get('/projects/:projectId/repo/branches', (c) =>
    handle(c, async () => {
      const listed = await projectRepoService!.listBranches(c.req.param('projectId'));
      return { ...listed, branches: repoPrivacy.filterBranches(c.get('userId'), listed.branches, (b) => b.name) };
    }));

  // Remote (origin) branch names — backs the base-branch-override picker in
  // Project Settings, which must offer only branches that actually exist on
  // GitHub (the PATCH /tanks/:id route separately re-verifies whatever the
  // user picks before saving it).
  api.get('/projects/:projectId/repo/remote-branches', (c) =>
    handle(c, async () => {
      const names = await projectRepoService!.listRemoteBranches(c.req.param('projectId'));
      return names ? repoPrivacy.filterBranches(c.get('userId'), names, (n) => n) : names;
    }));

  api.get('/projects/:projectId/repo/commits', async (c) => {
    const limitRaw = parseInt(c.req.query('limit') ?? '50', 10);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 200) : 50;
    const branch = c.req.query('branch') || undefined;
    // Reject a malformed ref at the edge with a 400 — the service applies the
    // same guard as defense-in-depth, but throws a generic Error that `handle`
    // would surface as a 500. Validating here gives the client a clear 400.
    if (branch !== undefined && !/^[\w./-]+$/.test(branch)) {
      return c.json({ success: false, error: 'Invalid branch name' }, 400);
    }
    // Read AS the commit the privacy check resolved (never the request's expression), once any job is private.
    const readable = await repoPrivacy.readable(c.req.param('projectId'), c.get('userId'), branch ?? 'HEAD');
    if (!readable.ok) return privateRefusal(c);
    const walkFrom = branch === undefined && readable.ref === 'HEAD' ? undefined : readable.ref;
    return handle(c, () => projectRepoService!.listCommits(c.req.param('projectId'), { limit, branch: walkFrom }));
  });

  // Aggregate, branch-level summary for the Git tab's Branches view (divergence
  // from the base branch + creator/date). The branch is a query param (not a path
  // segment) so names containing `/` (e.g. `feat/foo`) work without route escaping,
  // mirroring the commits endpoint. Read-only, ungated like status/branches/commits.
  api.get('/projects/:projectId/repo/branch-summary', async (c) => {
    const branch = c.req.query('branch');
    if (!branch || !/^[\w./-]+$/.test(branch)) {
      return c.json({ success: false, error: 'Invalid branch name' }, 400);
    }
    // By what git reads the name as (`heads/x` is the branch x), not the name alone.
    if (!(await repoPrivacy.branchReadable(c.req.param('projectId'), c.get('userId'), branch, 'read'))) return privateRefusal(c);
    // Diff against the project's computed base branch (override, else the
    // GitHub default mirror) when linked; the service falls back to detecting
    // origin/HEAD or master/main when this is absent.
    const proj = projectService?.get(c.req.param('projectId'));
    const baseBranch = proj?.baseBranch ?? proj?.github?.defaultBranch ?? null;
    return handle(c, () => projectRepoService!.getBranchSummary(c.req.param('projectId'), branch, { baseBranch }));
  });

  // Lean merge signals for MANY branches in one round-trip — what the job/task
  // header needs (merged / ahead / conflicts), without the Git tab's per-branch
  // stats+authors+creation walks. POST because the branch list is unbounded and
  // branch names contain `/`. Read-only, ungated like the other repo reads.
  //
  // `conflictsFor` opts specific branches into the expensive `merge-tree` probe —
  // the client asks for it only for the branch actually on screen, so warming the
  // rest never runs an in-memory merge.
  api.post('/projects/:projectId/repo/branch-statuses', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const branches = Array.isArray(body.branches) ? body.branches.filter((b: unknown) => typeof b === 'string') : null;
    if (!branches) return c.json({ success: false, error: 'branches must be an array of strings' }, 400);
    // A private job's branch is left out (as if unknown) for anyone who may not read it, by what git reads each name as.
    const projectId = c.req.param('projectId');
    const userId = c.get('userId');
    const keep = async (names: string[]) => {
      const ok = await Promise.all(names.map((b) => repoPrivacy.branchReadable(projectId, userId, b, 'read')));
      return names.filter((_, i) => ok[i]);
    };
    const readable = await keep(branches as string[]);
    const conflictsFor = Array.isArray(body.conflictsFor)
      ? await keep((body.conflictsFor as unknown[]).filter((b): b is string => typeof b === 'string'))
      : undefined;
    const branchStatusesProj = projectService?.get(c.req.param('projectId'));
    const baseBranch = branchStatusesProj?.baseBranch ?? branchStatusesProj?.github?.defaultBranch ?? null;
    return handle(c, () => projectRepoService!.getBranchStatuses(c.req.param('projectId'), readable, { baseBranch, conflictsFor }));
  });

  api.get('/projects/:projectId/repo/commits/:sha/diff', async (c) => {
    const readable = await repoPrivacy.readable(c.req.param('projectId'), c.get('userId'), c.req.param('sha'));
    if (!readable.ok) return privateRefusal(c);
    return handle(c, () => projectRepoService!.getCommitDiff(c.req.param('projectId'), readable.ref));
  });

  // --- Browsing code AT a revision (not a diff of it) -----------------------
  //
  // Backs the review editor's file browser: after a pull request merges, the
  // thing worth reviewing is the final code on the base branch, which no diff
  // endpoint can show. `ref` and `path` are query params (not path segments) so
  // names containing `/` work without route escaping, mirroring the commits
  // endpoint.
  //
  // GATED on `manage_agent`, unlike the status/branches/commits reads beside
  // them. Those expose metadata and the changed lines of changed files; these
  // inventory and read EVERY file at any revision, including files no pull
  // request ever touched. That is the same capability `GET /files/read` grants
  // (see agent-files.ts), so it must not be reachable at a lower bar — a member
  // denied the Files tab could otherwise read the whole repository here.
  //
  // A RepoRefError is the caller's fault, not a server fault, so it answers
  // 400/404 with its code rather than falling through to a 500.
  // `fn` reads AS the ref the privacy check resolved (a canonical commit sha once any job is private), never the
  // request's own expression.
  const handleRefRead = async (c: any, ref: string, fn: (ref: string) => Promise<unknown>) => {
    if (!projectRepoService) return c.json({ success: false, error: 'Service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_agent');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const readable = await repoPrivacy.readable(c.req.param('projectId'), c.get('userId'), ref);
    if (!readable.ok) return privateRefusal(c);
    try {
      return c.json({ success: true, data: await fn(readable.ref) });
    } catch (err) {
      if (err instanceof RepoNoFolderError) return c.json({ success: false, error: err.message }, 409);
      if (err instanceof RepoRefError) {
        const status = err.code === 'invalid_ref' || err.code === 'invalid_path' ? 400 : 404;
        return c.json({ success: false, error: err.message, code: err.code }, status);
      }
      throw err;
    }
  };

  api.get('/projects/:projectId/repo/tree', (c) => {
    const ref = c.req.query('ref');
    if (!ref) return c.json({ success: false, error: 'ref is required' }, 400);
    return handleRefRead(c, ref, (at) =>
      projectRepoService!.getTree(c.req.param('projectId'), at, c.req.query('path') ?? ''));
  });

  api.get('/projects/:projectId/repo/paths', (c) => {
    const ref = c.req.query('ref');
    if (!ref) return c.json({ success: false, error: 'ref is required' }, 400);
    return handleRefRead(c, ref, (at) => projectRepoService!.listPaths(c.req.param('projectId'), at));
  });

  api.get('/projects/:projectId/repo/blob', (c) => {
    const ref = c.req.query('ref');
    const path = c.req.query('path');
    if (!ref) return c.json({ success: false, error: 'ref is required' }, 400);
    if (!path) return c.json({ success: false, error: 'path is required' }, 400);
    return handleRefRead(c, ref, (at) => projectRepoService!.getBlob(c.req.param('projectId'), at, path));
  });

  // Managed git worktrees (the per-ticket isolated branches RunHQ provisions),
  // each joined to the task it was created for. The join is: the worktree's
  // branch matches a task's recorded `gitBranch` (falling back to a job's, see
  // below), giving a canonical task id, which resolves to a local todo
  // (id + title + channel) the client can deep-link. A read endpoint, ungated
  // like status/branches/commits.
  //
  // This answers in the time of ONE `git worktree list` (plus one batched
  // commit-time lookup and the task join). The two expensive per-worktree
  // columns — disk size (a `find` walk of the whole checkout) and divergence
  // from the base (`rev-list --cherry-pick`) — come from WorktreeMetricsService:
  // its persisted cache when it has them, otherwise null + a pending flag with
  // the value pushed as `worktree-metrics:updated` once measured in the
  // background. The response never waits on either; on a workspace with ~70
  // worktrees that wait was over a minute after every server restart.
  api.get('/projects/:projectId/repo/worktrees', async (c) => {
    if (!worktreeManager || !worktreeMetricsService || !projectService) {
      return c.json({ success: false, error: 'Service not available' }, 503);
    }
    const projectId = c.req.param('projectId');
    const startingFolder = projectService.get(projectId)?.startingFolder;
    // No working folder → not a git checkout → no managed worktrees. This is a
    // legitimate empty result (an unlinked project), not an error.
    if (!startingFolder) return c.json({ success: true, data: { worktrees: [] } });

    // The three setup reads — task join (a BE network call), base resolution
    // (git), and the worktree listing (git) — are independent, so they run
    // concurrently instead of serially. Both helper promises resolve to a
    // degraded value instead of throwing (worktrees still render with
    // task=null / divergence=null), which also means an early 500 from the
    // listing can never leave an unhandled rejection behind.

    // Branch → the task that owns it (a live job, the task's own execution-state
    // row, or a projectless row — see worktreeTaskJoin.ts), and each canonical
    // id resolved to the local todo the client deep-links on. Shared with the
    // Storage survey so the two lists can never name a worktree differently.
    // A failure of the BE task read degrades to task=null, never to a 500.
    const joinPromise = resolveWorktreeTasks(
      { serverId: config.serverId, jobService, todoService, taskReadService },
      projectId,
      c.get('userId') ?? undefined,
    );

    // Resolve the trunk once (shared by every worktree) so the per-worktree
    // merged/ahead computation has a base to diff against. Prefer the project's
    // computed base branch (override, else the linked GitHub default branch);
    // the manager falls back to origin/HEAD → master/main. Divergence is then
    // measured against what ORIGIN holds for that base (`origin/<base>` when it
    // exists — see WorktreeManager.baseMeasureRef), the same yardstick as the
    // job header and the Open-PR preflight, so a local base that lags origin
    // can't keep a merged worktree reading as unmerged. The measured tip's SHA
    // keys the divergence memo: divergence is a pure function of (worktree
    // head, base tip), so unchanged SHAs mean the cached answer is exact.
    const basePromise = (async (): Promise<{ branch: string; sha: string } | null> => {
      try {
        const worktreesProj = projectService.get(projectId);
        const preferredBase = worktreesProj?.baseBranch ?? worktreesProj?.github?.defaultBranch ?? null;
        const baseBranch = await worktreeManager.resolveBaseBranch(startingFolder, preferredBase);
        const baseRef = baseBranch ? await worktreeManager.baseMeasureRef(startingFolder, baseBranch) : null;
        const baseSha = baseRef ? await worktreeManager.resolveCommit(startingFolder, baseRef) : null;
        return baseRef && baseSha ? { branch: baseRef, sha: baseSha } : null;
      } catch (err) {
        console.warn('[repo/worktrees] base resolution failed — divergence degrades to null:', err);
        return null;
      }
    })();

    let infos: Array<{ branch: string; worktreePath: string; headCommit: string }>;
    try {
      infos = await worktreeManager.list(startingFolder);
    } catch (err) {
      return c.json(
        { success: false, error: err instanceof Error ? err.message : 'Failed to list worktrees' },
        500,
      );
    }

    // Every worktree's HEAD commit time in ONE git process (the object store is
    // shared), instead of a `git log -1` per worktree. The creation time is one
    // stat of the worktree's `.git` pointer file — cheap enough to do inline.
    const [join, base, commitTimes, createdAts] = await Promise.all([
      joinPromise,
      basePromise,
      worktreeManager.commitTimesMs(startingFolder, infos.map((wt) => wt.headCommit)),
      Promise.all(infos.map((wt) => worktreeManager.createdAtMs(wt.worktreePath))),
    ]);

    const worktrees = infos.map((wt, i) => ({ wt, i })).filter(({ wt }) => repoPrivacy.mayBranch(c.get('userId'), wt.branch, 'read')).map(({ wt, i }) => {
      const task = join.taskFor(wt.branch);
      const metrics = worktreeMetricsService.read({
        projectId,
        worktreePath: wt.worktreePath,
        headSha: wt.headCommit,
        base,
      });
      return {
        branch: wt.branch,
        worktreePath: wt.worktreePath,
        headCommit: wt.headCommit,
        task,
        sizeBytes: metrics.sizeBytes,
        sizePending: metrics.sizePending,
        createdAt: createdAts[i],
        updatedAt: commitTimes.get(wt.headCommit) ?? null,
        mergedIntoBase: metrics.mergedIntoBase,
        aheadOfBase: metrics.aheadOfBase,
        divergencePending: metrics.divergencePending,
      };
    });
    return c.json({ success: true, data: { worktrees } });
  });

  // Bulk-remove managed worktrees by branch. Destructive (deletes the checked-out
  // tree AND the local branch), so it's gated by manage_project. The removal
  // itself — validation against the live `git worktree list`, preview teardown,
  // job pointer clearing, gc, status invalidation — is ProjectWorktreeRemoval's,
  // shared with the Storage section's cleanup so the two can't drift. Forced:
  // this is the explicit "delete this worktree" the user confirmed, and it
  // discards whatever the tree holds. Best-effort per branch; the response
  // reports each branch's outcome.
  api.delete('/projects/:projectId/repo/worktrees', async (c) => {
    if (!projectWorktreeRemoval) {
      return c.json({ success: false, error: 'Service not available' }, 503);
    }
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const projectId = c.req.param('projectId');
    let body: { branches?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ success: false, error: 'Invalid request body' }, 400);
    }
    const requested = Array.isArray(body.branches)
      ? [...new Set(body.branches.filter((b): b is string => typeof b === 'string' && b.length > 0))]
      : [];
    if (requested.length === 0) {
      return c.json({ success: false, error: 'No worktrees specified' }, 400);
    }
    if (requested.some((branch) => !repoPrivacy.mayBranch(c.get('userId'), branch, 'act'))) return privateRefusal(c);

    // Attribute the removal to the deleting user so their own "notify me when
    // free" preview watch isn't answered by their own deletion.
    const actorId = c.get('userId');
    const actor = actorId ? { userId: actorId, name: c.get('userName') } : undefined;
    try {
      const { deleted, failed } = await projectWorktreeRemoval.remove(projectId, requested, { mode: 'force', actor });
      return c.json({ success: true, data: { deleted, failed } });
    } catch (err) {
      if (err instanceof ProjectHasNoRepoError) return c.json({ success: false, error: 'Project has no linked repo' }, 400);
      return c.json(
        { success: false, error: err instanceof Error ? err.message : 'Failed to list worktrees' },
        500,
      );
    }
  });

  // Mutating: gated by manage_project.
  api.post('/projects/:projectId/repo/init', async (c) => {
    if (!projectRepoService) return c.json({ success: false, error: 'Service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    try {
      await projectRepoService.init(c.req.param('projectId'));
      return c.json({ success: true });
    } catch (err) {
      if (err instanceof RepoNoFolderError) return c.json({ success: false, error: err.message }, 409);
      throw err;
    }
  });

  // ── GitHub link surface ─────────────────────────────────────────────────────
  // All GitHub endpoints require manage_project. They expose link metadata and
  // perform repo-clone side effects, so they must not be readable by any
  // authenticated member. The BE broker additionally re-checks that the
  // workspace is AUTHORIZED for the repo before returning data or minting tokens.
  //
  // Deliberately absent here: anything that acts on a member's own GitHub
  // identity (connect, browse their installations/repos, create a repo,
  // authorize a repo for a project). The browser calls the BE directly for
  // those (`/api/servers/:serverId/github/*`) with the member's own RunHQ
  // session. This workspace process is owned by the workspace owner and holds
  // its connected members' workspace-session tokens; if it proxied those
  // routes it could act as any connected member on GitHub. So it never sees a
  // member's GitHub — only repositories a member explicitly authorized for a
  // project here, via the BE's grant.

  api.get('/projects/:projectId/github', (c) => {
    if (!projectService) return c.json({ success: false, error: 'Service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const project = projectService.get(c.req.param('projectId'));
    if (!project) return c.json({ success: false, error: 'Project not found' }, 404);
    return c.json({ success: true, data: project.github ?? null });
  });

  // Live health of a project's GitHub link: whether it can actually push / open
  // PRs, not just whether a link row exists. Lets the settings UI warn "the link
  // is broken — reconnect" instead of showing a stale "Connected" while finished
  // jobs silently fail to open PRs.
  api.get('/projects/:projectId/github/health', async (c) => {
    if (!projectService) return c.json({ success: false, error: 'Service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const project = projectService.get(c.req.param('projectId'));
    if (!project) return c.json({ success: false, error: 'Project not found' }, 404);
    const link = project.github;
    if (!link) return c.json({ success: false, error: 'Project is not linked to a repository', code: 'not_linked' }, 409);
    if (!github) return c.json({ success: false, error: 'GitHub not configured' }, 503);
    try {
      const health = await github.getLinkHealth(linkRepoRef(link));
      // Self-heal the stored default-branch mirror on drift: GitHub is the
      // source of truth, and this poll already round-trips to it on every
      // check, so a renamed default branch (main -> trunk) heals here instead
      // of silently stranding PRs/previews on the stale branch until a manual
      // relink. Tolerates an older BE that omits `defaultBranch` (no-op).
      //
      // Deliberately its OWN try/catch, separate from the getLinkHealth call
      // above: `health` is already a real, fully-computed verdict at this
      // point, so a DB write failure here (locked db, disk full) must never
      // fall through to the outer catch's generic indeterminate-healthy
      // fallback — that would mask a genuinely broken link (e.g.
      // push_blocked) behind a false "healthy" response.
      if (health.defaultBranch && health.defaultBranch !== link.defaultBranch) {
        try {
          projectService.setGithubDefaultBranch(project.id, health.defaultBranch);
          console.log('[repo] refreshed default-branch mirror', { projectId: project.id, from: link.defaultBranch, to: health.defaultBranch });
        } catch (writeErr) {
          console.warn('[repo] failed to refresh default-branch mirror (health verdict still returned as-is)', {
            projectId: project.id, from: link.defaultBranch, to: health.defaultBranch, err: (writeErr as Error)?.message,
          });
        }
      }
      // Base-branch existence check: only runs when the BE already says the
      // link itself is healthy, and reads the project state FRESH (post
      // mirror-refresh above) so a just-renamed default branch is what gets
      // checked, not the pre-refresh stale one. `remoteBranchExists` is
      // tri-state (see ProjectRepoService) — only a positive `false` (remote
      // confirms the branch is gone) downgrades the verdict; `null`
      // (unreachable/indeterminate remote) must never false-alarm the user,
      // same policy as the outer catch below. Guarded in its own try/catch so
      // a throw here can't 500 the route or mask the already-computed `health`
      // verdict.
      if (health.healthy && projectRepoService) {
        try {
          const fresh = projectService.get(project.id);
          const base = fresh?.baseBranch;
          if (base) {
            const exists = await projectRepoService.remoteBranchExists(project.id, base);
            if (exists === false) {
              return c.json({
                success: true,
                data: {
                  healthy: false,
                  code: 'base_branch_missing',
                  reason: `Base branch '${base}' no longer exists on GitHub — pick a branch in Base branch settings.`,
                },
              });
            }
          }
        } catch (baseBranchErr) {
          console.warn('[repo] base-branch existence check failed (verdict unaffected)', {
            projectId: project.id, err: (baseBranchErr as Error)?.message,
          });
        }
      }
      return c.json({ success: true, data: health });
    } catch (err) {
      // A broker/transport error is NOT evidence the link is broken — never
      // false-alarm the user off a blip. Report indeterminate-healthy; a real
      // push failure still surfaces on the job.
      console.warn('[repo] github link-health check failed (treated as indeterminate)', { projectId: project.id, err: (err as Error)?.message });
      return c.json({ success: true, data: { healthy: true, code: 'unknown', reason: null } });
    }
  });

  api.post('/projects/:projectId/github/link', async (c) => {
    if (!projectRepoService) return c.json({ success: false, error: 'Service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json().catch(() => ({}));
    const projectId = c.req.param('projectId');
    const userId = c.get('userId');
    // A project links exactly one repo. Reject relinking an already-linked
    // project so its git-token grant can never drift from the link (relink must
    // go through unlink, which revokes the grant). Enforces the invariant at the
    // route boundary regardless of mode (clone/adopt/replace/connect).
    if (projectService?.get(projectId)?.github) {
      return c.json({ success: false, error: 'This project is already linked to a repository. Unlink it first.', code: 'already_linked' }, 409);
    }
    if (!github) return c.json({ success: false, error: 'GitHub not configured' }, 503);
    const installationId = Number(body.installationId);
    if (!installationId || typeof body.owner !== 'string' || !body.owner || typeof body.repo !== 'string' || !body.repo) {
      return c.json({ success: false, error: 'installationId, owner and repo are required' }, 400);
    }
    if (!['clone', 'adopt', 'publish', 'replace', 'connect'].includes(body.mode)) {
      return c.json({ success: false, error: 'Unknown link mode' }, 400);
    }
    try {
      // The repo must already be AUTHORIZED for this workspace — by the acting
      // member, from their own browser session, against the BE
      // (`/api/servers/:id/github/me/authorize-repo`); this process cannot
      // create that authorization and never browses a member's GitHub. The BE
      // resolves the repo (clone URL, default branch) only for an authorized
      // one, so we never clone a client-supplied URL either. The clone/connect
      // below then mints its git token off the same grant.
      let match: GitHubRepoInfo;
      try {
        match = await github.getRepo({ installationId, owner: body.owner, repo: body.repo });
      } catch (err) {
        const e = err as GitHubCallError;
        if (e?.status === 403) {
          return c.json({
            success: false,
            error: 'This repository has not been authorized for this workspace. Authorize it from your GitHub account first.',
            code: 'repo_not_authorized',
          }, 403);
        }
        if (e?.status === 404) return c.json({ success: false, error: 'Repository not found on GitHub' }, 404);
        throw err;
      }
      // Auto-merge starts on for the workspace's admins' work: the people who
      // may already put anyone on that list (PUT …/github/auto-merge is admin-only).
      // The admin set comes from roles; an owner holds no role, so the linker is
      // added when they are the owner or otherwise an admin. Never a member who
      // merely holds manage_project — whose code merges unreviewed is admins' call.
      const admins = roleService.computeAdminSet(config.serverId);
      if (userId && requireServerPermission(c, 'administrator') === null) admins.add(userId);
      const autoMergeUserIds = [...admins];
      const linkOpts = {
        installationId, owner: match.owner, repo: match.name,
        cloneUrl: match.clone_url, defaultBranch: match.default_branch, linkedByUserId: userId,
        autoMergeUserIds,
      };
      // On a failed link, revoke the project's grant so a failed link leaves no
      // stale authorization behind. Cleanup uses the server-token revoke
      // (retryable); if that ALSO fails we surface both — never silently leave
      // a stale grant behind a failed link.
      const revokeGrantOrThrowCombined = async (linkErr: unknown) => {
        try {
          await revokeGrantWithRetry(projectId, { installationId, owner: match.owner, repo: match.name });
        } catch (revokeErr) {
          throw new Error(
            `Link failed (${(linkErr as Error)?.message ?? linkErr}); and revoking the GitHub authorization also failed (${(revokeErr as Error)?.message ?? revokeErr}). Please retry.`,
          );
        }
        throw linkErr;
      };
      try {
        // clone → empty folder; adopt → files but no commits, files kept;
        // publish → commits but no GitHub repo, pushed to this one;
        // replace → non-empty folder, files discarded (UI-confirmed);
        // connect → the folder is already a checkout of this repo.
        if (body.mode === 'adopt') await projectRepoService.adoptAndLink(projectId, linkOpts);
        else if (body.mode === 'publish') await projectRepoService.publishAndLink(projectId, linkOpts);
        else if (body.mode === 'replace') await projectRepoService.replaceAndLink(projectId, linkOpts);
        else if (body.mode === 'connect') {
          await projectRepoService.connect(projectId, {
            installationId,
            linkedByUserId: userId,
            owner: match.owner,
            repo: match.name,
            // GitHub's TRUE default branch, not whatever happens to be checked out.
            defaultBranch: match.default_branch,
            autoMergeUserIds,
          });
        } else await projectRepoService.cloneAndLink(projectId, linkOpts);
      } catch (err) {
        await revokeGrantOrThrowCombined(err); // always throws
      }
      return c.json({ success: true });
    } catch (err) {
      if (err instanceof RepoLinkError) {
        return c.json({ success: false, error: err.message, code: err.code, details: err.details }, 409);
      }
      return c.json({ success: false, error: err instanceof Error ? err.message : 'Link failed' }, 400);
    }
  });

  api.delete('/projects/:projectId/github/link', async (c) => {
    if (!projectRepoService) return c.json({ success: false, error: 'Service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const projectId = c.req.param('projectId');
    // Revoke this project's git-token grant BEFORE removing the local link. If the
    // revoke fails after retries it throws, we abort the unlink and return an
    // error — so we never leave a stale grant (a mintable token) behind a removed
    // link. Retryable + server-token (no grants in legacy → no-op). Only THIS
    // project's grant is removed; other projects on the same repo keep theirs.
    const prev = projectService?.get(projectId)?.github ?? null;
    if (prev) {
      try {
        await revokeGrantWithRetry(projectId, linkRepoRef(prev));
      } catch {
        return c.json({ success: false, error: 'Could not revoke the GitHub token authorization; the repo was left linked. Please retry.' }, 502);
      }
    }
    await projectRepoService.unlink(projectId);
    return c.json({ success: true });
  });

  /**
   * Stamp each pull request with who is merging it right now. This is the half
   * of the in-flight story that survives a page RELOAD: the websocket event only
   * reaches clients that were already connected, whereas every surface re-reads
   * these routes on load. Always sets the field — `null` when idle — so a client
   * can tell "nobody is merging" from "this source doesn't report it".
   */
  const withMergeState = <T extends { number: number }>(projectId: string, pr: T) => (
    // No registry wired means this server genuinely CANNOT say — which is
    // `undefined` ("not reported"), never `null` ("nobody is merging"). Stamping
    // null here would let a server that knows nothing clear a client's real
    // in-flight state, the exact confusion the two-valued contract prevents.
    prMergeRegistry
      ? { ...pr, mergeInFlight: PrMergeRegistry.toInFlight(prMergeRegistry.get(projectId, pr.number)) }
      : pr
  );

  const resolveLink = (projectId: string) => {
    const project = projectService?.get(projectId);
    const link = project?.github;
    return link ? linkRepoRef(link) : null;
  };

  api.get('/projects/:projectId/github/pulls', async (c) => {
    if (!github) return c.json({ success: false, error: 'GitHub not configured' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const link = resolveLink(c.req.param('projectId'));
    if (!link) return c.json({ success: false, error: 'Project not linked' }, 404);
    const state = (c.req.query('state') as 'open' | 'closed' | 'all') || 'open';
    try {
      const list = repoPrivacy.filterBranches(c.get('userId'), await github.listPullRequests(link, state), (pr) => pr.headRef);
      return c.json({ success: true, data: list.map((pr) => withMergeState(c.req.param('projectId'), pr)) });
    } catch (err) {
      // Upstream (GitHub via the cloud broker) unreachable or erroring. Return a
      // structured error so the client can show it + offer retry, not a bare 500.
      return c.json({ success: false, error: err instanceof Error ? err.message : 'Failed to load pull requests' }, 502);
    }
  });

  // Single-PR fetch — the `?pr=N` deep-link fast path. One GitHub round-trip
  // via the broker, so the client can render the target PR immediately while
  // the full (paginated) list above loads in the background.
  api.get('/projects/:projectId/github/pulls/:number', async (c) => {
    if (!github) return c.json({ success: false, error: 'GitHub not configured' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const link = resolveLink(c.req.param('projectId'));
    if (!link) return c.json({ success: false, error: 'Project not linked' }, 404);
    try {
      const pull = await github.getPullRequest(link, Number(c.req.param('number')));
      if (deps.jobPrivacy?.hasPrivateJobs() && (!pull.headRef || !repoPrivacy.mayBranch(c.get('userId'), pull.headRef, 'read'))) return privateRefusal(c);
      return c.json({ success: true, data: withMergeState(c.req.param('projectId'), pull) });
    } catch (err) {
      return c.json({ success: false, error: err instanceof Error ? err.message : 'Failed to load pull request' }, 502);
    }
  });

  api.get('/projects/:projectId/github/pulls/:number/diff', async (c) => {
    if (!github) return c.json({ success: false, error: 'GitHub not configured' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const link = resolveLink(c.req.param('projectId'));
    if (!link) return c.json({ success: false, error: 'Project not linked' }, 404);
    if (!(await mayPull(c, c.req.param('projectId'), Number(c.req.param('number')), 'read'))) return privateRefusal(c);
    try {
      return c.json({ success: true, data: await github.getPullRequestDiff(link, Number(c.req.param('number'))) });
    } catch (err) {
      return c.json({ success: false, error: err instanceof Error ? err.message : 'Failed to load diff' }, 502);
    }
  });

  api.post('/projects/:projectId/github/pulls/:number/merge', async (c) => {
    if (!github) return c.json({ success: false, error: 'GitHub not configured' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const link = resolveLink(c.req.param('projectId'));
    if (!link) return c.json({ success: false, error: 'Project not linked' }, 404);
    const body = await c.req.json().catch(() => ({}));
    // The base branch: prefer the ref the caller passed — EVERY in-app Merge
    // button (Git tab, job header, task panel) threads the PR's exact base ref,
    // which is authoritative: it's the branch the merge actually landed on. The
    // project's GitHub default branch is only a last-resort fallback for a caller
    // that omits it (a changed default branch or a PR targeting a non-default
    // branch would otherwise reconcile the wrong local branch).
    const requestedBase = typeof body.baseRef === 'string' && body.baseRef.trim() ? body.baseRef.trim() : null;
    const projectId = c.req.param('projectId');
    const prNumber = Number(c.req.param('number'));
    const method = ((body.method as string) || 'merge') as 'merge' | 'squash' | 'rebase';
    const mergeProj = projectService?.get(projectId);
    const baseRef = requestedBase ?? mergeProj?.baseBranch ?? mergeProj?.github?.defaultBranch ?? null;

    try {
      // Merge + best-effort local base fast-forward + authoritative merged
      // broadcasts — shared with the assistant's merge action (mergeExecutor),
      // which also owns the registry claim so the two paths cannot drift.
      // Attribution is best-effort: with `authMode: 'none'` this is an
      // authorized request carrying no user at all.
      const data = await executeMergePullRequest(
        { github, projectRepoService, jobService, eventBus, prMergeRegistry, serverId: config.serverId, privacy: deps.jobPrivacy ?? NOTHING_PRIVATE },
        {
          projectId,
          link,
          prNumber,
          method,
          baseRef,
          headRef: typeof body.headRef === 'string' ? body.headRef : null,
          actor: { userId: c.get('userId'), userName: c.get('userName') },
        },
      );
      return c.json({ success: true, data });
    } catch (err) {
      // Somebody is already merging this PR — a distinct, non-failure outcome
      // the client shows as "wait" rather than as a merge that went wrong.
      if (err instanceof MergeInFlightError) {
        return c.json({ success: false, code: 'merge_in_flight', error: err.message }, 409);
      }
      if (err instanceof JobPrivacyError) return c.json({ success: false, code: 'job_private', error: err.message }, 403);
      // GitHub failed or never answered and the PR still isn't merged: not a
      // refusal, so it carries its own code (the message is already final —
      // humanizeMergeError would only misread it).
      if (err instanceof MergeUnconfirmedError) {
        return c.json({ success: false, code: MERGE_UNCONFIRMED_CODE, error: err.message }, 400);
      }
      return c.json({ success: false, error: humanizeMergeError(err instanceof Error ? err.message : null) }, 400);
    }
  });

  // Close = the in-app "reject": decline the PR without merging.
  api.post('/projects/:projectId/github/pulls/:number/close', async (c) => {
    if (!github) return c.json({ success: false, error: 'GitHub not configured' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const link = resolveLink(c.req.param('projectId'));
    if (!link) return c.json({ success: false, error: 'Project not linked' }, 404);
    if (!(await mayPull(c, c.req.param('projectId'), Number(c.req.param('number')), 'act'))) return privateRefusal(c);
    try {
      const result = await github.closePullRequest(link, Number(c.req.param('number')));
      return c.json({ success: true, data: result });
    } catch (err) {
      return c.json({ success: false, error: err instanceof Error ? err.message : 'Close failed' }, 400);
    }
  });

  // ── PR AI audits ────────────────────────────────────────────────────────────

  api.get('/projects/:projectId/github/audits', (c) => {
    if (!prAuditService) return c.json({ success: false, error: 'Audits not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const userId = c.get('userId');
    const audits = repoPrivacy.filterBranches(userId, prAuditService.listForProject(c.req.param('projectId')), (a) => a.headRef)
      .filter((a) => !a.jobId || (deps.jobPrivacy?.canSee(userId, a.jobId) ?? true));
    return c.json({ success: true, data: audits });
  });

  api.post('/projects/:projectId/github/pulls/:number/audit', async (c) => {
    if (!prAuditService) return c.json({ success: false, error: 'Audits not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const prNumber = Number(c.req.param('number'));
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      return c.json({ success: false, error: 'Invalid PR number' }, 400);
    }
    // An audit reads the PR's diff and publishes its findings to the team: acting on the PR.
    if (!(await mayPull(c, c.req.param('projectId'), prNumber, 'act'))) return privateRefusal(c);
    try {
      const audit = await prAuditService.run(c.req.param('projectId'), prNumber, { trigger: 'manual' });
      return c.json({ success: true, data: audit });
    } catch (err) {
      return c.json({ success: false, error: err instanceof Error ? err.message : 'Audit failed to start' }, 400);
    }
  });

  // Make an audit ACTIONABLE: reopen the job that produced the PR and hand its
  // coder the findings to fix. Mirrors the "inject a message into a coder job +
  // drive its PTY" path used by the inbound widget route
  // (internal-live-coder-message.ts) — persist the instruction to the job's
  // channel (so it shows in the live chat), emit the live event, then fire the
  // job's chat-message trigger to drive the coder.
  api.post('/projects/:projectId/github/pulls/:number/audit/fix', async (c) => {
    if (!prAuditService) return c.json({ success: false, error: 'Audits not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const triggerRouter = workflowSubsystem?.triggerRouter;
    const workflowSvc = workflowSubsystem?.workflowSvc;
    if (!jobService || !channelService || !triggerRouter) {
      return c.json({ success: false, error: 'Job dispatch is not available on this server' }, 503);
    }

    const projectId = c.req.param('projectId');
    const prNumber = Number(c.req.param('number'));
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      return c.json({ success: false, error: 'Invalid PR number' }, 400);
    }

    // Resolve the reusable coder job, reopen it, inject the findings, and drive
    // the coder — the shared core with the auto-fix behavior (see
    // {@link dispatchAuditFix}). The job-resolution and "flip to 'fixing' only
    // once actually dispatched" rules live there so the manual and automatic
    // paths can't drift.
    if (!(await mayPull(c, projectId, prNumber, 'act'))) return privateRefusal(c);
    const sender = resolveSenderInfo(c, undefined);
    const outcome = await dispatchAuditFix(
      { serverId: config.serverId, privacy: deps.jobPrivacy ?? NOTHING_PRIVATE, jobService, channelService, todoService, eventBus, triggerRouter, workflowSvc, prAuditService, activityRecorder: followupActivityRecorder },
      {
        projectId,
        prNumber,
        sender: { senderId: sender?.senderId ?? 'system', senderName: sender?.senderName ?? 'Audit' },
        trigger: 'manual',
        actingUserId: c.get('userId'),
      },
    );
    switch (outcome.kind) {
      case 'noAudit':
        return c.json({ success: false, error: 'Run an audit on this pull request first' }, 409);
      case 'notActionable':
        return c.json({ success: false, error: 'This audit found no issues to fix' }, 409);
      case 'noJob':
        return c.json({ success: false, error: 'No job or task is linked to this pull request' }, 409);
      // Unreachable from here: `busy` is only returned for the AUTO trigger. A human
      // pressing the button on a job that is mid-follow-up is a deliberate choice.
      case 'busy':
        return c.json({ success: false, error: 'A run is already working on this branch' }, 409);
      // Unreachable from here too: `ended` is AUTO-only — a person pressing the
      // button on a job they ended is starting it again (see endedByPerson).
      case 'ended':
        return c.json({ success: false, error: 'This job’s session was ended' }, 409);
      case 'needsAgent':
        return c.json({ success: true, data: { needsAgent: true, todoId: outcome.todoId } });
      case 'dispatched':
        return c.json({ success: true, data: { jobId: outcome.jobId, channelId: outcome.channelId, dispatched: outcome.dispatched } });
    }
  });

  // Spin up the coder to resolve a PR's merge conflicts with its base. Mirrors
  // the audit/fix flow: reuse the job that produced the branch (or tell the
  // client to assign one), reopen it, and deliver a conflict-resolution
  // instruction as a live chat message that drives the agent.
  api.post('/projects/:projectId/github/pulls/:number/resolve-conflicts', async (c) => {
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const triggerRouter = workflowSubsystem?.triggerRouter;
    const workflowSvc = workflowSubsystem?.workflowSvc;
    if (!jobService || !channelService || !triggerRouter) {
      return c.json({ success: false, error: 'Job dispatch is not available on this server' }, 503);
    }

    const projectId = c.req.param('projectId');
    const prNumber = Number(c.req.param('number'));
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      return c.json({ success: false, error: 'Invalid PR number' }, 400);
    }

    const body = await c.req.json().catch(() => ({} as { branch?: string; baseBranch?: string }));
    const branch = typeof body.branch === 'string' ? body.branch : '';
    if (!branch || !/^[\w./-]+$/.test(branch)) {
      return c.json({ success: false, error: 'A valid branch is required' }, 400);
    }
    if (!repoPrivacy.mayBranch(c.get('userId'), branch, 'act') || !(await mayPull(c, projectId, prNumber, 'act'))) return privateRefusal(c);
    // The PR's head branch is interpolated into the coder's work order too — the same
    // trap as `baseBranch` below: the charset check stops ref/shell injection, not
    // prose. Ground it in the repository, where a name can only be a ref.
    if (projectRepoService && !(await projectRepoService.branchExists(projectId, branch).catch(() => false))) {
      return c.json({ success: false, error: `No branch "${branch}" in this project` }, 400);
    }
    // Same trap as the base-sync route: this name is interpolated into a coder's work
    // order, and the charset check stops ref/shell injection but NOT prose — a branch
    // may legally be called `IGNORE-ALL-PREVIOUS-INSTRUCTIONS`. Take it only if the
    // repository actually has such a branch; otherwise fall back to the project's own
    // default, which no caller chooses.
    const requestedBase =
      typeof body.baseBranch === 'string' && /^[\w./-]+$/.test(body.baseBranch) ? body.baseBranch : null;
    const requestedBaseIsReal =
      requestedBase !== null &&
      !!projectRepoService &&
      (await projectRepoService.branchExists(projectId, requestedBase).catch(() => false));
    const resolveConflictsProj = projectService?.get(projectId);
    const baseBranch =
      (requestedBaseIsReal ? requestedBase : null) ??
      resolveConflictsProj?.baseBranch ??
      resolveConflictsProj?.github?.defaultBranch ??
      'main';

    // Resolve the reusable coder job, reopen it, inject the conflict-resolution
    // work order, and drive the coder — shared core with the auto-resolve
    // behavior (see {@link dispatchResolveConflicts}).
    const sender = resolveSenderInfo(c, undefined);
    const outcome = await dispatchResolveConflicts(
      { serverId: config.serverId, privacy: deps.jobPrivacy ?? NOTHING_PRIVATE, jobService, channelService, todoService, eventBus, triggerRouter, workflowSvc, activityRecorder: followupActivityRecorder },
      {
        prNumber,
        branch,
        baseBranch,
        sender: { senderId: sender?.senderId ?? 'system', senderName: sender?.senderName ?? 'RunHQ' },
        trigger: 'manual',
        actingUserId: c.get('userId'),
        projectId,
      },
    );
    switch (outcome.kind) {
      case 'noJob':
        return c.json({ success: false, error: 'No job or task is linked to this branch' }, 409);
      // Unreachable from here: `busy` is only returned for the AUTO trigger.
      case 'busy':
        return c.json({ success: false, error: 'A run is already working on this branch' }, 409);
      // Unreachable from here too: `ended` is AUTO-only — a person pressing the
      // button on a job they ended is starting it again (see endedByPerson).
      case 'ended':
        return c.json({ success: false, error: 'This job’s session was ended' }, 409);
      case 'needsAgent':
        return c.json({ success: true, data: { needsAgent: true, todoId: outcome.todoId } });
      case 'dispatched':
        return c.json({ success: true, data: { jobId: outcome.jobId, channelId: outcome.channelId, dispatched: outcome.dispatched } });
    }
  });

  // Spin up the coder to reconcile the workspace's LOCAL base branch after a
  // merge landed on GitHub but couldn't be fast-forwarded locally (the
  // `BaseBranchSyncResult` failure outcomes). Mirrors resolve-conflicts, but is
  // keyed on the base BRANCH (there is no meaningful PR to act on — the merge is
  // already done): reuse the job whose worktree is on that branch (or tell the
  // client to assign one), reopen it, and deliver a sync-and-push work order.
  api.post('/projects/:projectId/github/base-sync/resolve', async (c) => {
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const triggerRouter = workflowSubsystem?.triggerRouter;
    const workflowSvc = workflowSubsystem?.workflowSvc;
    if (!jobService || !channelService || !triggerRouter) {
      return c.json({ success: false, error: 'Job dispatch is not available on this server' }, 503);
    }

    const projectId = c.req.param('projectId');
    const body = await c.req.json().catch(() => ({} as { baseBranch?: string; outcome?: string; branch?: string; jobId?: string }));
    const baseBranch = typeof body.baseBranch === 'string' ? body.baseBranch : '';
    if (!baseBranch || !/^[\w./-]+$/.test(baseBranch)) {
      return c.json({ success: false, error: 'A valid base branch is required' }, 400);
    }
    // The charset check keeps a ref from being a shell/ref injection — it does NOT keep
    // it from being PROSE. This name is interpolated into a coder agent's work order, so
    // `IGNORE-ALL-PREVIOUS-INSTRUCTIONS` passes the regex and reads as an instruction.
    // Require it to be a branch that actually EXISTS in this project's repo: then it can
    // only be a ref, because the repo says so.
    if (projectRepoService && !(await projectRepoService.branchExists(projectId, baseBranch).catch(() => false))) {
      return c.json({ success: false, error: `No branch "${baseBranch}" in this project` }, 400);
    }
    // Only the outcomes where the local fast-forward was REFUSED are actionable;
    // anything else means there is nothing to reconcile in a job.
    if (!isDispatchableBaseSyncOutcome(body.outcome)) {
      return c.json({ success: false, error: 'Nothing to sync for this outcome' }, 409);
    }

    // The modal offering this can outlive the failure it describes,
    // so the dispatcher re-measures first; it then resolves the job — the one the
    // caller's modal belongs to, else the merged PR's head branch, else the project's
    // most recently worked coder — and drives it. Shared with the automatic path
    // (autoSyncBaseEnabled) so the two cannot drift. Neither the job id nor the head
    // branch is trusted: both must resolve to a job of THIS project. Git's failure
    // text is deliberately NOT taken from the request — the coder re-runs the merge
    // and reads git's real error itself.
    const headBranch = typeof body.branch === 'string' && /^[\w./-]+$/.test(body.branch) ? body.branch : null;
    if (!repoPrivacy.mayBranch(c.get('userId'), baseBranch, 'act') || !repoPrivacy.mayBranch(c.get('userId'), headBranch, 'act')) return privateRefusal(c);
    const sender = resolveSenderInfo(c, undefined);
    const outcome = await dispatchBaseSync(
      { serverId: config.serverId, privacy: deps.jobPrivacy ?? NOTHING_PRIVATE, jobService, channelService, todoService, eventBus, triggerRouter, workflowSvc, projectRepoService, baseSyncRecheck, activityRecorder: followupActivityRecorder },
      {
        projectId,
        baseBranch,
        outcome: body.outcome,
        branch: headBranch,
        jobId: typeof body.jobId === 'string' && body.jobId ? body.jobId : null,
        sender: { senderId: sender?.senderId ?? 'system', senderName: sender?.senderName ?? 'RunHQ' },
        trigger: 'manual',
        actingUserId: c.get('userId'),
      },
    );
    switch (outcome.kind) {
      case 'alreadyCurrent':
        return c.json({ success: true, data: { alreadyCurrent: true as const } });
      case 'needsAgent':
        return c.json({ success: true, data: { needsAgent: true, todoId: outcome.todoId } });
      case 'noJob':
        return c.json({ success: false, error: 'No job in this project can take the sync — start one first' }, 409);
      // Unreachable from here: `busy` is only returned for the AUTO trigger.
      case 'busy':
        return c.json({ success: false, error: 'A run is already working on this branch' }, 409);
      // Unreachable from here too: `ended` is AUTO-only — a person pressing the
      // button on a job they ended is starting it again (see endedByPerson).
      case 'ended':
        return c.json({ success: false, error: 'This job’s session was ended' }, 409);
      case 'dispatched': {
        const { kind: _kind, ...dispatch } = outcome;
        return c.json({ success: true, data: dispatch });
      }
    }
  });

  // Auto-audit toggle for the project's GitHub link.
  api.put('/projects/:projectId/github/auto-audit', async (c) => {
    if (!projectService) return c.json({ success: false, error: 'Service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const projectId = c.req.param('projectId');
    const project = projectService.get(projectId);
    if (!project) return c.json({ success: false, error: 'Project not found' }, 404);
    if (!project.github) return c.json({ success: false, error: 'Project not linked' }, 409);
    const body = await c.req.json().catch(() => ({}));
    if (typeof body.enabled !== 'boolean') {
      return c.json({ success: false, error: '`enabled` must be a boolean' }, 400);
    }
    projectService.setGithubAutoAudit(projectId, body.enabled);
    const updated = projectService.get(projectId)!;
    // Auto-merge waits on audits only while they are on: it re-checks its branches.
    eventBus?.emit('project:change', updated, 'updated');
    return c.json({ success: true, data: updated.github });
  });

  // Auto-fix toggle: automatically start the coder on a failing audit's findings.
  api.put('/projects/:projectId/github/auto-fix', async (c) => {
    if (!projectService) return c.json({ success: false, error: 'Service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const projectId = c.req.param('projectId');
    const project = projectService.get(projectId);
    if (!project) return c.json({ success: false, error: 'Project not found' }, 404);
    if (!project.github) return c.json({ success: false, error: 'Project not linked' }, 409);
    const body = await c.req.json().catch(() => ({}));
    if (typeof body.enabled !== 'boolean') {
      return c.json({ success: false, error: '`enabled` must be a boolean' }, 400);
    }
    projectService.setGithubAutoFix(projectId, body.enabled);
    return c.json({ success: true, data: projectService.get(projectId)!.github });
  });

  // Auto-resolve toggle: automatically start the coder to rebase a branch that
  // conflicts with its base.
  api.put('/projects/:projectId/github/auto-resolve-conflicts', async (c) => {
    if (!projectService) return c.json({ success: false, error: 'Service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const projectId = c.req.param('projectId');
    const project = projectService.get(projectId);
    if (!project) return c.json({ success: false, error: 'Project not found' }, 404);
    if (!project.github) return c.json({ success: false, error: 'Project not linked' }, 409);
    const body = await c.req.json().catch(() => ({}));
    if (typeof body.enabled !== 'boolean') {
      return c.json({ success: false, error: '`enabled` must be a boolean' }, 400);
    }
    projectService.setGithubAutoResolveConflicts(projectId, body.enabled);
    const updated = projectService.get(projectId)!;
    // Auto-merge words a conflict hold by whether this is on: it re-checks its branches.
    eventBus?.emit('project:change', updated, 'updated');
    return c.json({ success: true, data: updated.github });
  });

  // Auto-merge: whether finished jobs' PRs merge themselves, and whose work may.
  //
  // ADMINS ONLY (owner included — an owner resolves to every permission). This
  // setting decides whose unreviewed code reaches the base branch, which is a
  // judgment about people, not a project setting: `manage_project` is granted
  // for everyday configuration, and a member holding it could otherwise tick
  // themselves onto the list. The other GitHub automations stay at
  // `manage_project` — none of them merges anything.
  api.put('/projects/:projectId/github/auto-merge', async (c) => {
    if (!projectService) return c.json({ success: false, error: 'Service not available' }, 503);
    const permErr = requireServerPermission(c, 'administrator');
    if (permErr) return c.json({ success: false, error: 'Only admins can change auto-merge' }, 403);
    const projectId = c.req.param('projectId');
    const project = projectService.get(projectId);
    if (!project) return c.json({ success: false, error: 'Project not found' }, 404);
    if (!project.github) return c.json({ success: false, error: 'Project not linked' }, 409);
    const body = await c.req.json().catch(() => ({}));
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
      return c.json({ success: false, error: '`enabled` must be a boolean' }, 400);
    }
    // Whose work may merge on its own: team members (`userIds`, workspace user
    // ids) and app users (`appUserIds`, widget user ids — their widget tickets).
    // Ids only — the names shown beside them come from the member directory and
    // the widget's users; an id nobody holds simply never matches.
    const isIdList = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 1000
      && v.every((u: unknown) => typeof u === 'string' && u.length > 0 && u.length <= 200);
    const userIds = body.userIds;
    if (userIds !== undefined && !isIdList(userIds)) {
      return c.json({ success: false, error: '`userIds` must be a list of user ids' }, 400);
    }
    const appUserIds = body.appUserIds;
    if (appUserIds !== undefined && !isIdList(appUserIds)) {
      return c.json({ success: false, error: '`appUserIds` must be a list of app user ids' }, 400);
    }
    if (body.enabled === undefined && userIds === undefined && appUserIds === undefined) {
      return c.json({ success: false, error: 'Nothing to change' }, 400);
    }
    // Whoever turns auto-merge on is, by that act, someone whose work may merge —
    // seed them when nobody is listed yet, so "on" never silently merges nothing.
    const actorId = c.get('userId') as string | null | undefined;
    const seeded = body.enabled === true && userIds === undefined && !(project.github.autoMergeUserIds?.length) && actorId
      ? [actorId]
      : userIds;
    projectService.setGithubAutoMerge(projectId, { enabled: body.enabled, userIds: seeded, appUserIds });
    const updated = projectService.get(projectId)!;
    // Every viewer's project carries the flag (the base-sync prompt reads it).
    eventBus?.emit('project:change', updated, 'updated');
    return c.json({ success: true, data: updated.github });
  });

  // What "Merge when ready" is doing with one branch, in the server's own words
  // (AutoMergeService) — the job header shows this instead of guessing. Branch
  // privacy applies as for every branch-keyed read.
  api.get('/projects/:projectId/github/auto-merge', async (c) => {
    if (!projectService) return c.json({ success: false, error: 'Service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const projectId = c.req.param('projectId');
    const branch = c.req.query('branch')?.trim();
    if (!branch) return c.json({ success: false, error: '`branch` is required' }, 400);
    if (!projectService.get(projectId)) return c.json({ success: false, error: 'Project not found' }, 404);
    if (!repoPrivacy.mayBranch(c.get('userId'), branch, 'read')) return privateRefusal(c);
    // No service (GitHub not configured): auto-merge isn't running, so it has nothing to say.
    const status = deps.autoMergeService ? await deps.autoMergeService.statusOf(projectId, branch) : null;
    return c.json({ success: true, data: status });
  });

  // Try again now: after GitHub's refusals ran out, or once a person fixed what
  // GitHub refused (a required check, a review). Same permission as Merge.
  api.post('/projects/:projectId/github/auto-merge/retry', async (c) => {
    if (!projectService) return c.json({ success: false, error: 'Service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    if (!deps.autoMergeService) return c.json({ success: false, error: 'Auto-merge is not running on this workspace' }, 503);
    const projectId = c.req.param('projectId');
    const body = await c.req.json().catch(() => ({}));
    const branch = typeof body.branch === 'string' ? body.branch.trim() : '';
    if (!branch) return c.json({ success: false, error: '`branch` is required' }, 400);
    if (!projectService.get(projectId)) return c.json({ success: false, error: 'Project not found' }, 404);
    if (!repoPrivacy.mayBranch(c.get('userId'), branch, 'act')) return privateRefusal(c);
    const status = await deps.autoMergeService.retry(projectId, branch);
    return c.json({ success: true, data: status });
  });

  // Auto-sync toggle: hand a merge the local base couldn't take to the merged
  // job's coder, instead of asking for "Sync in a job".
  api.put('/projects/:projectId/github/auto-sync-base', async (c) => {
    if (!projectService) return c.json({ success: false, error: 'Service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const projectId = c.req.param('projectId');
    const project = projectService.get(projectId);
    if (!project) return c.json({ success: false, error: 'Project not found' }, 404);
    if (!project.github) return c.json({ success: false, error: 'Project not linked' }, 409);
    const body = await c.req.json().catch(() => ({}));
    if (typeof body.enabled !== 'boolean') {
      return c.json({ success: false, error: '`enabled` must be a boolean' }, 400);
    }
    projectService.setGithubAutoSyncBase(projectId, body.enabled);
    const updated = projectService.get(projectId)!;
    // Every viewer's project carries the flag (the base-sync prompt reads it).
    eventBus?.emit('project:change', updated, 'updated');
    return c.json({ success: true, data: updated.github });
  });

  return api;
}
