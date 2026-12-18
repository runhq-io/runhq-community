/**
 * Edition contracts — the seams between the shared workspace server and what
 * differs between RunHQ editions.
 *
 *   community  RunHQ Community (open source, AGPL-3.0): everything local, on
 *              the user's own machine. No RunHQ cloud API exists for it.
 *   cloud      RunHQ Cloud / Free: tickets, attachments, cron, GitHub App
 *              tokens and identity come from RunHQ's API (`server/src/ee/`).
 *
 * Rules (enforced by `scripts/check-edition-isolation.ts`):
 *   - Shared code depends on these interfaces only, never on an
 *     implementation under `ee/`.
 *   - Community implementations live in `edition/community/` and may import
 *     shared code and these contracts, never `ee/`.
 *   - Which implementation runs is decided by the entry point (the
 *     composition root) at build time — never by a runtime flag. The public
 *     tree has no `ee/` directory at all.
 *
 * This file is public (MIT-compatible types only, no behaviour).
 */
import type {
  CanonicalTask,
  CanonicalTaskActivityEntry,
  CanonicalTaskAttachment,
  CanonicalTaskComment,
  CanonicalTaskFeed,
  GithubLinkHealth,
  GitHubCredentialSource,
  NotificationWire,
  RepoCommitDiff,
  RepoPullRequest,
  ServerEditionCapability,
  ServerEditionId,
  TodoAttachment,
} from '@runhq/server-protocol';
import type { CronOwner } from '../workflow/cronOwner.js';

// ---------------------------------------------------------------------------
// Edition identity
// ---------------------------------------------------------------------------

/**
 * The edition ids and capabilities are wire types (served on `/info`), so they
 * live in the protocol package; these are the same types under the names the
 * server uses.
 */
export type EditionId = ServerEditionId;

/**
 * What an edition can do, served on `/info` so the client renders only what
 * exists. Community's set is fixed at build time; the cloud
 * set is narrowed further per plan by the BE's entitlements.
 */
export type EditionCapability = ServerEditionCapability;

// ---------------------------------------------------------------------------
// TaskStore — tickets, comments, activity, feeds, deploy + PR-audit records
// ---------------------------------------------------------------------------

/** Outcome of a PR-open request (cloud: the BE's `ReadyPrResult`). */
export type PrOpenResult =
  | { status: 'opened' | 'linked_existing' | 'marked_ready'; prNumber: number; url: string }
  | { status: 'skipped'; reason: string }
  | { status: 'error'; message: string };

/** Semantic/lexical ticket search answer. */
export interface SimilarTicketsSearchResult {
  mode: 'hybrid' | 'lexical';
  /** The store ranked only a bounded window of recent tickets and there were more. */
  lexicalTruncated?: boolean;
  tickets: Array<{ id: string; title: string; status: string; upvoteCount: number }>;
}

export interface ActivityFeedEntry {
  id: string;
  canonicalTaskId: string;
  todoTitle: string | null;
  todoChannelId: string | null;
  todoProjectId?: string | null;
  type: string;
  content: string | null;
  metadata: Record<string, unknown> | null;
  attachments: null;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: number;
}

export interface ActivityFeedListResponse {
  entries: ActivityFeedEntry[];
  total: number;
  limit: number;
  offset: number;
}

export interface MemberStatEntry {
  userId: string;
  userName: string;
  isAgent: boolean;
  tasksCreated: number;
  tasksCompleted: number;
  agentsAssigned: number;
  comments: number;
}

export interface MemberActivityBucketMember {
  userId: string;
  userName: string;
  isAgent: boolean;
  total: number;
  created: number;
  completed: number;
  assigned: number;
  comments: number;
}

export interface MemberActivityBucket {
  /** The bucket's label: `YYYY-MM-DD` (day/week start) or `YYYY-MM-01` (month). */
  period: string;
  members: MemberActivityBucketMember[];
}

export interface MemberActivityResponse {
  buckets: MemberActivityBucket[];
}

export type TaskViewer = { viewerId?: string | null; viewerType?: 'member' | 'external' };

export interface DeployRecord {
  id: string;
  workspaceProjectId?: string | null;
  workspaceProjectName?: string | null;
  environmentId?: string | null;
  environmentName?: string | null;
  branch?: string | null;
  commitSha?: string | null;
  outcome: 'running' | 'success' | 'failure' | 'cancelled';
  triggeredByUserId?: string | null;
  triggeredByName?: string | null;
  startedAt?: number | null;
  finishedAt?: number | null;
  tickets?: Array<{ taskId: string; title?: string | null }>;
}

