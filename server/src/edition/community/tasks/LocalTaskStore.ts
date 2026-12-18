/**
 * LocalTaskStore — RunHQ Community's ticket store: tickets, comments, activity,
 * votes, attachments' records, deploy and PR-audit records, in the workspace
 * server's own SQLite database (tables: migrations.ts).
 *
 * It takes exactly the bodies callers send the cloud today
 * (`CanonicalTaskApiClient` → RunHQ's API `/api/server/workspace-tasks*`) and
 * answers the same `CanonicalTask` / comment / activity / feed shapes, with the
 * cloud's semantics where they matter on one box (its workspace task service
 * and task PATCH route):
 *
 *   - create: private + published + `pending` by default; `origin` bounded to a
 *     tool id; attachments recorded against the task.
 *   - update: only the fields sent change; `updatedAt` always moves; publishing
 *     makes a task public unless the same body says otherwise; `rejected`
 *     stamps/clears the rejection; the ready-for-review mark is stamped by an
 *     explicit `readyForReview` (scoped to its branch; an explicit null branch
 *     marks nothing) and cleared when the task falls back below `done`.
 *   - update side effects: the task notification ("Ready for review" on → done /
 *     reviewed, "Completed" on → merged) to whoever last worked with the task
 *     (else its creator) and its job's owner, never to the person who acted,
 *     held back while auto-merge owns a ready transition and announced once per
 *     round when it hands the work back; then the pull-request action the
 *     update implies (pullRequests.ts).
 *   - The cloud writes NO activity as a side effect of an update: the
 *     workspace records `status_change`, `task_created`, … itself through
 *     `addActivity`, and so must this store not, or every entry would double.
 *   - comments: created-order; delete removes the comment and its attachment
 *     records. Activity: created-order, any type; a branch push is recorded
 *     once per (task, branch).
 *   - votes: one per (voter, kind), recounted on every change; only a member may
 *     vote (Community has no widget visitors); `upvotedByMe` for the viewer.
 *   - feeds: at most 500 ids, tasks absent from the answer when unknown,
 *     deleted comments left out, answered in the order asked.
 *   - similar tickets: lexical, over every open public ticket in scope
 *     (lexicalSearch.ts).
 *   - deploys: idempotent per deploy id, outcome monotonic (a late `running`
 *     never regresses a finished run), ticket set replaced only by terminal
 *     syncs; the transition to success/failure notifies every member once.
 *   - PR audits: one per (project, PR), last *authored* state wins.
 *
 * What does not apply on one box is left out on purpose: the cloud's tenant
 * guards (one server here), widget audiences, community points and their
 * notifications, embeddings, the widget SSE stream, and the redaction of a
 * private browser job's words on their way to the cloud — that rule is about
 * what leaves this machine (services/beOutboundPrivacy.ts), and nothing here
 * does. The one privacy rule that is about who sees what is kept: a private
 * job's name never becomes a notification's subject.
 */
import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type {
  ActivityType,
  CanonicalTask,
  CanonicalTaskActivityEntry,
  CanonicalTaskActorType,
  CanonicalTaskAttachment,
  CanonicalTaskComment,
  CanonicalTaskFeed,
  CanonicalTaskSourceType,
  CanonicalTaskStatus,
  CanonicalTaskType,
  CanonicalTaskVisibility,
} from '@runhq/server-protocol';
import { todoStatusRank } from '@runhq/server-protocol';
import type {
  ActivityFeedListResponse,
  DeployRecord,
  JobAutoMergingResolver,
  JobNameResolver,
  JobOwnerResolver,
  MemberActivityResponse,
  MemberStatEntry,
  PrAuditRecord,
  PrOpenResult,
  SimilarTicketsSearchResult,
  TaskJobResolver,
  TaskStore,
  TaskViewer,
} from '../../contracts.js';
import { privateJobAmong } from '../../../services/beOutboundPrivacy.js';
import { isUploadName } from '../../../services/todoUploadPath.js';
import { ActivityReports } from './activityReports.js';
import type { LocalServerIdentity, MemberDirectory } from './deps.js';
import {
  NotAMemberError,
  TaskStoreConflictError,
  TaskStoreNotFoundError,
  TaskStoreValidationError,
} from './errors.js';
import { anyWordMatch, rankByCoverage, searchTerms, tokenize } from './lexicalSearch.js';
import type { NotificationRecorder } from './LocalNotificationSink.js';
import { migrateLocalTaskStore } from './migrations.js';
import {
  NO_PULL_REQUEST_OPENER_REASON,
  decideReadyPrAction,
  type TaskPullRequests,
  type PullRequestTaskAccess,
} from './pullRequests.js';

// ---------------------------------------------------------------------------
// Limits and shapes
// ---------------------------------------------------------------------------

/** The most tasks one feed read may name (cloud: MAX_TASK_FEED_BATCH). */
export const MAX_TASK_FEED_BATCH = 500;
/** Similar-ticket answers: 10 by default, at most 25 (the cloud route's bounds). */
export const SIMILAR_TICKETS_DEFAULT_LIMIT = 10;
export const SIMILAR_TICKETS_MAX_LIMIT = 25;

/** A task as this store answers it: the cloud's `CanonicalTask` plus the ready-for-review mark it also carries. */
export type LocalCanonicalTask = CanonicalTask & {
  readyForReviewAt: string | null;
  readyForReviewBranch: string | null;
};

/** A deploy as recorded (epoch-ms times). */
export interface LocalDeployRecord extends DeployRecord {
  updatedAt: number;
  tickets: Array<{ taskId: string; title: string | null }>;
}

const ACTOR_TYPES: ReadonlySet<string> = new Set(['member', 'external', 'system', 'agent']);
const TASK_TYPES: ReadonlySet<string> = new Set(['regular', 'delayed', 'scheduled']);
const SOURCE_TYPES: ReadonlySet<string> = new Set(['workspace', 'widget', 'evolve', 'errors']);
const MODERATION: ReadonlySet<string> = new Set(['pending', 'approved', 'rejected']);
const DEPLOY_OUTCOMES: ReadonlySet<string> = new Set(['running', 'success', 'failure', 'cancelled']);
const AUDIT_STATUSES: ReadonlySet<string> = new Set(['running', 'completed', 'error', 'fixing']);

/** Where a workspace-local attachment lives: `todo/uploads/<bare file name>` (services/todoUploadPath.ts). */
const LOCAL_ATTACHMENT_PREFIX = 'todo/uploads/';

interface TaskRow {
  seq: number;
  id: string;
  workspace_project_id: string | null;
  workspace_channel_id: string | null;
  title: string;
  description: string | null;
  status: string;
  visibility: CanonicalTaskVisibility;
  is_published: number;
  source_type: CanonicalTaskSourceType;
  origin: string | null;
  created_by_type: CanonicalTaskActorType;
  created_by_id: string | null;
  created_by_name: string | null;
  comments_disabled: number;
  use_worktree: number;
  task_type: CanonicalTaskType;
  schedule: string | null;
  scheduled_at: number | null;
  timezone: string | null;
  completed_at: number | null;
  archived_at: number | null;
  deleted_at: number | null;
  rejected_at: number | null;
  ready_for_review_at: number | null;
  ready_for_review_branch: string | null;
  upvote_count: number;
  moderation_status: 'pending' | 'approved' | 'rejected';
  last_interactor_user_id: string | null;
  last_interactor_at: number | null;
  created_at: number;
  updated_at: number;
}

