/**
 * LocalNotificationSink — Community's notifications: persisted in the server's
 * SQLite database (`local_notifications`, migrations.ts), relayed to
 * subscribers for real-time WS delivery (`onNotificationEmitted`), and read
 * back by the person's inbox (`notificationRoutes.ts`).
 *
 * Reproduces the cloud's rules:
 *   - one row per recipient, in the `NotificationWire` shape the client reads;
 *   - a workspace may notify only its own people (`not_a_member` → refused);
 *   - an event that may be replayed names itself (`eventId`), and its second
 *     insert is a no-op (`notifications.event_id` unique + ON CONFLICT DO NOTHING);
 *   - the project shown is its current name, else the one shipped, never its id;
 *   - the inbox pages newest first from the oldest one the client holds, and
 *     read / archive only ever touch the caller's own rows.
 *
 * Delivery beyond this server (web push, APNs/FCM, email) is the cloud's relay
 * and has no Community counterpart: the in-app bell and the desktop/browser
 * toast the client raises from the WS event are the delivery.
 */
import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { NotificationEventType, NotificationWire } from '@runhq/server-protocol';
import type { NotificationSink } from '../../contracts.js';
import { holderOfPrivateJob, privateJobAmong } from '../../../services/beOutboundPrivacy.js';
import type { LocalServerIdentity, MemberDirectory, ProjectNameResolver } from './deps.js';
import { NotAMemberError, TaskStoreValidationError } from './errors.js';
import { migrateLocalTaskStore } from './migrations.js';

/** What one notification says, for one recipient. */
export interface LocalNotificationContent {
  userId: string;
  eventType: NotificationEventType;
  /** '' when the event belongs to no project. */
  projectId: string;
  /** The name the caller knows, or ''. Superseded by the project's current name. */
  projectName: string;
  /** Null for events that are not about a task. */
  taskId: string | null;
  /** Subject line: a task's (or its job's) name, or the event's full sentence. */
  taskTitle: string;
  channelId: string | null;
  jobId: string | null;
  /** Dedupe key for a replayable event; absent = a one-shot event (random key). */
  eventId?: string;
}

/** The write half the task store needs: record one notification, or nothing if it was already recorded. */
export interface NotificationRecorder {
  record(content: LocalNotificationContent): NotificationWire | null;
}

/** `PATCH /notifications/:id`'s body. */
export interface NotificationStatePatch {
  read?: boolean;
  archived?: boolean;
}

/** `POST /notifications/archive`'s scope: everything up to and including `through`, optionally narrowed. */
export interface NotificationArchiveScope {
  through: string;
  serverId?: string;
  eventTypes?: NotificationEventType[];
  unreadOnly?: boolean;
}

export interface NotificationPage {
  notifications: NotificationWire[];
  has_more: boolean;
  /** Every unread, unarchived notification the person has (not just this page's). */
  unread_count: number;
}

/** The cloud's page size and cap. */
export const DEFAULT_NOTIFICATION_PAGE = 200;
export const MAX_NOTIFICATION_PAGE = 500;
/** Titles are shown verbatim everywhere; capped as the cloud caps them. */
const TITLE_MAX = 300;

interface NotificationRow {
  id: string;
  user_id: string;
  server_id: string;
  server_name: string;
  project_id: string;
  project_name: string;
  task_id: string | null;
  task_title: string;
  channel_id: string | null;
  job_id: string | null;
  event_type: NotificationEventType;
  read_at: number | null;
  archived_at: number | null;
  created_at: number;
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

function toWire(row: NotificationRow): NotificationWire {
  return {
    id: row.id,
    user_id: row.user_id,
    server_id: row.server_id,
    server_name: row.server_name,
    project_id: row.project_id,
    project_name: row.project_name,
    task_id: row.task_id,
    task_title: row.task_title,
    channel_id: row.channel_id,
    job_id: row.job_id,
    event_type: row.event_type,
    read_at: iso(row.read_at),
    archived_at: iso(row.archived_at),
    created_at: new Date(row.created_at).toISOString(),
  };
}

export interface LocalNotificationSinkOptions {
  sqlite: Database;
  server: LocalServerIdentity;
  members: MemberDirectory;
  projectName?: ProjectNameResolver;
  /** Clock, for tests. */
  now?: () => number;
}

export class LocalNotificationSink implements NotificationSink, NotificationRecorder {
  private readonly sqlite: Database;
  private readonly server: LocalServerIdentity;
  private readonly members: MemberDirectory;
  private readonly resolveProjectName: ProjectNameResolver;
  private readonly now: () => number;
  private readonly subscribers = new Set<(n: NotificationWire) => void>();

  constructor(opts: LocalNotificationSinkOptions) {
    this.sqlite = opts.sqlite;
    this.server = opts.server;
    this.members = opts.members;
    this.resolveProjectName = opts.projectName ?? (() => null);
    this.now = opts.now ?? Date.now;
    migrateLocalTaskStore(this.sqlite);
  }

  // -------------------------------------------------------------------------
  // Recording + real-time relay
  // -------------------------------------------------------------------------