export interface PrAuditRecord {
  workspaceProjectId: string;
  prNumber: number;
  status: 'running' | 'completed' | 'error' | 'fixing';
  verdict: 'pass' | 'fail' | null;
  issueCount: number;
  summary: string | null;
  jobId: string | null;
  headSha: string | null;
  updatedAt: number;
}

/** canonical_task_id → bound workspace job (canonical_task_execution_states.job_id). */
export type TaskJobResolver = (canonicalTaskId: string) => string | null;
export type JobNameResolver = (jobId: string) => string | null;
export type JobOwnerResolver = (jobId: string) => string | null;
export type JobAutoMergingResolver = (jobId: string) => boolean;

/**
 * The ticket store. The cloud implementation is `CanonicalTaskApiClient`
 * (RunHQ's API); Community's is `LocalTaskStore` (SQLite in the server DB).
 *
 * Bodies are the wire shapes the cloud API takes today (`createTask`,
 * `updateTask`, `addComment`, `addActivity`); a local implementation must
 * accept exactly the same fields and answer the same `CanonicalTask` shapes,
 * so every caller and the client are edition-agnostic.
 */
export interface TaskStore {
  createTask(body: Record<string, unknown>): Promise<CanonicalTask>;
  updateTask(
    taskId: string,
    body: Record<string, unknown>,
    opts?: { onPrResult?: (result: PrOpenResult | null) => void },
  ): Promise<CanonicalTask>;
  getTask(taskId: string, options?: TaskViewer): Promise<CanonicalTask | null>;
  listTasks(filters?: {
    visibility?: 'public' | 'private';
    includeDeleted?: boolean;
    workspaceProjectId?: string | null;
    workspaceChannelId?: string | null;
    includeAttachments?: boolean;
  } & TaskViewer): Promise<CanonicalTask[]>;
  getTaskFeeds(taskIds: string[], options?: TaskViewer): Promise<CanonicalTaskFeed[]>;
  searchSimilarTickets(params: { query: string; workspaceProjectId?: string; limit?: number }): Promise<SimilarTicketsSearchResult>;

  addComment(taskId: string, body: Record<string, unknown>): Promise<CanonicalTaskComment>;
  listComments(taskId: string): Promise<CanonicalTaskComment[]>;
  deleteComment(taskId: string, commentId: string): Promise<void>;
  addActivity(taskId: string, body: Record<string, unknown>): Promise<CanonicalTaskActivityEntry>;
  listActivity(taskId: string): Promise<CanonicalTaskActivityEntry[]>;
  addUpvote(taskId: string, body: { voterId: string; voterType?: 'member' | 'external' }): Promise<CanonicalTask>;
  removeUpvote(taskId: string, options: { voterId: string; voterType?: 'member' | 'external' }): Promise<CanonicalTask>;
  demoteAttachment(attachmentId: string, body: { filename: string; mimeType: string; originalName?: string | null }): Promise<CanonicalTaskAttachment>;

  /** Status `ready_for_review` announcement (cloud: held back while auto-merge owns the PR). */
  announceReadyForReview(taskId: string, workspaceProjectName: string | null): Promise<void>;
  /** Open (or link) the task branch's pull request now. Null when the store cannot. */
  requestPullRequest(taskId: string): Promise<PrOpenResult | null>;

  syncDeploy(body: DeployRecord): Promise<void>;
  syncAudit(body: PrAuditRecord): Promise<void>;