interface CommentRow {
  seq: number;
  id: string;
  task_id: string;
  content: string;
  created_by_type: CanonicalTaskActorType;
  created_by_id: string | null;
  created_by_name: string | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

interface ActivityRow {
  seq: number;
  id: string;
  task_id: string;
  type: string;
  content: string | null;
  metadata: string | null;
  created_by_type: CanonicalTaskActorType;
  created_by_id: string | null;
  created_by_name: string | null;
  created_at: number;
}

interface AttachmentRow {
  id: string;
  task_id: string;
  owner_type: 'task' | 'comment' | 'activity';
  owner_id: string;
  storage_provider: 'workspace-local' | 'r2' | 's3';
  storage_key: string;
  mime_type: string;
  original_name: string | null;
  sensitive: number;
  created_at: number;
}

interface AttachmentInput {
  storageProvider: 'workspace-local';
  storageKey: string;
  mimeType: string;
  originalName: string | null;
  sensitive: boolean;
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

// ---------------------------------------------------------------------------
// Body parsing — the wire bodies callers send the cloud
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Optional nullable string field: undefined = not sent. */
function optString(body: Record<string, unknown>, key: string): string | null | undefined {
  const v = body[key];
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== 'string') throw new TaskStoreValidationError(`${key} must be a string`);
  return v;
}

function optBool(body: Record<string, unknown>, key: string): boolean | undefined {
  const v = body[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') throw new TaskStoreValidationError(`${key} must be a boolean`);
  return v;
}

function optEnum<T extends string>(body: Record<string, unknown>, key: string, allowed: ReadonlySet<string>): T | undefined {
  const v = body[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !allowed.has(v)) {
    throw new TaskStoreValidationError(`${key} must be one of ${[...allowed].join(', ')}`);
  }
  return v as T;
}

/** A time sent as an ISO string, a Date, or epoch ms; null clears it. */
function optTime(body: Record<string, unknown>, key: string): number | null | undefined {
  const v = body[key];
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const ms = v instanceof Date ? v.getTime() : typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  if (!Number.isFinite(ms)) throw new TaskStoreValidationError(`${key} is not a valid time`);
  return ms;
}

function optInt(body: Record<string, unknown>, key: string): number | null | undefined {
  const v = body[key];
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== 'number' || !Number.isInteger(v)) throw new TaskStoreValidationError(`${key} must be an integer`);
  return v;
}

function optStatus(body: Record<string, unknown>): string | undefined {
  const v = body.status;
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !v) throw new TaskStoreValidationError('status must be a non-empty string');
  return v;
}

/** The origin a create may store: a short tool id, or nothing (cloud: taskOriginOf). */
function taskOriginOf(value: unknown): string | null {
  return typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value) ? value : null;
}

/**
 * Attachment records a body names. Community keeps every attachment's bytes on
 * this server, so each must be a workspace-local upload named by a bare file
 * name — never a path, never another provider's object.
 */
function parseAttachments(value: unknown): AttachmentInput[] | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!Array.isArray(value)) throw new TaskStoreValidationError('attachments must be a list');
  return value.map((a, i) => {
    if (!isRecord(a)) throw new TaskStoreValidationError(`attachments[${i}] must be an object`);
    if (a.storageProvider !== 'workspace-local') {
      throw new TaskStoreValidationError(`attachments[${i}]: this server stores attachments on its own disk only (storageProvider must be workspace-local)`);
    }
    const key = a.storageKey;
    if (typeof key !== 'string' || !key.startsWith(LOCAL_ATTACHMENT_PREFIX) || !isUploadName(key.slice(LOCAL_ATTACHMENT_PREFIX.length))) {
      throw new TaskStoreValidationError(`attachments[${i}]: storageKey must be ${LOCAL_ATTACHMENT_PREFIX}<file name>`);
    }
    if (typeof a.mimeType !== 'string' || !a.mimeType) throw new TaskStoreValidationError(`attachments[${i}]: mimeType is required`);
    return {
      storageProvider: 'workspace-local',
      storageKey: key,
      mimeType: a.mimeType,
      originalName: typeof a.originalName === 'string' ? a.originalName : null,
      sensitive: a.sensitive === true,
    };
  });
}

/** The cloud's `deriveServerTokenActor`: a body naming its acting user is that user's act, else the agent's. */
type Actor = { type: 'user'; userId: string } | { type: 'agent' };
function actorOf(body: Record<string, unknown>): Actor {
  return typeof body.actingUserId === 'string' && body.actingUserId
    ? { type: 'user', userId: body.actingUserId }
    : { type: 'agent' };
}

/**
 * What an update tells people, if anything (cloud: taskNotificationToEmit).
 * A transition to done / reviewed / merged notifies — unless it is a ready
 * transition auto-merge is about to act on (the merge is the news). Auto-merge
 * handing the work back announces the held-back "Ready for review" while the
 * task is still ready, keyed on the declared round so each round is told once.
 */
export function taskNotificationToEmit(args: {
  willTransition: boolean;
  newStatus: string;
  autoMerging: boolean;
  announceReadyForReview: boolean;
  readyForReviewAt: number | null;
}): { status: 'done' | 'reviewed' | 'merged'; eventKey?: string } | null {
  const ready = args.newStatus === 'done' || args.newStatus === 'reviewed';
  if (args.willTransition) {
    if (ready && args.autoMerging) return null;
    return { status: args.newStatus as 'done' | 'reviewed' | 'merged' };
  }
  if (args.announceReadyForReview && ready) {
    return {
      status: args.newStatus as 'done' | 'reviewed',
      eventKey: args.readyForReviewAt !== null ? `ready:${args.readyForReviewAt}` : undefined,
    };
  }
  return null;
}

/** The deploy notification's subject (cloud: deployNotificationTitle). */
export function deployNotificationTitle(d: {
  outcome: 'success' | 'failure';
  environmentName: string | null;
  branch: string | null;
  triggeredByName: string | null;
  ticketCount: number;
}): string {
  const subject = d.triggeredByName ? `${d.triggeredByName.trim()}'s deploy` : 'Deploy';
  const target = d.environmentName ? ` to ${d.environmentName}` : '';
  const verb = d.outcome === 'success' ? 'succeeded' : 'failed';
  const detail: string[] = [];
  if (d.branch) detail.push(d.branch);
  if (d.outcome === 'success' && d.ticketCount > 0) {
    detail.push(`${d.ticketCount} ticket${d.ticketCount === 1 ? '' : 's'} shipped`);
  }
  return `${subject}${target} ${verb}${detail.length > 0 ? ` — ${detail.join(', ')}` : ''}`;
}

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

export interface LocalTaskStoreOptions {
  /** The workspace server's own database (`db.$client`). */
  sqlite: Database;
  server: LocalServerIdentity;
  members: MemberDirectory;
  /** Where update and deploy notifications go; null records none (tests, CLIs). */
  notifications: NotificationRecorder | null;
  /** Opens tickets' pull requests through this server's GitHub credentials; null = GitHub not connected. Settable later. */
  pullRequests?: TaskPullRequests | null;
  /** Clock (epoch ms), for tests. */
  now?: () => number;
}

export class LocalTaskStore implements TaskStore {
  private readonly sqlite: Database;
  private readonly serverId: string;
  private readonly members: MemberDirectory;
  private readonly notifications: NotificationRecorder | null;
  private pullRequests: TaskPullRequests | null;
  private readonly now: () => number;
  private readonly reports: ActivityReports;

  private resolveJobId: TaskJobResolver = () => null;
  private resolveJobName: JobNameResolver = () => null;
  private resolveJobOwner: JobOwnerResolver = () => null;
  private resolveAutoMerging: JobAutoMergingResolver = () => false;

  constructor(opts: LocalTaskStoreOptions) {
    this.sqlite = opts.sqlite;
    this.serverId = opts.server.serverId;
    this.members = opts.members;
    this.notifications = opts.notifications;
    this.pullRequests = opts.pullRequests ?? null;
    this.now = opts.now ?? Date.now;
    migrateLocalTaskStore(this.sqlite);
    this.reports = new ActivityReports(this.sqlite);
  }

  setJobResolver(resolver: TaskJobResolver, nameResolver?: JobNameResolver, ownerResolver?: JobOwnerResolver): void {
    this.resolveJobId = resolver;
    if (nameResolver) this.resolveJobName = nameResolver;
    if (ownerResolver) this.resolveJobOwner = ownerResolver;
  }

  setAutoMergingResolver(resolver: JobAutoMergingResolver): void {
    this.resolveAutoMerging = resolver;
  }

  /** Connect (or disconnect) this server's GitHub credentials once they exist. */
  setTaskPullRequests(pullRequests: TaskPullRequests | null): void {
    this.pullRequests = pullRequests;
  }

  /** A bound job's name as a notification subject. A private job's name is what it was asked: never used. */
  private jobNameFor(jobId: string | null): string | null {
    if (!jobId || privateJobAmong(jobId)) return null;
    return this.resolveJobName(jobId)?.trim() || null;
  }

