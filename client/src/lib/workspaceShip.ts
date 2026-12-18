/**
 * workspaceShip — the Ship Cockpit's workspace-server surface.
 *
 * Thin wrappers over `githubCall` with an explicit {@link Conn} (minted by
 * `lib/serverSessions`), covering the pre-existing workspace endpoints the
 * cockpit consumes: open PRs + audits + merge (Git tab surface), jobs +
 * messages (session transcript), tank record (deploy environments) and the
 * deploy trigger. No new server routes — same RBAC, same machine pinning.
 */
import { githubCall, type Conn } from '@/api/githubApi';
import type { MergePullRequestResult, PrAudit, RepoPullRequest } from '@runhq/server-protocol';

export type MergeMethod = 'merge' | 'squash' | 'rebase';

/** The slice of a workspace job the cockpit needs to find a ticket's session. */
export interface ShipJob {
  id: string;
  todoId?: string | null;
  /** The job's backing agent channel — where its chat transcript lives. */
  channelId?: string | null;
  gitBranch?: string | null;
  createdAt?: number | string | null;
  status?: string;
}

/**
 * One transcript message from the job's backing channel
 * (GET /api/channels/:id/agent/messages — the agent-conversation store, which
 * is where the chat a user sees in the job panel actually lives; the legacy
 * /api/jobs/:id/messages store is empty for real jobs).
 */
export interface ShipJobMessage {
  id: string;
  role?: 'user' | 'assistant' | 'system';
  content?: string | null;
  senderName?: string | null;
  senderId?: string | null;
  createdAt?: number | string | null;
}

export interface ShipTankEnvironment {
  id: string;
  name?: string | null;
  /** Branch this environment deploys (e.g. "main"); absent on mirrored-only data. */
  branch?: string | null;
  /**
   * Test command run before the deploy command (non-empty ⇒ the env has a test
   * phase, which is what makes "Force deploy (skip tests)" meaningful).
   * Absent on mirrored-only data — presence is only knowable from the tank.
   */
  testCommand?: string | null;
  /** Hex tint for the env's rocket badge; absent = neutral default. */
  color?: string | null;
}

export interface ShipTank {
  id: string;
  name?: string | null;
  deployConfig?: { environments?: ShipTankEnvironment[] } | null;
}

export async function fetchProjectPulls(conn: Conn, projectId: string): Promise<RepoPullRequest[]> {
  const data = await githubCall<RepoPullRequest[]>('GET', `/api/projects/${projectId}/github/pulls?state=open`, undefined, conn);
  return data ?? [];
}

export async function fetchProjectAudits(conn: Conn, projectId: string): Promise<PrAudit[]> {
  const data = await githubCall<PrAudit[]>('GET', `/api/projects/${projectId}/github/audits`, undefined, conn);
  return data ?? [];
}

export function mergeProjectPull(
  conn: Conn,
  projectId: string,
  n: number,
  method: MergeMethod,
  pr?: { baseRef?: string; headRef?: string },
): Promise<MergePullRequestResult | null> {
  return githubCall<MergePullRequestResult>(
    'POST',
    `/api/projects/${projectId}/github/pulls/${n}/merge`,
    { method, baseRef: pr?.baseRef, headRef: pr?.headRef },
    conn,
  );
}

export async function fetchProjectJobs(conn: Conn, projectId: string): Promise<ShipJob[]> {
  const data = await githubCall<ShipJob[]>('GET', `/api/jobs?tankId=${encodeURIComponent(projectId)}`, undefined, conn);
  return data ?? [];
}

export async function fetchJobTranscript(conn: Conn, channelId: string): Promise<ShipJobMessage[]> {
  const data = await githubCall<ShipJobMessage[]>('GET', `/api/channels/${channelId}/agent/messages`, undefined, conn);
  return data ?? [];
}

export function fetchTank(conn: Conn, projectId: string): Promise<ShipTank | null> {
  return githubCall<ShipTank>('GET', `/api/tanks/${projectId}`, undefined, conn);
}

export function triggerDeploy(
  conn: Conn,
  projectId: string,
  environmentId: string,
  opts?: { skipTests?: boolean },
): Promise<unknown> {
  return githubCall(
    'POST',
    `/api/projects/${projectId}/deploy`,
    { environmentId, skipTests: opts?.skipTests === true },
    conn,
  );
}

/**
 * Reject a ticket: move it to `cancelled` and stamp the rejection (the
 * `rejected` flag fires the BE's down-voter refund + up-voter vote-hold
 * economics — a plain cancel would be a silent author withdrawal). Same
 * PATCH the connected board uses (`window.server.todos.update`), reached here
 * via the on-demand session conn.
 */
export function rejectTodo(conn: Conn, todoId: string): Promise<unknown> {
  return githubCall('PATCH', `/api/todos/${todoId}`, { status: 'cancelled', rejected: true }, conn);
}

/**
 * Cancel a ticket WITHOUT the rejection stamp — the silent author-withdrawal
 * path: no voter-refund economics fire. See {@link rejectTodo} for the
 * distinction.
 */
export function cancelTodo(conn: Conn, todoId: string): Promise<unknown> {
  return githubCall('PATCH', `/api/todos/${todoId}`, { status: 'cancelled' }, conn);
}

/**
 * Result of POST .../audit/fix: either the coder was driven on an existing job
 * (jobId/channelId), or no job exists yet and an agent must be assigned to the
 * audited PR's task first (needsAgent + todoId). Mirrors AuditFixResult in
 * hooks/useProjectGithub (the connected Git tab's caller of the same route).
 */
export type ShipAuditFixResult =
  | { jobId: string; channelId: string; dispatched: boolean }
  | { needsAgent: true; todoId: string };

/**
 * Reopen the PR's coder job and hand it the failing audit's findings to fix —
 * the same `POST .../pulls/:n/audit/fix` the Git tab's "Fix issues" uses
 * (manual trigger; the workspace flips the audit to 'fixing' once dispatched).
 */
export function fixAuditIssues(conn: Conn, projectId: string, prNumber: number): Promise<ShipAuditFixResult | null> {
  return githubCall<ShipAuditFixResult>('POST', `/api/projects/${projectId}/github/pulls/${prNumber}/audit/fix`, undefined, conn);
}

/**
 * Result of POST .../resolve-conflicts — same contract as the audit-fix route:
 * either the branch's coder job was reopened (jobId/channelId, with `dispatched`
 * telling whether the agent could actually be driven), or no job exists yet and
 * an agent must be assigned to the PR's task first. Mirrors
 * ResolveConflictsResult in hooks/useProjectGithub (the connected Git tab's
 * caller of the same route).
 */
export type ShipResolveConflictsResult =
  | { jobId: string; channelId: string; dispatched: boolean }
  | { needsAgent: true; todoId: string };

/**
 * Spin up the coder to resolve a PR's merge conflicts with its base — the same
 * `POST .../pulls/:n/resolve-conflicts` behind the Git tab's "Resolve conflicts
 * in a job". `branch` is the PR's head branch (required by the route);
 * `baseBranch` is optional — omitted, the server falls back to the project's
 * default branch.
 */
export function resolvePullConflicts(
  conn: Conn,
  projectId: string,
  prNumber: number,
  branch: string,
  baseBranch?: string,
): Promise<ShipResolveConflictsResult | null> {
  return githubCall<ShipResolveConflictsResult>(
    'POST',
    `/api/projects/${projectId}/github/pulls/${prNumber}/resolve-conflicts`,
    { branch, baseBranch },
    conn,
  );
}