  onNotificationEmitted(handler: (n: NotificationWire) => void): () => void {
    this.subscribers.add(handler);
    return () => this.subscribers.delete(handler);
  }

  private relay(n: NotificationWire): void {
    for (const handler of this.subscribers) {
      try {
        handler(n);
      } catch (err) {
        console.warn('[LocalNotificationSink] notification subscriber threw', err);
      }
    }
  }

  /** The project a notification names: its current name, else the one shipped, never its id. */
  private projectNameFor(projectId: string, shipped: string): string {
    if (projectId) {
      const current = this.resolveProjectName(projectId)?.trim();
      if (current) return current;
    }
    const given = shipped.trim();
    return given && given !== projectId ? given : '';
  }

  /**
   * Persist one notification and relay it. Null when its `eventId` was already
   * recorded (the replay is a no-op). Membership is the caller's rule to apply:
   * the workspace emitters refuse a stranger, the task and deploy fan-outs only
   * ever address members.
   */
  record(content: LocalNotificationContent): NotificationWire | null {
    const row: NotificationRow = {
      id: randomUUID(),
      user_id: content.userId,
      server_id: this.server.serverId,
      server_name: this.server.serverName() || this.server.serverId,
      project_id: content.projectId,
      project_name: this.projectNameFor(content.projectId, content.projectName),
      task_id: content.taskId,
      task_title: content.taskTitle,
      channel_id: content.channelId,
      job_id: content.jobId,
      event_type: content.eventType,
      read_at: null,
      archived_at: null,
      created_at: this.now(),
    };
    const { changes } = this.sqlite.prepare(`
      INSERT INTO local_notifications
        (id, event_id, user_id, server_id, server_name, project_id, project_name, task_id, task_title,
         channel_id, job_id, event_type, read_at, archived_at, created_at)
      VALUES (@id, @event_id, @user_id, @server_id, @server_name, @project_id, @project_name, @task_id, @task_title,
              @channel_id, @job_id, @event_type, NULL, NULL, @created_at)
      ON CONFLICT (event_id) DO NOTHING
    `).run({ ...row, event_id: content.eventId ?? randomUUID() });
    if (changes === 0) return null;
    const wire = toWire(row);
    this.relay(wire);
    return wire;
  }

  /**
   * A notification the workspace itself mints (the cloud's
   * `POST /api/server/notifications`): the recipient must be a member, the
   * title is trimmed and capped, and an event needs its deep-link target.
   */
  private emitWorkspaceEvent(input: {
    userId: string;
    eventType: 'preview_freed' | 'preview_taken' | 'preview_waiting' | 'chat_mention' | 'browser_needs_you' | 'job_needs_you';
    title: string;
    projectId: string;
    projectName: string;
    jobId: string | null;
    channelId: string | null;
  }): NotificationWire | null {
    if (!input.userId) throw new TaskStoreValidationError('userId is required');
    const title = input.title.trim();
    if (!title) throw new TaskStoreValidationError('title is required');
    const jobId = input.jobId || null;
    const channelId = input.channelId || null;
    if (input.eventType === 'chat_mention' && !channelId) {
      throw new TaskStoreValidationError('A chat mention needs the room it happened in (channelId)');
    }
    if ((input.eventType === 'browser_needs_you' || input.eventType === 'job_needs_you') && !jobId) {
      throw new TaskStoreValidationError(`A ${input.eventType} notification needs its job (jobId)`);
    }
    if (!this.members.isMember(input.userId)) throw new NotAMemberError(input.userId, 'recipient');
    return this.record({
      userId: input.userId,
      eventType: input.eventType,
      projectId: input.projectId,
      projectName: input.projectName,
      taskId: null,
      taskTitle: title.slice(0, TITLE_MAX),
      channelId,
      jobId,
    });
  }

  async emitPreviewNotification(body: {
    userId: string;
    eventType: 'preview_freed' | 'preview_taken' | 'preview_waiting';
    title: string;
    projectId: string;
    projectName: string;
    jobId: string | null;
  }): Promise<void> {
    // About a private browser job, to anyone but its member: not its name (a job's name is what it was asked) and no
    // link to it — the same rule the cloud client applies (services/beOutboundPrivacy.ts).
    const privateJob = privateJobAmong(body.jobId);
    const forOther = privateJob !== null && holderOfPrivateJob(privateJob) !== body.userId;
    this.emitWorkspaceEvent({
      ...body,
      title: forOther ? 'A private browser job' : body.title,
      jobId: forOther ? null : body.jobId,
      channelId: null,
    });
  }

  async emitChatMentionNotification(body: { userId: string; title: string; projectId: string; projectName: string; channelId: string }): Promise<void> {
    this.emitWorkspaceEvent({ ...body, eventType: 'chat_mention', jobId: null });
  }

  async emitBrowserNeedsYouNotification(body: { userId: string; title: string; projectId: string; projectName: string; jobId: string }): Promise<void> {
    this.emitWorkspaceEvent({ ...body, eventType: 'browser_needs_you', channelId: null });
  }