  // -------------------------------------------------------------------------
  // Row → wire
  // -------------------------------------------------------------------------

  private taskRow(taskId: string): TaskRow | null {
    return (this.sqlite.prepare('SELECT * FROM local_tasks WHERE id = ?').get(taskId) as TaskRow | undefined) ?? null;
  }

  private requireTask(taskId: string): TaskRow {
    const row = this.taskRow(taskId);
    if (!row) throw new TaskStoreNotFoundError('task', taskId);
    return row;
  }

  private toTask(row: TaskRow, attachments: CanonicalTaskAttachment[] | null, upvotedByMe: boolean): LocalCanonicalTask {
    return {
      id: row.id,
      serverId: this.serverId,
      workspaceProjectId: row.workspace_project_id,
      workspaceChannelId: row.workspace_channel_id,
      title: row.title,
      description: row.description,
      // Community has no privacy scan: nothing is redacted, every ticket is as written.
      publicTitle: null,
      sensitivityStatus: 'clean',
      status: row.status as CanonicalTaskStatus,
      visibility: row.visibility,
      isPublished: row.is_published === 1,
      sourceType: row.source_type,
      createdByType: row.created_by_type,
      createdById: row.created_by_id,
      createdByName: row.created_by_name,
      commentsDisabled: row.comments_disabled === 1,
      useWorktree: row.use_worktree === 1,
      readyForReviewAt: iso(row.ready_for_review_at),
      readyForReviewBranch: row.ready_for_review_branch,
      type: row.task_type,
      schedule: row.schedule,
      scheduledAt: row.scheduled_at,
      timezone: row.timezone,
      completedAt: iso(row.completed_at),
      archivedAt: iso(row.archived_at),
      deletedAt: iso(row.deleted_at),
      upvoteCount: row.upvote_count,
      downvoteCount: 0,
      moderationStatus: row.moderation_status,
      votingEndsAt: null,
      upvotedByMe,
      attachments,
      metadata: null,
      category: null,
      origin: row.origin,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  private toAttachment(row: AttachmentRow): CanonicalTaskAttachment {
    return {
      id: row.id,
      taskId: row.task_id,
      ownerType: row.owner_type,
      ownerId: row.owner_id,
      storageProvider: row.storage_provider,
      storageKey: row.storage_key,
      mimeType: row.mime_type,
      originalName: row.original_name,
      // The bytes are on this server; the workspace serves them itself (no signed object-storage link).
      url: null,
      sensitive: row.sensitive === 1,
      createdAt: new Date(row.created_at).toISOString(),
    };
  }

  private toComment(row: CommentRow, attachments: CanonicalTaskAttachment[] | null): CanonicalTaskComment {
    return {
      id: row.id,
      taskId: row.task_id,
      content: row.content,
      createdByType: row.created_by_type,
      createdById: row.created_by_id,
      createdByName: row.created_by_name,
      attachments,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
      deletedAt: iso(row.deleted_at),
    };
  }

  private toActivity(row: ActivityRow, attachments: CanonicalTaskAttachment[] | null): CanonicalTaskActivityEntry {
    return {
      id: row.id,
      taskId: row.task_id,
      type: row.type as ActivityType,
      content: row.content,
      metadata: row.metadata ? (JSON.parse(row.metadata) as Record<string, unknown>) : null,
      createdByType: row.created_by_type,
      createdById: row.created_by_id,
      createdByName: row.created_by_name,
      attachments,
      createdAt: new Date(row.created_at).toISOString(),
    };
  }

  /** Attachment records of these tasks, grouped: the task's own, and each comment's / activity entry's by owner id. */
  private attachmentGroups(taskIds: string[]): Map<string, { task: CanonicalTaskAttachment[]; byOwner: Map<string, CanonicalTaskAttachment[]> }> {
    const groups = new Map<string, { task: CanonicalTaskAttachment[]; byOwner: Map<string, CanonicalTaskAttachment[]> }>();
    if (taskIds.length === 0) return groups;
    const rows = this.sqlite.prepare(`
      SELECT * FROM local_task_attachments
      WHERE task_id IN (SELECT value FROM json_each(?))
      ORDER BY created_at, seq
    `).all(JSON.stringify(taskIds)) as AttachmentRow[];
    for (const row of rows) {
      let group = groups.get(row.task_id);
      if (!group) groups.set(row.task_id, (group = { task: [], byOwner: new Map() }));
      const attachment = this.toAttachment(row);
      if (row.owner_type === 'task') {
        group.task.push(attachment);
      } else {
        const list = group.byOwner.get(row.owner_id) ?? [];
        list.push(attachment);
        group.byOwner.set(row.owner_id, list);
      }
    }
    return groups;
  }

  /** Which of these tasks the viewer has upvoted. */
  private votedBy(taskIds: string[], viewer: TaskViewer | undefined): Set<string> {
    if (!viewer?.viewerId || taskIds.length === 0) return new Set();
    const rows = this.sqlite.prepare(`
      SELECT task_id FROM local_task_votes
      WHERE voter_id = ? AND voter_type = ? AND value = 1 AND task_id IN (SELECT value FROM json_each(?))
    `).all(viewer.viewerId, viewer.viewerType ?? 'member', JSON.stringify(taskIds)) as Array<{ task_id: string }>;
    return new Set(rows.map((r) => r.task_id));
  }

  private readTask(taskId: string, viewer?: TaskViewer): LocalCanonicalTask | null {
    const row = this.taskRow(taskId);
    if (!row) return null;
    const attachments = this.attachmentGroups([row.id]).get(row.id)?.task ?? [];
    return this.toTask(row, attachments.length ? attachments : null, this.votedBy([row.id], viewer).has(row.id));
  }

  private insertAttachments(taskId: string, ownerType: 'task' | 'comment' | 'activity', ownerId: string, attachments: AttachmentInput[]): void {
    const insert = this.sqlite.prepare(`
      INSERT INTO local_task_attachments
        (id, task_id, owner_type, owner_id, storage_provider, storage_key, mime_type, original_name, sensitive, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const now = this.now();
    for (const a of attachments) {
      insert.run(randomUUID(), taskId, ownerType, ownerId, a.storageProvider, a.storageKey, a.mimeType, a.originalName, a.sensitive ? 1 : 0, now);
    }
  }

  /** Keep the similar-ticket index in step with a task's title and description. */
  private indexForSearch(seq: number, title: string, description: string | null): void {
    this.sqlite.prepare('DELETE FROM local_task_search WHERE rowid = ?').run(seq);
    this.sqlite.prepare('INSERT INTO local_task_search (rowid, terms) VALUES (?, ?)').run(seq, searchTerms(title, description));
  }

  // -------------------------------------------------------------------------
  // Tasks
  // -------------------------------------------------------------------------

  async createTask(body: Record<string, unknown>): Promise<LocalCanonicalTask> {
    if (!isRecord(body)) throw new TaskStoreValidationError('body must be an object');
    if (typeof body.title !== 'string') throw new TaskStoreValidationError('title is required');
    const attachments = parseAttachments(body.attachments) ?? [];
    const now = this.now();
    const visibility = optEnum<CanonicalTaskVisibility>(body, 'visibility', new Set(['public', 'private'])) ?? 'private';
    const row = {
      id: randomUUID(),
      workspace_project_id: optString(body, 'workspaceProjectId') ?? null,
      workspace_channel_id: optString(body, 'workspaceChannelId') ?? null,
      title: body.title,
      description: optString(body, 'description') ?? null,
      status: optStatus(body) ?? 'pending',
      visibility,
      // Every task is published by default; visibility is what gates who sees it.
      is_published: (optBool(body, 'isPublished') ?? true) ? 1 : 0,
      source_type: optEnum<CanonicalTaskSourceType>(body, 'sourceType', SOURCE_TYPES) ?? 'workspace',
      origin: taskOriginOf(body.origin),
      created_by_type: optEnum<CanonicalTaskActorType>(body, 'createdByType', ACTOR_TYPES) ?? 'member',
      created_by_id: optString(body, 'createdById') ?? null,
      created_by_name: optString(body, 'createdByName') ?? null,
      comments_disabled: optBool(body, 'commentsDisabled') ? 1 : 0,
      use_worktree: optBool(body, 'useWorktree') ? 1 : 0,
      task_type: optEnum<CanonicalTaskType>(body, 'type', TASK_TYPES) ?? 'regular',
      schedule: optString(body, 'schedule') ?? null,
      scheduled_at: optInt(body, 'scheduledAt') ?? null,
      timezone: optString(body, 'timezone') ?? null,
      completed_at: optTime(body, 'completedAt') ?? null,
      archived_at: optTime(body, 'archivedAt') ?? null,
      deleted_at: optTime(body, 'deletedAt') ?? null,
      upvote_count: optInt(body, 'upvoteCount') ?? 0,
      moderation_status: optEnum<string>(body, 'moderationStatus', MODERATION) ?? 'approved',
      created_at: now,
      updated_at: now,
    };
    this.sqlite.transaction(() => {
      const { lastInsertRowid } = this.sqlite.prepare(`
        INSERT INTO local_tasks
          (id, workspace_project_id, workspace_channel_id, title, description, status, visibility, is_published,
           source_type, origin, created_by_type, created_by_id, created_by_name, comments_disabled, use_worktree,
           task_type, schedule, scheduled_at, timezone, completed_at, archived_at, deleted_at, upvote_count,
           moderation_status, created_at, updated_at)
        VALUES
          (@id, @workspace_project_id, @workspace_channel_id, @title, @description, @status, @visibility, @is_published,
           @source_type, @origin, @created_by_type, @created_by_id, @created_by_name, @comments_disabled, @use_worktree,
           @task_type, @schedule, @scheduled_at, @timezone, @completed_at, @archived_at, @deleted_at, @upvote_count,
           @moderation_status, @created_at, @updated_at)
      `).run(row);
      this.indexForSearch(Number(lastInsertRowid), row.title, row.description);
      if (attachments.length) this.insertAttachments(row.id, 'task', row.id, attachments);
    })();
    return this.readTask(row.id)!;
  }

  async getTask(taskId: string, options?: TaskViewer): Promise<LocalCanonicalTask | null> {
    return this.readTask(taskId, options);
  }

  async listTasks(filters?: {
    visibility?: 'public' | 'private';
    includeDeleted?: boolean;
    workspaceProjectId?: string | null;
    workspaceChannelId?: string | null;
    includeAttachments?: boolean;
  } & TaskViewer): Promise<LocalCanonicalTask[]> {
    const where: string[] = [];
    const params: Record<string, unknown> = {};
    if (filters?.visibility) {
      where.push('visibility = @visibility');
      params.visibility = filters.visibility;
    }
    if (filters?.workspaceProjectId) {
      where.push('workspace_project_id = @projectId');
      params.projectId = filters.workspaceProjectId;
    }
    if (filters?.workspaceChannelId) {
      where.push('workspace_channel_id = @channelId');
      params.channelId = filters.workspaceChannelId;
    }
    if (!filters?.includeDeleted) where.push('deleted_at IS NULL');
    const rows = this.sqlite.prepare(`
      SELECT * FROM local_tasks ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY updated_at DESC, seq DESC
    `).all(params) as TaskRow[];
    const ids = rows.map((r) => r.id);
    const groups = filters?.includeAttachments ? this.attachmentGroups(ids) : null;
    const voted = this.votedBy(ids, filters);
    return rows.map((row) => {
      const attachments = groups?.get(row.id)?.task ?? [];
      return this.toTask(row, attachments.length ? attachments : null, voted.has(row.id));
    });
  }

  async getTaskFeeds(taskIds: string[], options?: TaskViewer): Promise<CanonicalTaskFeed[]> {
    if (!Array.isArray(taskIds) || !taskIds.every((id) => typeof id === 'string')) {
      throw new TaskStoreValidationError('taskIds (string[]) required');
    }
    if (taskIds.length > MAX_TASK_FEED_BATCH) {
      throw new TaskStoreValidationError(`At most ${MAX_TASK_FEED_BATCH} tasks per request`);
    }
    const asked = [...new Set(taskIds)];
    if (asked.length === 0) return [];
    const idsJson = JSON.stringify(asked);
    const rows = this.sqlite
      .prepare('SELECT * FROM local_tasks WHERE id IN (SELECT value FROM json_each(?))')
      .all(idsJson) as TaskRow[];
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const foundJson = JSON.stringify(ids);
    const groups = this.attachmentGroups(ids);
    const voted = this.votedBy(ids, options);
    const comments = this.sqlite.prepare(`
      SELECT * FROM local_task_comments
      WHERE task_id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL
      ORDER BY created_at, seq
    `).all(foundJson) as CommentRow[];
    const activity = this.sqlite.prepare(`
      SELECT * FROM local_task_activity WHERE task_id IN (SELECT value FROM json_each(?))
      ORDER BY created_at, seq
    `).all(foundJson) as ActivityRow[];

    const feeds = new Map<string, CanonicalTaskFeed>();
    for (const row of rows) {
      const attachments = groups.get(row.id)?.task ?? [];
      feeds.set(row.id, { task: this.toTask(row, attachments.length ? attachments : null, voted.has(row.id)), comments: [], activity: [] });
    }
    for (const c of comments) {
      feeds.get(c.task_id)?.comments.push(this.toComment(c, groups.get(c.task_id)?.byOwner.get(c.id) ?? null));
    }
    for (const a of activity) {
      feeds.get(a.task_id)?.activity.push(this.toActivity(a, groups.get(a.task_id)?.byOwner.get(a.id) ?? null));
    }
    return asked.flatMap((id) => {
      const feed = feeds.get(id);
      return feed ? [feed] : [];
    });
  }

  /**
   * Apply an update body to a task, in one transaction, and say what it implies:
   * the notifications to record and the pull-request signals it carried. Acting
   * on them is the caller's ({@link updateTask}); the pull-request opener's own
   * status write records the notifications and asks for no PR action.
   */
  private applyUpdate(taskId: string, rawBody: Record<string, unknown>): {
    task: LocalCanonicalTask;
    notify: Array<Parameters<NotificationRecorder['record']>[0]>;
    readyForReview: boolean;
    readyForReviewBranch: string | null | undefined;
    openPullRequest: boolean;
    workspaceJobId: string | null;
  } {
    if (!isRecord(rawBody)) throw new TaskStoreValidationError('body must be an object');
    const body = rawBody;
    const actor = actorOf(body);
    // Commands, not fields (cloud: prepareServerWorkspaceTaskPatchBody).
    const readyForReview = body.readyForReview === true;
    // Tri-state: a branch name; null = this job has no branch (marks nothing); undefined = a caller older than the field.
    const readyForReviewBranch = !('readyForReviewBranch' in body)
      ? undefined
      : typeof body.readyForReviewBranch === 'string' && body.readyForReviewBranch.trim()
        ? body.readyForReviewBranch.trim()
        : null;
    const openPullRequest = body.openPullRequest === true;
    const announceReadyForReview = body.announceReadyForReview === true;

    // The job bound to the task right now, as the cloud client attaches it to every update.
    const jobIdRaw = body.workspaceJobId !== undefined ? body.workspaceJobId : this.resolveJobId(taskId);
    const workspaceJobId = typeof jobIdRaw === 'string' && jobIdRaw ? jobIdRaw : null;
    const workspaceJobName = this.jobNameFor(workspaceJobId);
    const workspaceJobOwnerUserId = workspaceJobId ? this.resolveJobOwner(workspaceJobId) : null;
    const status = optStatus(body);
    const readyStatus = status === 'done' || status === 'reviewed';
    const autoMerging = body.workspaceAutoMerging === true
      || (readyStatus && workspaceJobId !== null && this.resolveAutoMerging(workspaceJobId));
    const workspaceProjectName = typeof body.workspaceProjectName === 'string' ? body.workspaceProjectName : null;

    // The person who last worked with the task, as the workspace sends it. The cloud's field is
    // `lastInteractorUserId`; the workspace's PATCH sends `last_interactor_user_id`, which the
    // cloud's server-token route never reads, so there the task's creator is always notified.
    // Both spellings are the same field here.
    const interactorKey = 'lastInteractorUserId' in body ? 'lastInteractorUserId'
      : 'last_interactor_user_id' in body ? 'last_interactor_user_id' : null;
    const lastInteractor = interactorKey ? optString(body, interactorKey) : undefined;

    const attachments = parseAttachments(body.attachments);
    const sets: string[] = [];
    const params: Record<string, unknown> = { id: taskId, now: this.now() };
    const set = (column: string, value: unknown) => {
      sets.push(`${column} = @${column}`);
      params[column] = value;
    };

    let result!: ReturnType<LocalTaskStore['applyUpdate']>;
    this.sqlite.transaction(() => {
      const existing = this.requireTask(taskId);
      const willTransition = (status === 'done' || status === 'reviewed' || status === 'merged') && status !== existing.status;

      const projectId = optString(body, 'workspaceProjectId');
      if (projectId !== undefined) set('workspace_project_id', projectId);
      const channelId = optString(body, 'workspaceChannelId');
      if (channelId !== undefined) set('workspace_channel_id', channelId);
      if (body.title !== undefined) {
        if (typeof body.title !== 'string') throw new TaskStoreValidationError('title must be a string');
        set('title', body.title);
      }
      const description = optString(body, 'description');
      if (description !== undefined) set('description', description);
      if (status !== undefined) set('status', status);
      // The rejection stamp follows a real transition only: a no-op re-write keeps its clock.
      if (status !== undefined && status !== existing.status) {
        if (status === 'cancelled' && body.rejected === true) set('rejected_at', params.now);
        else if (existing.status === 'cancelled') set('rejected_at', null);
      }
      // The ready-for-review mark: stamped by an explicit signal (scoped to its branch; a signal
      // naming no branch marks nothing), retracted the moment the task falls back below `done`.
      if (readyForReview && readyForReviewBranch !== null) {
        set('ready_for_review_at', params.now);
        set('ready_for_review_branch', readyForReviewBranch ?? null);
      } else if (status !== undefined && todoStatusRank(status) < todoStatusRank('done')) {
        set('ready_for_review_at', null);
        set('ready_for_review_branch', null);
      }
      const visibility = optEnum<CanonicalTaskVisibility>(body, 'visibility', new Set(['public', 'private']));
      const isPublished = optBool(body, 'isPublished');
      if (isPublished !== undefined) set('is_published', isPublished ? 1 : 0);
      // Publishing makes a task public, unless the same body says which visibility it wants.
      if (visibility !== undefined) set('visibility', visibility);
      else if (isPublished === true && existing.visibility !== 'public') set('visibility', 'public');
      const sourceType = optEnum<CanonicalTaskSourceType>(body, 'sourceType', SOURCE_TYPES);
      if (sourceType !== undefined) set('source_type', sourceType);
      const createdByType = optEnum<CanonicalTaskActorType>(body, 'createdByType', ACTOR_TYPES);
      if (createdByType !== undefined) set('created_by_type', createdByType);
      const createdById = optString(body, 'createdById');
      if (createdById !== undefined) set('created_by_id', createdById);
      const createdByName = optString(body, 'createdByName');
      if (createdByName !== undefined) set('created_by_name', createdByName);
      const commentsDisabled = optBool(body, 'commentsDisabled');
      if (commentsDisabled !== undefined) set('comments_disabled', commentsDisabled ? 1 : 0);
      const type = optEnum<CanonicalTaskType>(body, 'type', TASK_TYPES);
      if (type !== undefined) set('task_type', type);
      const schedule = optString(body, 'schedule');
      if (schedule !== undefined) set('schedule', schedule);
      const scheduledAt = optInt(body, 'scheduledAt');
      if (scheduledAt !== undefined) set('scheduled_at', scheduledAt);
      const timezone = optString(body, 'timezone');
      if (timezone !== undefined) set('timezone', timezone);
      for (const [key, column] of [['completedAt', 'completed_at'], ['archivedAt', 'archived_at'], ['deletedAt', 'deleted_at']] as const) {
        const value = optTime(body, key);
        if (value !== undefined) set(column, value);
      }
      const upvoteCount = optInt(body, 'upvoteCount');
      if (upvoteCount !== undefined && upvoteCount !== null) set('upvote_count', upvoteCount);
      const moderation = optEnum<string>(body, 'moderationStatus', MODERATION);
      if (moderation !== undefined) set('moderation_status', moderation);
      if (lastInteractor !== undefined) {
        set('last_interactor_user_id', lastInteractor);
        set('last_interactor_at', lastInteractor !== null ? params.now : null);
      }
      sets.push('updated_at = @now');
      this.sqlite.prepare(`UPDATE local_tasks SET ${sets.join(', ')} WHERE id = @id`).run(params);

      const row = this.requireTask(taskId);
      if (row.title !== existing.title || row.description !== existing.description) {
        this.indexForSearch(row.seq, row.title, row.description);
      }
      if (attachments !== undefined) {
        this.sqlite.prepare("DELETE FROM local_task_attachments WHERE task_id = ? AND owner_type = 'task'").run(taskId);
        if (attachments?.length) this.insertAttachments(taskId, 'task', taskId, attachments);
      }

      // Who hears about it: whoever last worked with the task (else its creator) and its job's owner, never the
      // person who acted — and, as the cloud requires, only the server's own people.
      const notify: Array<Parameters<NotificationRecorder['record']>[0]> = [];
      const announce = taskNotificationToEmit({
        willTransition,
        newStatus: row.status,
        autoMerging,
        announceReadyForReview,
        readyForReviewAt: row.ready_for_review_at,
      });
      if (announce) {
        const recipients = [...new Set([row.last_interactor_user_id ?? row.created_by_id, workspaceJobOwnerUserId])]
          .filter((id): id is string => !!id && !(actor.type === 'user' && actor.userId === id))
          .filter((id) => this.members.isMember(id));
        for (const recipient of recipients) {
          notify.push({
            userId: recipient,
            eventType: announce.status === 'merged' ? 'completed' : 'need_help',
            projectId: row.workspace_project_id || '',
            projectName: workspaceProjectName ?? '',
            taskId: row.id,
            taskTitle: workspaceJobName || row.title,
            channelId: row.workspace_channel_id,
            jobId: workspaceJobId,
            ...(announce.eventKey ? { eventId: `task:${row.id}:${announce.eventKey}:${recipient}` } : {}),
          });
        }
      }

      const attachmentsOut = this.attachmentGroups([row.id]).get(row.id)?.task ?? [];
      result = {
        task: this.toTask(row, attachmentsOut.length ? attachmentsOut : null, false),
        notify,
        readyForReview,
        readyForReviewBranch,
        openPullRequest,
        workspaceJobId,
      };
    })();
    return result;
  }

  async updateTask(
    taskId: string,
    body: Record<string, unknown>,
    opts?: { onPrResult?: (result: PrOpenResult | null) => void },
  ): Promise<LocalCanonicalTask> {
    const applied = this.applyUpdate(taskId, body);
    // After the update committed: a notification can never undo a status change.
    for (const content of applied.notify) {
      try {
        this.notifications?.record(content);
      } catch (err) {
        console.error('[LocalTaskStore] task notification failed (task update kept)', err);
      }
    }
    const prResult = await this.runPullRequestAction(applied, body.status);
    opts?.onPrResult?.(prResult);
    return applied.task;
  }

  /**
   * Open / promote the pull request an update implies (cloud: the PATCH route's
   * `decideReadyPrAction` branch). Null when the update implies none, or when
   * this server has no GitHub connection — what the cloud answers when its
   * GitHub App is not configured.
   */
  private async runPullRequestAction(
    applied: ReturnType<LocalTaskStore['applyUpdate']>,
    status: unknown,
  ): Promise<PrOpenResult | null> {
    const opener = this.pullRequests;
    if (!opener) return null;
    const action = decideReadyPrAction({
      openPullRequest: applied.openPullRequest,
      readyForReview: applied.readyForReview,
      status,
    });
    if (action.kind === 'none') return null;
    const row = this.requireTask(applied.task.id);
    try {
      return await opener.open({
        task: applied.task,
        mode: action.kind === 'open-draft' ? 'draft' : 'ready',
        createIfMissing: action.kind !== 'promote-existing',
        recoverBranch: action.kind === 'ready' ? (applied.readyForReviewBranch ?? null) : null,
        readyForReviewAt: row.ready_for_review_at,
        readyForReviewBranch: row.ready_for_review_branch,
        workspaceJobId: applied.workspaceJobId,
        tasks: this.pullRequestTaskAccess,
      });
    } catch (err) {
      const message = (err as Error)?.message || 'Failed to open pull request';
      console.warn('[LocalTaskStore] pull request action failed', { taskId: applied.task.id, action: action.kind, message });
      return { status: 'error', message };
    }
  }

  /** The ticket record as the pull-request opener reads and writes it; its writes ask for no PR action. */
  private readonly pullRequestTaskAccess: PullRequestTaskAccess = {
    getTask: async (taskId) => {
      const task = this.readTask(taskId);
      if (!task) throw new TaskStoreNotFoundError('task', taskId);
      return task;
    },
    listActivity: (taskId) => this.listActivity(taskId),
    addActivity: (taskId, body) => this.addActivity(taskId, body),
    recordBranchPushed: (taskId, input) => this.recordBranchPushed(taskId, input),
    setStatus: async (taskId, status) => {
      const applied = this.applyUpdate(taskId, { status });
      for (const content of applied.notify) {
        try {
          this.notifications?.record(content);
        } catch (err) {
          console.error('[LocalTaskStore] task notification failed (task update kept)', err);
        }
      }
      return applied.task;
    },
  };

  async announceReadyForReview(taskId: string, workspaceProjectName: string | null): Promise<void> {
    await this.updateTask(taskId, { announceReadyForReview: true, workspaceProjectName });
  }

  async requestPullRequest(taskId: string): Promise<PrOpenResult | null> {
    if (!this.pullRequests) {
      this.requireTask(taskId);
      return { status: 'skipped', reason: NO_PULL_REQUEST_OPENER_REASON };
    }
    let result: PrOpenResult | null = null;
    await this.updateTask(taskId, { openPullRequest: true, workspaceJobId: this.resolveJobId(taskId) }, {
      onPrResult: (r) => { result = r; },
    });
    return result;
  }

  // -------------------------------------------------------------------------
  // Similar tickets
  // -------------------------------------------------------------------------

  async searchSimilarTickets(params: { query: string; workspaceProjectId?: string; limit?: number }): Promise<SimilarTicketsSearchResult> {
    const query = typeof params.query === 'string' ? params.query.trim() : '';
    if (!query) throw new TaskStoreValidationError('query is required');
    const limit = Number.isInteger(params.limit) && (params.limit as number) > 0
      ? Math.min(params.limit as number, SIMILAR_TICKETS_MAX_LIMIT)
      : SIMILAR_TICKETS_DEFAULT_LIMIT;
    const words = [...new Set(tokenize(query))];
    if (words.length === 0) return { mode: 'lexical', lexicalTruncated: false, tickets: [] };

    // Scope (cloud TicketRetrievalService): not deleted, open (not cancelled / deployed), public — results reach
    // people who did not file the ticket, so a private ticket never enters a ranking.
    const scope = [
      't.deleted_at IS NULL',
      "t.status <> 'cancelled'",
      "t.status <> 'deployed'",
      "t.status NOT LIKE 'deployed:%'",
      "t.visibility = 'public'",
    ];
    const scopeParams: Record<string, unknown> = {};
    if (params.workspaceProjectId !== undefined) {
      scope.push('t.workspace_project_id = @projectId');
      scopeParams.projectId = params.workspaceProjectId;
    }
    const n = (this.sqlite.prepare(`SELECT count(*) AS n FROM local_tasks t WHERE ${scope.join(' AND ')}`).get(scopeParams) as { n: number }).n;
    if (n === 0) return { mode: 'lexical', lexicalTruncated: false, tickets: [] };
    const candidates = this.sqlite.prepare(`
      SELECT t.id, t.title, t.status, t.upvote_count, t.created_at, s.terms
      FROM local_task_search s JOIN local_tasks t ON t.seq = s.rowid
      WHERE local_task_search MATCH @match AND ${scope.join(' AND ')}
    `).all({ ...scopeParams, match: anyWordMatch(words) }) as Array<{
      id: string; title: string; status: string; upvote_count: number; created_at: number; terms: string;
    }>;
    const byId = new Map(candidates.map((c) => [c.id, c]));
    const ranked = rankByCoverage(candidates, words, n)
      .sort((a, b) => (b.score - a.score)
        || (byId.get(b.id)!.upvote_count - byId.get(a.id)!.upvote_count)
        || (byId.get(b.id)!.created_at - byId.get(a.id)!.created_at));
    return {
      mode: 'lexical',
      // The whole scope was ranked (see lexicalSearch.ts): never a capped window.
      lexicalTruncated: false,
      tickets: ranked.slice(0, limit).map((r) => {
        const c = byId.get(r.id)!;
        return { id: c.id, title: c.title, status: c.status, upvoteCount: c.upvote_count };
      }),
    };
  }

  // -------------------------------------------------------------------------
  // Comments, activity, votes, attachments
  // -------------------------------------------------------------------------

  async addComment(taskId: string, body: Record<string, unknown>): Promise<CanonicalTaskComment> {
    this.requireTask(taskId);
    if (!isRecord(body) || typeof body.content !== 'string') throw new TaskStoreValidationError('content is required');
    const attachments = parseAttachments(body.attachments) ?? [];
    const now = this.now();
    const id = randomUUID();
    this.sqlite.transaction(() => {
      this.sqlite.prepare(`
        INSERT INTO local_task_comments (id, task_id, content, created_by_type, created_by_id, created_by_name, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, taskId, body.content,
        optEnum<string>(body, 'createdByType', ACTOR_TYPES) ?? 'member',
        optString(body, 'createdById') ?? null,
        optString(body, 'createdByName') ?? null,
        now, now,
      );
      if (attachments.length) this.insertAttachments(taskId, 'comment', id, attachments);
    })();
    const row = this.sqlite.prepare('SELECT * FROM local_task_comments WHERE id = ?').get(id) as CommentRow;
    return this.toComment(row, this.attachmentGroups([taskId]).get(taskId)?.byOwner.get(id) ?? null);
  }

  async listComments(taskId: string): Promise<CanonicalTaskComment[]> {
    this.requireTask(taskId);
    const rows = this.sqlite.prepare(
      'SELECT * FROM local_task_comments WHERE task_id = ? AND deleted_at IS NULL ORDER BY created_at, seq',
    ).all(taskId) as CommentRow[];
    const group = this.attachmentGroups([taskId]).get(taskId);
    return rows.map((row) => this.toComment(row, group?.byOwner.get(row.id) ?? null));
  }

  /**
   * Delete a comment and its attachment records. The workspace has already
   * decided the caller may (the cloud's server-token path deletes with
   * `override`). The upload files stay: content-addressed bytes may back other
   * records.
   */
  async deleteComment(taskId: string, commentId: string): Promise<void> {
    this.requireTask(taskId);
    const deleted = this.sqlite.transaction(() => {
      const { changes } = this.sqlite
        .prepare('DELETE FROM local_task_comments WHERE id = ? AND task_id = ? AND deleted_at IS NULL')
        .run(commentId, taskId);
      if (changes === 0) return false;
      this.sqlite
        .prepare("DELETE FROM local_task_attachments WHERE task_id = ? AND owner_type = 'comment' AND owner_id = ?")
        .run(taskId, commentId);
      return true;
    })();
    if (!deleted) throw new TaskStoreNotFoundError('comment', commentId);
  }

  private insertActivity(taskId: string, input: {
    type: string;
    content: string | null;
    metadata: Record<string, unknown> | null;
    createdByType: string;
    createdById: string | null;
    createdByName: string | null;
  }, attachments: AttachmentInput[], onConflict: 'throw' | 'ignore'): string | null {
    const id = randomUUID();
    return this.sqlite.transaction(() => {
      const { changes } = this.sqlite.prepare(`
        INSERT INTO local_task_activity (id, task_id, type, content, metadata, created_by_type, created_by_id, created_by_name, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ${onConflict === 'ignore' ? 'ON CONFLICT DO NOTHING' : ''}
      `).run(
        id, taskId, input.type, input.content,
        input.metadata === null ? null : JSON.stringify(input.metadata),
        input.createdByType, input.createdById, input.createdByName, this.now(),
      );
      if (changes === 0) return null;
      if (attachments.length) this.insertAttachments(taskId, 'activity', id, attachments);
      return id;
    })();
  }

  private readActivity(taskId: string, id: string): CanonicalTaskActivityEntry {
    const row = this.sqlite.prepare('SELECT * FROM local_task_activity WHERE id = ?').get(id) as ActivityRow;
    return this.toActivity(row, this.attachmentGroups([taskId]).get(taskId)?.byOwner.get(id) ?? null);
  }

  async addActivity(taskId: string, body: Record<string, unknown>): Promise<CanonicalTaskActivityEntry> {
    this.requireTask(taskId);
    if (!isRecord(body) || typeof body.type !== 'string' || !body.type) throw new TaskStoreValidationError('type is required');
    if (body.metadata !== undefined && body.metadata !== null && !isRecord(body.metadata)) {
      throw new TaskStoreValidationError('metadata must be an object');
    }
    const attachments = parseAttachments(body.attachments) ?? [];
    let id: string | null;
    try {
      id = this.insertActivity(taskId, {
        type: body.type,
        content: typeof body.content === 'string' ? body.content : null,
        metadata: (body.metadata as Record<string, unknown> | null | undefined) ?? null,
        createdByType: optEnum<string>(body, 'createdByType', ACTOR_TYPES) ?? 'member',
        createdById: optString(body, 'createdById') ?? null,
        createdByName: optString(body, 'createdByName') ?? null,
      }, attachments, 'throw');
    } catch (err) {
      if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
        throw new TaskStoreConflictError('This branch push is already recorded for the task');
      }
      throw err;
    }
    return this.readActivity(taskId, id!);
  }

