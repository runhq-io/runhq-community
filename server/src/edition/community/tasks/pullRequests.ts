/**
 * Pull requests for Community tickets.
 *
 * In the cloud, a task update can open or promote the task branch's pull
 * request as a side effect: RunHQ's API does it through the RunHQ GitHub App
 * (be githubRoutes.openPullRequestForReadyTask) and answers the outcome as
 * `prResult`. Community has no such app; whatever GitHub credentials the
 * person configured (a PAT, the gh CLI, their own GitHub App) do it instead,
 * behind {@link TaskPullRequests} (implemented by `GitHubTaskPullRequests`,
 * githubTaskPullRequests.ts, over the edition's `PullRequestOpener`). The store
 * decides WHEN (the same rule as the cloud, {@link decideReadyPrAction}); the
 * implementation decides HOW.
 */
import type { CanonicalTask, CanonicalTaskActivityEntry } from '@runhq/server-protocol';
import type { PrOpenResult } from '../../contracts.js';

/**
 * What a task update asks of its pull request (cloud: `decideReadyPrAction`):
 *
 *   open-draft       the person pressed Open/New PR: open a draft now, whatever the status;
 *   ready            the coder declared the work ready for review (`readyForReview` + done):
 *                    open the PR if missing, mark it ready, and keep the task `done`;
 *   promote-existing the task reached `done` without that declaration (a person marked it
 *                    done, or the job finished heuristically): un-draft an EXISTING PR only,
 *                    never open one.
 */
export type ReadyPrAction =
  | { kind: 'none' }
  | { kind: 'open-draft' }
  | { kind: 'ready'; createIfMissing: true }
  | { kind: 'promote-existing'; createIfMissing: false };

export function decideReadyPrAction(signals: {
  openPullRequest: boolean;
  readyForReview: boolean;
  status: unknown;
}): ReadyPrAction {
  if (signals.openPullRequest) return { kind: 'open-draft' };
  const isDone = signals.status === 'done';
  if (signals.readyForReview && isDone) return { kind: 'ready', createIfMissing: true };
  if (isDone) return { kind: 'promote-existing', createIfMissing: false };
  return { kind: 'none' };
}

/**
 * The ticket's own record, as {@link TaskPullRequests} may read and write it while it works
 * (cloud: the `prDeps` the PATCH route hands openPullRequestForReadyTask). These
 * writes never trigger a pull-request action themselves.
 */
export interface PullRequestTaskAccess {
  /** The task as it stands now (a waiting caller must not act on a status read before it waited). */
  getTask(taskId: string): Promise<CanonicalTask>;
  listActivity(taskId: string): Promise<CanonicalTaskActivityEntry[]>;
  /** Record e.g. `pr_linked` (`metadata: { number, url, branch }`). */
  addActivity(taskId: string, body: Record<string, unknown>): Promise<CanonicalTaskActivityEntry>;
  /** Record a branch reaching GitHub, once per (task, branch). True when THIS call recorded it. */
  recordBranchPushed(taskId: string, input: { content: string; metadata: Record<string, unknown> & { branch: string } }): Promise<boolean>;
  /** Set the task's status (the ready path keeps it `done` once its PR is ready). */
  setStatus(taskId: string, status: string): Promise<CanonicalTask>;
}

export interface PullRequestOpenRequest {
  /** The task as it stands after the update that asked. Carries `workspaceProjectId` (which repo). */
  task: CanonicalTask;
  /** `draft` for Open/New PR; `ready` for the ready / promote paths. */
  mode: 'draft' | 'ready';
  /** False on `promote-existing`: only un-draft an open PR, never open one. */
  createIfMissing: boolean;
  /**
   * A branch the coder declared ready (`readyForReviewBranch`), to try when no push of it is recorded yet
   * (cloud: `recoverBranch`). Null/absent: act on the task's latest recorded branch.
   */
  recoverBranch: string | null;
  /** The durable ready-for-review mark (epoch ms) and the branch it was made for: a PR opened later opens ready. */
  readyForReviewAt: number | null;
  readyForReviewBranch: string | null;
  /** The workspace job bound to the task, when one is. */
  workspaceJobId: string | null;
  tasks: PullRequestTaskAccess;
}

/**
 * Opens, links or promotes a ticket branch's pull request through this
 * server's GitHub credentials. Answers the real outcome — `skipped` with the
 * reason a person can act on, `error` with what GitHub said — never throws for
 * an expected refusal (a throw is reported as `error` by the store).
 */
export interface TaskPullRequests {
  open(request: PullRequestOpenRequest): Promise<PrOpenResult>;
}

/** The answer to an explicit Open PR request on a server with no GitHub connection. */
export const NO_PULL_REQUEST_OPENER_REASON =
  'GitHub isn’t connected on this server, so a pull request can’t be opened. Connect GitHub for this server and try again.';