  async emitJobNeedsYouNotification(body: { userId: string; title: string; projectId: string; projectName: string; jobId: string }): Promise<void> {
    this.emitWorkspaceEvent({ ...body, eventType: 'job_needs_you', channelId: null });
  }

  // -------------------------------------------------------------------------
  // The person's inbox
  // -------------------------------------------------------------------------

  /** The (created_at, seq) of `userId`'s notification `id`, or null when it is not theirs. */
  private positionOf(userId: string, id: string): { created_at: number; seq: number } | null {
    return (this.sqlite
      .prepare('SELECT created_at, seq FROM local_notifications WHERE id = ? AND user_id = ?')
      .get(id, userId) as { created_at: number; seq: number } | undefined) ?? null;
  }

  /**
   * One page of `userId`'s unarchived notifications, newest first; `before` is
   * the oldest one the client holds, and the page is the ones after it. An
   * unknown `before` (or someone else's) bounds nothing to nothing: an empty
   * page, never another person's rows.
   */
  list(userId: string, query: { limit?: number; before?: string } = {}): NotificationPage {
    const limit = Math.min(Math.max(1, Math.floor(query.limit ?? DEFAULT_NOTIFICATION_PAGE)), MAX_NOTIFICATION_PAGE);
    const unread = (this.sqlite
      .prepare('SELECT count(*) AS n FROM local_notifications WHERE user_id = ? AND archived_at IS NULL AND read_at IS NULL')
      .get(userId) as { n: number }).n;
    let rows: NotificationRow[];
    if (query.before !== undefined) {
      const cursor = this.positionOf(userId, query.before);
      if (!cursor) return { notifications: [], has_more: false, unread_count: unread };
      rows = this.sqlite.prepare(`
        SELECT * FROM local_notifications
        WHERE user_id = ? AND archived_at IS NULL
          AND (created_at < ? OR (created_at = ? AND seq < ?))
        ORDER BY created_at DESC, seq DESC LIMIT ?
      `).all(userId, cursor.created_at, cursor.created_at, cursor.seq, limit + 1) as NotificationRow[];
    } else {
      rows = this.sqlite.prepare(`
        SELECT * FROM local_notifications
        WHERE user_id = ? AND archived_at IS NULL
        ORDER BY created_at DESC, seq DESC LIMIT ?
      `).all(userId, limit + 1) as NotificationRow[];
    }
    return {
      notifications: rows.slice(0, limit).map(toWire),
      has_more: rows.length > limit,
      unread_count: unread,
    };
  }

  /** Read/unread and archive/unarchive one of `userId`'s notifications. False when it is not theirs. */
  setState(userId: string, id: string, patch: NotificationStatePatch): boolean {
    const sets: string[] = [];
    const params: Record<string, unknown> = { id, userId, now: this.now() };
    if (patch.read === true) sets.push('read_at = @now');
    if (patch.read === false) sets.push('read_at = NULL');
    if (patch.archived === true) sets.push('archived_at = @now');
    if (patch.archived === false) sets.push('archived_at = NULL');
    if (sets.length === 0) throw new TaskStoreValidationError('Nothing to change: send read and/or archived');
    const { changes } = this.sqlite
      .prepare(`UPDATE local_notifications SET ${sets.join(', ')} WHERE id = @id AND user_id = @userId`)
      .run(params);
    return changes > 0;
  }

  /** Mark these of `userId`'s notifications read. Someone else's ids change nothing; a read one keeps its time. */
  markRead(userId: string, ids: string[]): void {
    if (ids.length === 0) return;
    const mark = this.sqlite.prepare(
      'UPDATE local_notifications SET read_at = ? WHERE id = ? AND user_id = ? AND read_at IS NULL',
    );
    const now = this.now();
    this.sqlite.transaction(() => {
      for (const id of ids) mark.run(now, id, userId);
    })();
  }

  markAllRead(userId: string): void {
    this.sqlite
      .prepare('UPDATE local_notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL')
      .run(this.now(), userId);
  }

  /**
   * Archive every one of `userId`'s notifications in scope, up to and including
   * `through` (the newest the person saw: one arriving as they click is not
   * swept away unseen). An unknown `through` archives nothing.
   */
  archive(userId: string, scope: NotificationArchiveScope): void {
    const cursor = this.positionOf(userId, scope.through);
    if (!cursor) return;
    const where = [
      'user_id = @userId',
      'archived_at IS NULL',
      '(created_at < @createdAt OR (created_at = @createdAt AND seq <= @seq))',
    ];
    const params: Record<string, unknown> = { userId, createdAt: cursor.created_at, seq: cursor.seq, now: this.now() };
    if (scope.serverId) {
      where.push('server_id = @serverId');
      params.serverId = scope.serverId;
    }
    if (scope.eventTypes?.length) {
      where.push(`event_type IN (${scope.eventTypes.map((_, i) => `@type${i}`).join(', ')})`);
      scope.eventTypes.forEach((t, i) => { params[`type${i}`] = t; });
    }
    if (scope.unreadOnly) where.push('read_at IS NULL');
    this.sqlite.prepare(`UPDATE local_notifications SET archived_at = @now WHERE ${where.join(' AND ')}`).run(params);
  }
}