  /**
   * Record that a ticket branch reached GitHub, once per (task, branch), whoever
   * learns of it first (cloud: WorkspaceTaskService.recordBranchPushed). True
   * when THIS call recorded it.
   */
  async recordBranchPushed(taskId: string, input: { content: string; metadata: Record<string, unknown> & { branch: string } }): Promise<boolean> {
    this.requireTask(taskId);
    if (typeof input.metadata?.branch !== 'string' || !input.metadata.branch) {
      throw new TaskStoreValidationError('metadata.branch is required');
    }
    const id = this.insertActivity(taskId, {
      type: 'branch_pushed',
      content: input.content,
      metadata: input.metadata,
      createdByType: 'system',
      createdById: null,
      createdByName: null,
    }, [], 'ignore');
    return id !== null;
  }

  async listActivity(taskId: string): Promise<CanonicalTaskActivityEntry[]> {
    this.requireTask(taskId);
    const rows = this.sqlite.prepare(
      'SELECT * FROM local_task_activity WHERE task_id = ? ORDER BY created_at, seq',
    ).all(taskId) as ActivityRow[];
    const group = this.attachmentGroups([taskId]).get(taskId);
    return rows.map((row) => this.toActivity(row, group?.byOwner.get(row.id) ?? null));
  }

  private setVote(taskId: string, voterId: string, voterType: 'member' | 'external', value: boolean): LocalCanonicalTask {
    if (typeof voterId !== 'string' || !voterId) throw new TaskStoreValidationError('voterId is required');
    this.requireTask(taskId);
    // Only this server's people vote. Community has no widget visitors, so an `external` voter belongs to nobody here.
    if (voterType !== 'member' || !this.members.isMember(voterId)) throw new NotAMemberError(voterId, 'voter');
    this.sqlite.transaction(() => {
      if (value) {
        this.sqlite.prepare(`
          INSERT INTO local_task_votes (task_id, voter_id, voter_type, value, created_at) VALUES (?, ?, ?, 1, ?)
          ON CONFLICT (task_id, voter_id, voter_type) DO UPDATE SET value = 1
        `).run(taskId, voterId, voterType, this.now());
      } else {
        this.sqlite.prepare('DELETE FROM local_task_votes WHERE task_id = ? AND voter_id = ? AND voter_type = ?')
          .run(taskId, voterId, voterType);
      }
      // Recounted from the votes, never incremented: the count cannot drift from them.
      this.sqlite.prepare(`
        UPDATE local_tasks SET
          upvote_count = (SELECT count(*) FROM local_task_votes WHERE task_id = @id AND value = 1),
          updated_at = @now
        WHERE id = @id
      `).run({ id: taskId, now: this.now() });
    })();
    return this.readTask(taskId, { viewerId: voterId, viewerType: voterType })!;
  }

