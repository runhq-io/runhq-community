/**
 * dispatchBaseSync — hand the reconciliation of a project's LOCAL base branch to
 * a coder, after a merge landed on GitHub but could not be fast-forwarded into
 * the workspace's checkout (the `BaseBranchSyncResult` failure outcomes).
 *
 * The shared core of the "Sync in a job" button (`POST .../base-sync/resolve`)
 * and the automatic behavior (`autoSyncBaseEnabled`, see
 * AutoGithubFollowupService), so the two can never disagree on which job gets the
 * work order or what it says. It mirrors {@link dispatchResolveConflicts}, but is
 * keyed on the base BRANCH — the merge is already done, there is no PR to act on.
 */
import type { BaseBranchSyncOutcome, Job } from '@runhq/server-protocol';
import { buildBaseSyncInstruction } from './baseSyncInstruction.js';
import { driveJobMessage, type JobMessageDispatch } from '../coder/driveJobMessage.js';
import type { JobActGuard } from '../privacy/JobPrivacy.js';
import type { CoderFollowupTriggerRouter, CoderFollowupWorkflowSvc } from './driveCoderFollowup.js';
import {
  endedByPerson,
  recordFollowupActivity,
  type FollowupActivityRecorder,
  type FollowupChannelService,
  type FollowupEventBus,
  type FollowupSender,
  type FollowupTodoService,
} from './githubJobFollowup.js';

/** The refused-fast-forward outcomes a coder can act on. Anything else means there
 *  is nothing to reconcile in a job. */
export type DispatchableBaseSyncOutcome = Extract<
  BaseBranchSyncOutcome,
  'diverged' | 'dirty' | 'checked_out_elsewhere' | 'fetch_failed' | 'merge_failed'
>;

const DISPATCHABLE: ReadonlySet<string> = new Set<DispatchableBaseSyncOutcome>([
  'diverged', 'dirty', 'checked_out_elsewhere', 'fetch_failed', 'merge_failed',
]);

export function isDispatchableBaseSyncOutcome(outcome: unknown): outcome is DispatchableBaseSyncOutcome {
  return typeof outcome === 'string' && DISPATCHABLE.has(outcome);
}

export interface BaseSyncJobService {
  get(id: string): Job | null;
  getByGitBranch(serverId: string, branch: string): Job | null;
  listByTodoId(todoId: string, options?: { includeArchived?: boolean }): Job[];
  listByProject(projectId: string, options?: { includeArchived?: boolean }): Job[];
  updateStatus(id: string, status: Job['status'], fields?: { statusSummary?: string | null; result?: string | null; error?: string | null }): Job | null;
  unarchive(jobId: string): boolean;
}

export interface BaseSyncFollowupDeps {
  serverId: string;
  /** Who may act on which job (services/privacy/JobPrivacy.ts); RunHQ's own (`auto`) follow-ups reach no private job. */
  privacy: JobActGuard;
  jobService: BaseSyncJobService;
  channelService: FollowupChannelService;
  todoService?: FollowupTodoService | null;
  eventBus?: FollowupEventBus | null;
  triggerRouter: CoderFollowupTriggerRouter;
  workflowSvc?: CoderFollowupWorkflowSvc;
  /** Reads which local files stand in the merge's way (`dirty` only). Advisory. */
  projectRepoService?: { blockingPathsForBase(projectId: string, baseBranch: string): Promise<string[]> } | null;
  /**
   * Re-measures the checkout before a work order is sent: a failure can be fixed
   * (by a coder, by hand) between being reported and being acted on. `resolved` /
   * `none` mean "nothing to do any more"; anything else dispatches.
   */
  baseSyncRecheck?: { recheck(projectId: string): Promise<string> } | null;
  /** Records each dispatched sync in the ticket ACTIVITY log (best-effort). */
  activityRecorder?: FollowupActivityRecorder | null;
}

export type BaseSyncOutcome =
  | ({ kind: 'dispatched' } & JobMessageDispatch)
  | { kind: 'alreadyCurrent' }
  | { kind: 'needsAgent'; todoId: string }
  /** The job resolved is mid-run (auto trigger only — a person pressing the button
   *  on a busy job is a deliberate choice). */
  | { kind: 'busy' }
  /** A person ended the merged job's session (auto trigger only) — see `endedByPerson`. */
  | { kind: 'ended'; job: Job }
  | { kind: 'noJob' };