  listServerActivity(filters: {
    projectId?: string;
    userId?: string;
    type?: string;
    excludeAgents?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<ActivityFeedListResponse>;
  getServerMemberStats(startMs?: number, endMs?: number, projectId?: string): Promise<MemberStatEntry[]>;
  getServerMemberActivity(
    startMs: number,
    endMs: number,
    granularity: 'day' | 'week' | 'month',
    projectId?: string,
  ): Promise<MemberActivityResponse>;

  setJobResolver(resolver: TaskJobResolver, nameResolver?: JobNameResolver, ownerResolver?: JobOwnerResolver): void;
  setAutoMergingResolver(resolver: JobAutoMergingResolver): void;
}

// ---------------------------------------------------------------------------
// NotificationSink — "needs you" notifications for a person
// ---------------------------------------------------------------------------

export interface NotificationSink {
  emitPreviewNotification(body: {
    userId: string;
    eventType: 'preview_freed' | 'preview_taken' | 'preview_waiting';
    title: string;
    projectId: string;
    projectName: string;
    jobId: string | null;
  }): Promise<void>;
  emitChatMentionNotification(body: { userId: string; title: string; projectId: string; projectName: string; channelId: string }): Promise<void>;
  emitBrowserNeedsYouNotification(body: { userId: string; title: string; projectId: string; projectName: string; jobId: string }): Promise<void>;
  emitJobNeedsYouNotification(body: { userId: string; title: string; projectId: string; projectName: string; jobId: string }): Promise<void>;
  /** Every notification the sink records, for real-time delivery over the server's WS. */
  onNotificationEmitted(handler: (n: NotificationWire) => void): () => void;
}

// ---------------------------------------------------------------------------
// AttachmentStore — ticket attachment bytes
// ---------------------------------------------------------------------------

export interface AttachmentStore {
  /**
   * A file `POST /todos/upload` just wrote under `<dataDir>/todo/uploads/`,
   * as the attachment record a ticket keeps. `publish`: the ticket is public,
   * so an edition with public storage keeps the bytes there (cloud: object
   * storage via RunHQ's API); otherwise, and in Community always, they stay on
   * this server's disk.
   */
  storeUpload(attachment: TodoAttachment, opts: { publish: boolean }): Promise<TodoAttachment>;
  /**
   * A ticket went public: its workspace-local attachment, as the record its
   * public copy keeps (cloud: the bytes uploaded to object storage; Community:
   * verified where they already are on this disk).
   */
  promoteCanonicalAttachment(attachment: CanonicalTaskAttachment): Promise<TodoAttachment>;
  /**
   * A ticket went private: its remotely stored attachment (whose bytes were
   * just materialized to `local`), as a workspace-local record again. Community
   * stores nothing remotely, so it never holds one to demote.
   */
  demoteCanonicalAttachment(
    attachment: CanonicalTaskAttachment,
    local: Pick<TodoAttachment, 'filename' | 'mimeType' | 'originalName'>,
  ): Promise<TodoAttachment>;
}

// ---------------------------------------------------------------------------
// Scheduler — workflow cron triggers
// ---------------------------------------------------------------------------

export interface ScheduleRepeating {
  triggerNodeId: string;
  /** 5-field cron expression. */
  schedule: string;
  /** IANA zone; UTC when absent. */
  timezone?: string;
  startsAt?: string;
  endsAt?: string;
  oneShot?: false;
}

export interface ScheduleOneShot {
  triggerNodeId: string;
  runAt: string;
  oneShot: true;
}

export type WorkflowSchedule = ScheduleRepeating | ScheduleOneShot;

/**
 * Who owns a set of schedules: an agent's workflow, a job's forked workflow,
 * a chat's automations, a project's scheduled deploy. The scheduler stores it
 * and hands it back on every fire; only the fire handler interprets it.
 * The single definition is `workflow/cronOwner.ts` (it is also the cloud wire
 * shape), so a fire from either edition routes identically.
 */
export type ScheduleOwnerRef = CronOwner;

export interface ScheduledFire {
  owner: ScheduleOwnerRef;
  triggerNodeId: string;
  /** The instant this fire was due (ISO-8601). Catch-up fires carry their original due time. */
  scheduledFor: string;
  workflowVersion: number;
}

export interface Scheduler {
  /**
   * Replace every schedule `owner` has (an empty list clears them). Never
   * throws: a payload that cannot be scheduled is reported (logged) and leaves
   * the owner's existing schedules untouched — the same all-or-nothing the
   * cloud's replace has.
   */
  scheduleSync(owner: ScheduleOwnerRef, workflowVersion: number, schedules: WorkflowSchedule[]): void;
  /** Settle pending writes (shutdown, tests). */
  flush(): Promise<void>;
}

// ---------------------------------------------------------------------------
// GitHubCredentials — how the server talks to GitHub for a linked repo
// ---------------------------------------------------------------------------

export interface RepoRef {
  owner: string;
  repo: string;
  /** Cloud only: the RunHQ GitHub App installation the link was made through. */
  installationId?: number | null;
}

export interface RepoAccessToken {
  token: string;
  /** Epoch ms; null for tokens without a known expiry (a PAT). */
  expiresAt: number | null;
}

/** Where the credential comes from, for the UI (protocol: shared with Settings › GitHub). */
export type { GitHubCredentialSource } from '@runhq/server-protocol';

/** A repository as GitHub describes it. */
export interface GitHubRepoInfo {
  name: string;
  full_name: string;
  owner: string;
  clone_url: string;
  default_branch: string;
  private: boolean;
  /** Whether the credential can push (write). Undefined = unknown. */
  canPush?: boolean;
}

/**
 * What every GitHub failure carries, whichever implementation threw it, so
 * consumers branch on one shape:
 *
 *  - `status` — the HTTP status GitHub (or the cloud broker) answered with.
 *    Absent when no answer came at all (network failure, timeout), which
 *    callers must treat as "we don't know what happened".
 *  - `code`   — a stable classification where one exists:
 *      `no_credentials`     nothing to authenticate with (status 401)
 *      `bad_credentials`    the credential was rejected (401)
 *      `rate_limited`       primary or secondary rate limit (403/429)
 *      `forbidden`          authenticated, but not allowed (403)
 *      `not_found`          no such resource, or not visible to the credential (404)
 *      `github_unavailable` GitHub failed (5xx)
 *      `repo_not_authorized` (cloud) no member authorized the repo here (403)
 *  - `message` — a sentence a person can act on. Never contains a token.
 */
export interface GitHubCallError extends Error {
  status?: number;
  code?: string;
}

export type GitHubMergeMethod = 'merge' | 'squash' | 'rebase';

/**
 * The server's GitHub access for linked repositories. The cloud
 * implementation is `CloudGithubClient` (RunHQ's GitHub App via the cloud
 * broker); Community's is `LocalGitHubCredentials` (the owner's personal
 * access token, else the `gh` CLI's login, talking to GitHub's REST API
 * directly). Consumers take this interface — or a `Pick` of it — never a class.
 *
 * Failures reject with a {@link GitHubCallError}.
 */
export interface GitHubCredentials {
  /** Where the credential comes from right now (a saved PAT can appear or go at runtime). */
  currentSource(): Promise<GitHubCredentialSource>;
  /** The host git talks to with these credentials (`github.com`, or a GitHub Enterprise host). */
  readonly gitHost: string;
  /** A credential git can use for `repo` (push/fetch over HTTPS). */
  tokenFor(repo: RepoRef): Promise<RepoAccessToken>;
  /** The repository as GitHub describes it (clone URL, default branch, visibility). */
  getRepo(repo: RepoRef): Promise<GitHubRepoInfo>;
  /** Whether the link can push and open pull requests right now. Transient failures report healthy. */
  getLinkHealth(repo: RepoRef): Promise<GithubLinkHealth>;
  listPullRequests(repo: RepoRef, state?: 'open' | 'closed' | 'all'): Promise<RepoPullRequest[]>;
  /** One pull request, with `headRepo` and `body` (which lists leave out). */
  getPullRequest(repo: RepoRef, prNumber: number): Promise<RepoPullRequest>;
  getPullRequestDiff(repo: RepoRef, prNumber: number): Promise<RepoCommitDiff>;
  mergePullRequest(repo: RepoRef, prNumber: number, method?: GitHubMergeMethod): Promise<{ merged: boolean; message: string }>;
  closePullRequest(repo: RepoRef, prNumber: number): Promise<{ closed: boolean; message: string }>;

  // Cloud only — the cloud's per-project record of links. Absent in Community,
  // where there is no other party to tell.
  /** Remove `projectId`'s grant on `repo` (unlink, failed link). */
  revokeRepoGrant?(projectId: string, repo: RepoRef): Promise<void>;
  /** Mirror a project's link (and its base-branch override) to the cloud. */
  syncProjectRepo?(input: {
    projectId: string; installationId: number; owner: string; repo: string; projectName?: string | null;
    baseBranchOverride?: string | null;
  }): Promise<void>;
  /** Remove a project's mirrored link. */
  removeProjectRepo?(projectId: string): Promise<void>;
}

/**
 * Opening pull requests from the server itself. In the cloud the API opens
 * them (off GitHub's push webhook); Community has no such party, so its
 * `TaskStore` opens them through this.
 */
export interface PullRequestOpener {
  /** Open a pull request from `head` into `base`. Rejects (422) when there is nothing to merge. */
  createPullRequest(repo: RepoRef, args: { title: string; head: string; base: string; body?: string; draft?: boolean }): Promise<{
    number: number; url: string; headRef: string; nodeId: string; isDraft: boolean;
  }>;
  /** The OPEN pull request whose head is branch `head` of `repo` itself (not a fork), or null. */
  findOpenPullRequestByHead(repo: RepoRef, head: string): Promise<{ number: number; url: string; nodeId: string; isDraft: boolean } | null>;
  /** Take a draft pull request out of draft (GitHub only offers this over GraphQL). */
  markPullRequestReady(repo: RepoRef, prNumber: number): Promise<void>;
  /**
   * The commit branch `branch` of `repo` points at on GitHub, or null when GitHub
   * has no such branch — how a push nothing recorded is found (Community has no
   * push webhook). Any other failure rejects.
   */
  getBranchHead(repo: RepoRef, branch: string): Promise<string | null>;
}

// ---------------------------------------------------------------------------
// IdentityProvider — who is making a request
// ---------------------------------------------------------------------------

export interface EditionIdentity {
  userId: string;
  userName: string;
  userEmail?: string;
  isOwner: boolean;
  role: 'owner' | 'admin' | 'member';
}

// ---------------------------------------------------------------------------
// The edition bundle the composition root hands to the shared server
// ---------------------------------------------------------------------------

export interface Edition {
  id: EditionId;
  capabilities: ReadonlySet<EditionCapability>;
}