  async addUpvote(taskId: string, body: { voterId: string; voterType?: 'member' | 'external' }): Promise<LocalCanonicalTask> {
    return this.setVote(taskId, body?.voterId, body?.voterType === 'external' ? 'external' : 'member', true);
  }

  async removeUpvote(taskId: string, options: { voterId: string; voterType?: 'member' | 'external' }): Promise<LocalCanonicalTask> {
    return this.setVote(taskId, options?.voterId, options?.voterType === 'external' ? 'external' : 'member', false);
  }

  /**
   * Point an attachment record at a workspace-local upload (cloud: demote an
   * object-storage copy back to the workspace). In Community every attachment
   * is already local, so this only re-points the record.
   */
  async demoteAttachment(attachmentId: string, body: { filename: string; mimeType: string; originalName?: string | null }): Promise<CanonicalTaskAttachment> {
    if (!isRecord(body) || !isUploadName(body.filename)) throw new TaskStoreValidationError('filename must be a bare file name');
    const { changes } = this.sqlite.prepare(`
      UPDATE local_task_attachments
      SET storage_provider = 'workspace-local', storage_key = ?, mime_type = ?, original_name = ?
      WHERE id = ?
    `).run(
      `${LOCAL_ATTACHMENT_PREFIX}${body.filename}`,
      typeof body.mimeType === 'string' && body.mimeType ? body.mimeType : 'application/octet-stream',
      typeof body.originalName === 'string' ? body.originalName : null,
      attachmentId,
    );
    if (changes === 0) throw new TaskStoreNotFoundError('attachment', attachmentId);
    return this.toAttachment(this.sqlite.prepare('SELECT * FROM local_task_attachments WHERE id = ?').get(attachmentId) as AttachmentRow);
  }