/**
 * Resolve a job, reopen it, and hand its coder the base-sync work order.
 *
 * Resolution order:
 *  1. `jobId` — the job a surface's button belongs to. A branch name is a lossy
 *     stand-in for it (`getByGitBranch` answers with the NEWEST job on a branch
 *     anywhere on the workspace), so a named job wins. Never trusted blindly: it
 *     must belong to this project and have a channel.
 *  2. The job on `branch` — the merged PR's head. In the worktree workflow nothing
 *     is ever checked out on the base branch itself, so a base-branch lookup finds
 *     no job; the instruction sends the coder to the shared checkout instead.
 *  3. Any job on that branch's task (a freshly assigned agent).
 *  4. Manual only: the project's most recently worked coder — a push or a boot
 *     names no branch, and "no job" to a user looking at one is a dead end. The
 *     automatic path never guesses: it only acts on a merge it can attribute.
 */
export async function dispatchBaseSync(
  deps: BaseSyncFollowupDeps,
  args: {
    projectId: string;
    baseBranch: string;
    outcome: DispatchableBaseSyncOutcome;
    branch: string | null;
    jobId?: string | null;
    sender: FollowupSender;
    trigger: 'manual' | 'auto';
    /** The member who pressed the button (`manual`); null for RunHQ's own (`auto`). */
    actingUserId: string | null;
  },
): Promise<BaseSyncOutcome> {
  const { serverId, jobService, todoService, projectRepoService, baseSyncRecheck } = deps;
  const { projectId, baseBranch, outcome, branch, jobId, sender, trigger } = args;

  // Only a RECORDED "it's over" refuses. No record (`unknown`) or an error
  // re-measuring is not evidence the base is current, so it dispatches.
  if (baseSyncRecheck) {
    const verdict = await baseSyncRecheck.recheck(projectId).catch(() => 'unknown');
    if (verdict === 'resolved' || verdict === 'none') return { kind: 'alreadyCurrent' };
  }

  // `getByGitBranch` searches the WHOLE server; branch names collide across projects.
  const inProject = <T extends { projectId?: string | null }>(j: T | null | undefined): T | null =>
    j && j.projectId === projectId ? j : null;
  const coderBranch = branch ?? baseBranch;
  const taskTodoId = todoService?.getTodoIdByBranch(serverId, coderBranch) ?? null;
  const namedJob = jobId ? inProject(jobService.get(jobId)) : null;
  let job: Job | null =
    (namedJob?.channelId ? namedJob : null) ??
    inProject(jobService.getByGitBranch(serverId, coderBranch)) ??
    (taskTodoId
      ? (jobService.listByTodoId(taskTodoId, { includeArchived: true }).find((j) => j.channelId && j.projectId === projectId) ?? null)
      : null);
  if ((!job || !job.channelId) && taskTodoId) return { kind: 'needsAgent', todoId: taskTodoId };
  if ((!job || !job.channelId) && trigger === 'manual') {
    job = jobService
      .listByProject(projectId)
      .filter((j) => j.channelId && j.agentId)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
  }
  if (!job || !job.channelId) return { kind: 'noJob' };
  if (endedByPerson(job, trigger)) return { kind: 'ended', job };
  // A job under a follow-up has been reopened, so `completed` is its "safe to
  // drive" signal — the same rule auto-resolve uses.
  if (trigger === 'auto' && job.status !== 'completed') return { kind: 'busy' };

  // Which local files stand in the merge's way — read fresh from the checkout,
  // never from a request: this text becomes a coder's work order.
  let blockedPaths: string[] | undefined;
  if (outcome === 'dirty' && projectRepoService) {
    blockedPaths = await projectRepoService.blockingPathsForBase(projectId, baseBranch).catch(() => undefined);
  }
  const dispatch = await driveJobMessage(deps, {
    job: { ...job, channelId: job.channelId },
    instruction: buildBaseSyncInstruction({ baseBranch, outcome, blockedPaths }),
    reopenSummary: `Reopened to sync local ${baseBranch} with origin`,
    conversationId: `base-sync:${baseBranch}`,
    logTag: 'base-sync',
    sender,
    actingUserId: args.actingUserId,
    origin: 'runhq',
  });
  // Logged only once a run actually started, like the other follow-ups.
  if (dispatch.dispatched) {
    await recordFollowupActivity(deps, { job, branch, kind: 'base_sync', trigger, sender, baseBranch });
  }
  return { kind: 'dispatched', ...dispatch };
}