  // -------------------------------------------------------------------------
  // Deploy and PR-audit records
  // -------------------------------------------------------------------------

  async syncDeploy(body: DeployRecord): Promise<void> {
    if (!isRecord(body) || typeof body.id !== 'string' || !body.id) throw new TaskStoreValidationError('Malformed deploy body: id is required');
    if (typeof body.outcome !== 'string' || !DEPLOY_OUTCOMES.has(body.outcome)) throw new TaskStoreValidationError('Malformed deploy body: outcome');
    const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
    const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    // One entry per ticket (a malformed list must not break the key).
    const tickets = new Map<string, string | null>();
    for (const t of Array.isArray(body.tickets) ? body.tickets : []) {
      if (isRecord(t) && typeof t.taskId === 'string' && !tickets.has(t.taskId)) tickets.set(t.taskId, str(t.title));
    }
    const row = {
      id: body.id,
      workspace_project_id: str(body.workspaceProjectId),
      environment_id: str(body.environmentId),
      environment_name: str(body.environmentName),
      branch: str(body.branch),
      commit_sha: str(body.commitSha),
      outcome: body.outcome,
      triggered_by_user_id: str(body.triggeredByUserId),
      triggered_by_name: str(body.triggeredByName),
      started_at: num(body.startedAt),
      finished_at: num(body.finishedAt),
      updated_at: this.now(),
    };

    const becameTerminal = this.sqlite.transaction(() => {
      const prior = this.sqlite.prepare('SELECT outcome FROM local_deploys WHERE id = ?').get(row.id) as { outcome: string } | undefined;
      // Outcomes are monotonic: a late or reordered `running` sync never regresses a finished run.
      this.sqlite.prepare(`
        INSERT INTO local_deploys
          (id, workspace_project_id, environment_id, environment_name, branch, commit_sha, outcome,
           triggered_by_user_id, triggered_by_name, started_at, finished_at, updated_at)
        VALUES (@id, @workspace_project_id, @environment_id, @environment_name, @branch, @commit_sha, @outcome,
                @triggered_by_user_id, @triggered_by_name, @started_at, @finished_at, @updated_at)
        ON CONFLICT (id) DO UPDATE SET
          workspace_project_id = excluded.workspace_project_id, environment_id = excluded.environment_id,
          environment_name = excluded.environment_name, branch = excluded.branch, commit_sha = excluded.commit_sha,
          outcome = excluded.outcome, triggered_by_user_id = excluded.triggered_by_user_id,
          triggered_by_name = excluded.triggered_by_name, started_at = excluded.started_at,
          finished_at = excluded.finished_at, updated_at = excluded.updated_at
        ${row.outcome === 'running' ? "WHERE local_deploys.outcome = 'running'" : ''}
      `).run(row);
      // Only a terminal sync knows which tickets shipped; a `running` one never wipes them.
      if (row.outcome !== 'running') {
        this.sqlite.prepare('DELETE FROM local_deploy_tickets WHERE deploy_id = ?').run(row.id);
        const insert = this.sqlite.prepare('INSERT INTO local_deploy_tickets (deploy_id, task_id, title) VALUES (?, ?, ?)');
        for (const [taskId, title] of tickets) insert.run(row.id, taskId, title);
      }
      // A run first seen finished counts as a transition too (its start-of-run sync never landed).
      return row.outcome !== 'running' && (prior?.outcome ?? 'running') === 'running';
    })();

    // The team hears the result once per run: every member, the person who started it included (it is the answer
    // to the question they asked). A cancelled run says nothing: whoever pressed Stop knows.
    if (becameTerminal && (row.outcome === 'success' || row.outcome === 'failure') && this.notifications) {
      const title = deployNotificationTitle({
        outcome: row.outcome,
        environmentName: row.environment_name,
        branch: row.branch,
        triggeredByName: row.triggered_by_name,
        ticketCount: tickets.size,
      });
      for (const userId of this.members.memberIds()) {
        try {
          this.notifications.record({
            userId,
            eventType: row.outcome === 'success' ? 'deploy_succeeded' : 'deploy_failed',
            projectId: row.workspace_project_id ?? '',
            projectName: str(body.workspaceProjectName) ?? '',
            taskId: null,
            taskTitle: title,
            channelId: null,
            jobId: null,
            eventId: `deploy:${row.id}:${userId}`,
          });
        } catch (err) {
          console.warn(`[LocalTaskStore] deploy notification for ${row.id} to ${userId} failed`, err);
        }
      }
    }
  }

  /** A recorded deploy, or null. */
  getDeploy(deployId: string): LocalDeployRecord | null {
    const r = this.sqlite.prepare('SELECT * FROM local_deploys WHERE id = ?').get(deployId) as {
      id: string; workspace_project_id: string | null; environment_id: string | null; environment_name: string | null;
      branch: string | null; commit_sha: string | null; outcome: DeployRecord['outcome'];
      triggered_by_user_id: string | null; triggered_by_name: string | null;
      started_at: number | null; finished_at: number | null; updated_at: number;
    } | undefined;
    if (!r) return null;
    const tickets = this.sqlite
      .prepare('SELECT task_id, title FROM local_deploy_tickets WHERE deploy_id = ? ORDER BY task_id')
      .all(deployId) as Array<{ task_id: string; title: string | null }>;
    return {
      id: r.id,
      workspaceProjectId: r.workspace_project_id,
      environmentId: r.environment_id,
      environmentName: r.environment_name,
      branch: r.branch,
      commitSha: r.commit_sha,
      outcome: r.outcome,
      triggeredByUserId: r.triggered_by_user_id,
      triggeredByName: r.triggered_by_name,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      updatedAt: r.updated_at,
      tickets: tickets.map((t) => ({ taskId: t.task_id, title: t.title })),
    };
  }

  async syncAudit(body: PrAuditRecord): Promise<void> {
    if (!isRecord(body)) throw new TaskStoreValidationError('Malformed audit body');
    if (typeof body.workspaceProjectId !== 'string' || !body.workspaceProjectId) throw new TaskStoreValidationError('Malformed audit body: workspaceProjectId');
    if (typeof body.prNumber !== 'number' || !Number.isInteger(body.prNumber)) throw new TaskStoreValidationError('Malformed audit body: prNumber');
    if (typeof body.status !== 'string' || !AUDIT_STATUSES.has(body.status)) throw new TaskStoreValidationError('Malformed audit body: status');
    if (body.verdict !== 'pass' && body.verdict !== 'fail' && body.verdict !== null && body.verdict !== undefined) {
      throw new TaskStoreValidationError('Malformed audit body: verdict');
    }
    if (typeof body.updatedAt !== 'number') throw new TaskStoreValidationError('Malformed audit body: updatedAt');
    // Upsert per (project, PR); a push older than the stored state is dropped (last AUTHORED state wins).
    this.sqlite.prepare(`
      INSERT INTO local_pr_audit_records
        (workspace_project_id, pr_number, status, verdict, issue_count, summary, job_id, head_sha, updated_at)
      VALUES (@workspaceProjectId, @prNumber, @status, @verdict, @issueCount, @summary, @jobId, @headSha, @updatedAt)
      ON CONFLICT (workspace_project_id, pr_number) DO UPDATE SET
        status = excluded.status, verdict = excluded.verdict, issue_count = excluded.issue_count,
        summary = excluded.summary, job_id = excluded.job_id, head_sha = excluded.head_sha, updated_at = excluded.updated_at
      WHERE local_pr_audit_records.updated_at <= excluded.updated_at
    `).run({
      workspaceProjectId: body.workspaceProjectId,
      prNumber: body.prNumber,
      status: body.status,
      verdict: body.verdict ?? null,
      issueCount: typeof body.issueCount === 'number' ? body.issueCount : 0,
      summary: typeof body.summary === 'string' ? body.summary : null,
      jobId: typeof body.jobId === 'string' ? body.jobId : null,
      headSha: typeof body.headSha === 'string' ? body.headSha : null,
      updatedAt: body.updatedAt,
    });
  }

  /** The latest audit per PR, optionally of one project. */
  listPrAudits(workspaceProjectId?: string): PrAuditRecord[] {
    const rows = this.sqlite.prepare(`
      SELECT * FROM local_pr_audit_records
      ${workspaceProjectId ? 'WHERE workspace_project_id = ?' : ''}
      ORDER BY workspace_project_id, pr_number
    `).all(...(workspaceProjectId ? [workspaceProjectId] : [])) as Array<{
      workspace_project_id: string; pr_number: number; status: PrAuditRecord['status']; verdict: PrAuditRecord['verdict'];
      issue_count: number; summary: string | null; job_id: string | null; head_sha: string | null; updated_at: number;
    }>;
    return rows.map((r) => ({
      workspaceProjectId: r.workspace_project_id,
      prNumber: r.pr_number,
      status: r.status,
      verdict: r.verdict,
      issueCount: r.issue_count,
      summary: r.summary,
      jobId: r.job_id,
      headSha: r.head_sha,
      updatedAt: r.updated_at,
    }));
  }

  // -------------------------------------------------------------------------
  // Server-wide activity and the Members report
  // -------------------------------------------------------------------------

  async listServerActivity(filters: {
    projectId?: string;
    userId?: string;
    type?: string;
    excludeAgents?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<ActivityFeedListResponse> {
    return this.reports.listServerActivity(filters);
  }

  async getServerMemberStats(startMs?: number, endMs?: number, projectId?: string): Promise<MemberStatEntry[]> {
    return this.reports.getServerMemberStats(startMs, endMs, projectId);
  }

  async getServerMemberActivity(
    startMs: number,
    endMs: number,
    granularity: 'day' | 'week' | 'month',
    projectId?: string,
  ): Promise<MemberActivityResponse> {
    if (granularity !== 'day' && granularity !== 'week' && granularity !== 'month') {
      throw new TaskStoreValidationError('Invalid granularity. Must be day, week, or month.');
    }
    return this.reports.getServerMemberActivity(startMs, endMs, granularity, projectId);
  }
}

