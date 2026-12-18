/**
 * The server-wide activity feed and the Members report over the Community
 * ticket store — the cloud's WorkspaceTaskActivityFeedService, on SQLite.
 *
 * Same answers as the cloud:
 *   - the feed merges task activity with comments (pseudo-type `comment`),
 *     newest first, paginated after the merge, with the total before paging;
 *   - member stats / buckets count, per person (by `created_by_id`):
 *     `task_created` → created, `status_change` to a finished status →
 *     completed, `agent_assigned` → assigned, comments → comments; `isAgent`
 *     when any of their rows was written as an agent; windows are inclusive;
 *   - buckets are keyed by the UTC period start as `YYYY-MM-DD` (a week starts
 *     on Monday, a month on its 1st) — Postgres `date_trunc(g, ts AT TIME ZONE
 *     'UTC')::date`, the key the Members report's commit series also uses.
 *
 * Deliberate differences:
 *   - "Finished" also counts `deployed:<environment>`, the form every deploy
 *     has written since environments exist; the cloud's SQL lists only the
 *     legacy bare `deployed`, so a ticket shipped to an environment was never
 *     counted as completed there.
 *   - A person's name is the latest name their rows were written under. The
 *     cloud prefers its `users` table's current name; Community has no other
 *     directory of names in this store, and the latest snapshot is the current
 *     name as this server last saw it.
 *   - The feed merges and pages in SQL rather than in memory.
 */
import type { Database } from 'better-sqlite3';
import type {
  ActivityFeedEntry,
  ActivityFeedListResponse,
  MemberActivityBucket,
  MemberActivityResponse,
  MemberStatEntry,
} from '../../contracts.js';

export type ReportGranularity = 'day' | 'week' | 'month';

/** A `status_change` row that finished the task: done, cancelled, or deployed (bare or to an environment). */
const FINISHED_STATUS_SQL = `(
  json_extract(src.metadata, '$.to') IN ('done', 'deployed', 'cancelled')
  OR json_extract(src.metadata, '$.to') LIKE 'deployed:%'
)`;

/** The cloud's page bounds for the feed (default 20, 1..200). */
export const FEED_DEFAULT_LIMIT = 20;
export const FEED_MAX_LIMIT = 200;

/**
 * UTC period start of `ms` as YYYY-MM-DD (see the header). The same function
 * as services/MemberCommitActivityService.periodKey, which shares the x-axis.
 */
export function periodKey(ms: number, granularity: ReportGranularity): string {
  const d = new Date(ms);
  let y = d.getUTCFullYear();
  let m = d.getUTCMonth();
  let day = d.getUTCDate();
  if (granularity === 'month') {
    day = 1;
  } else if (granularity === 'week') {
    const monday = new Date(Date.UTC(y, m, day - ((d.getUTCDay() + 6) % 7)));
    y = monday.getUTCFullYear();
    m = monday.getUTCMonth();
    day = monday.getUTCDate();
  }
  return `${y}-${String(m + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** SQLite expression for {@link periodKey} over `src.created_at` (epoch ms). */
function periodSql(granularity: ReportGranularity): string {
  const at = `src.created_at / 1000, 'unixepoch'`;
  switch (granularity) {
    case 'day': return `strftime('%Y-%m-%d', ${at})`;
    case 'month': return `strftime('%Y-%m-01', ${at})`;
    // 'weekday 0' moves forward to Sunday (staying put on a Sunday); six days back is that ISO week's Monday.
    case 'week': return `date(${at}, 'weekday 0', '-6 days')`;
  }
}

interface Scope {
  projectId?: string;
  startMs?: number;
  endMs?: number;
}

/** WHERE fragments + params narrowing `src` rows (aliased `src`, task joined as `t`). */
function scopeSql(scope: Scope): { where: string[]; params: Record<string, unknown> } {
  const where = ['src.created_by_id IS NOT NULL'];
  const params: Record<string, unknown> = {};
  if (scope.projectId) {
    where.push('t.workspace_project_id = @projectId');
    params.projectId = scope.projectId;
  }
  if (scope.startMs !== undefined) {
    where.push('src.created_at >= @startMs');
    params.startMs = scope.startMs;
  }
  if (scope.endMs !== undefined) {
    where.push('src.created_at <= @endMs');
    params.endMs = scope.endMs;
  }
  return { where, params };
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

export class ActivityReports {
  constructor(private readonly sqlite: Database) {}

  listServerActivity(filters: {
    projectId?: string;
    userId?: string;
    type?: string;
    excludeAgents?: boolean;
    limit?: number;
    offset?: number;
  }): ActivityFeedListResponse {
    const limit = clampInt(filters.limit, FEED_DEFAULT_LIMIT, 1, FEED_MAX_LIMIT);
    const offset = clampInt(filters.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const includeActivity = filters.type !== 'comment';
    const includeComments = !filters.type || filters.type === 'comment';

    const params: Record<string, unknown> = {};
    const common: string[] = [];
    if (filters.projectId) {
      common.push('t.workspace_project_id = @projectId');
      params.projectId = filters.projectId;
    }
    if (filters.userId) {
      common.push('src.created_by_id = @userId');
      params.userId = filters.userId;
    }
    if (filters.excludeAgents) common.push("src.created_by_type <> 'agent'");

    const parts: string[] = [];
    if (includeActivity) {
      const where = [...common];
      if (filters.type) {
        where.push('src.type = @type');
        params.type = filters.type;
      }
      parts.push(`
        SELECT src.id, src.task_id, src.type, src.content, src.metadata, src.created_by_id, src.created_by_name,
               src.created_at, 0 AS kind, src.seq,
               t.title AS todo_title, t.workspace_channel_id AS todo_channel_id, t.workspace_project_id AS todo_project_id
        FROM local_task_activity src LEFT JOIN local_tasks t ON t.id = src.task_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`);
    }
    if (includeComments) {
      const where = [...common, 'src.deleted_at IS NULL'];
      parts.push(`
        SELECT src.id, src.task_id, 'comment' AS type, src.content, NULL AS metadata, src.created_by_id, src.created_by_name,
               src.created_at, 1 AS kind, src.seq,
               t.title AS todo_title, t.workspace_channel_id AS todo_channel_id, t.workspace_project_id AS todo_project_id
        FROM local_task_comments src LEFT JOIN local_tasks t ON t.id = src.task_id
        WHERE ${where.join(' AND ')}`);
    }
    const union = parts.join(' UNION ALL ');
    const total = (this.sqlite.prepare(`SELECT count(*) AS n FROM (${union})`).get(params) as { n: number }).n;
    const rows = this.sqlite.prepare(`
      SELECT * FROM (${union})
      ORDER BY created_at DESC, kind ASC, seq DESC
      LIMIT @limit OFFSET @offset
    `).all({ ...params, limit, offset }) as Array<{
      id: string; task_id: string; type: string; content: string | null; metadata: string | null;
      created_by_id: string | null; created_by_name: string | null; created_at: number;
      todo_title: string | null; todo_channel_id: string | null; todo_project_id: string | null;
    }>;

    const entries: ActivityFeedEntry[] = rows.map((r) => ({
      id: r.id,
      canonicalTaskId: r.task_id,
      todoTitle: r.todo_title ?? null,
      todoChannelId: r.todo_channel_id ?? null,
      todoProjectId: r.todo_project_id ?? null,
      type: r.type,
      content: r.content ?? null,
      metadata: r.metadata ? (JSON.parse(r.metadata) as Record<string, unknown>) : null,
      attachments: null,
      createdBy: r.created_by_id ?? null,
      createdByName: r.created_by_name ?? null,
      createdAt: r.created_at,
    }));
    return { entries, total, limit, offset };
  }

  /** Each person's latest name across activity and comments in scope (see the header). */
  private namesIn(scope: Scope): Map<string, string> {
    const { where, params } = scopeSql(scope);
    const rows = this.sqlite.prepare(`
      SELECT created_by_id, created_by_name FROM (
        SELECT src.created_by_id, src.created_by_name, src.created_at, src.seq, 0 AS kind
        FROM local_task_activity src LEFT JOIN local_tasks t ON t.id = src.task_id
        WHERE ${where.join(' AND ')} AND src.created_by_name IS NOT NULL
        UNION ALL
        SELECT src.created_by_id, src.created_by_name, src.created_at, src.seq, 1 AS kind
        FROM local_task_comments src LEFT JOIN local_tasks t ON t.id = src.task_id
        WHERE ${where.join(' AND ')} AND src.created_by_name IS NOT NULL AND src.deleted_at IS NULL
      ) ORDER BY created_at, kind, seq
    `).all(params) as Array<{ created_by_id: string; created_by_name: string }>;
    const names = new Map<string, string>();
    for (const r of rows) names.set(r.created_by_id, r.created_by_name);
    return names;
  }

  getServerMemberStats(startMs?: number, endMs?: number, projectId?: string): MemberStatEntry[] {
    const scope: Scope = { projectId, startMs, endMs };
    const { where, params } = scopeSql(scope);
    const activity = this.sqlite.prepare(`
      SELECT src.created_by_id AS user_id,
             max(src.created_by_type = 'agent') AS is_agent,
             sum(src.type = 'task_created') AS created,
             sum(src.type = 'status_change' AND ${FINISHED_STATUS_SQL}) AS completed,
             sum(src.type = 'agent_assigned') AS assigned
      FROM local_task_activity src LEFT JOIN local_tasks t ON t.id = src.task_id
      WHERE ${where.join(' AND ')}
      GROUP BY src.created_by_id
    `).all(params) as Array<{ user_id: string; is_agent: number; created: number; completed: number; assigned: number }>;
    const comments = this.sqlite.prepare(`
      SELECT src.created_by_id AS user_id, max(src.created_by_type = 'agent') AS is_agent, count(*) AS comments
      FROM local_task_comments src LEFT JOIN local_tasks t ON t.id = src.task_id
      WHERE ${where.join(' AND ')} AND src.deleted_at IS NULL
      GROUP BY src.created_by_id
    `).all(params) as Array<{ user_id: string; is_agent: number; comments: number }>;
    const names = this.namesIn(scope);

    const byUser = new Map<string, MemberStatEntry>();
    const entry = (userId: string): MemberStatEntry => {
      let e = byUser.get(userId);
      if (!e) {
        e = { userId, userName: names.get(userId) ?? '', isAgent: false, tasksCreated: 0, tasksCompleted: 0, agentsAssigned: 0, comments: 0 };
        byUser.set(userId, e);
      }
      return e;
    };
    for (const a of activity) {
      const e = entry(a.user_id);
      e.isAgent = e.isAgent || a.is_agent === 1;
      e.tasksCreated = a.created;
      e.tasksCompleted = a.completed;
      e.agentsAssigned = a.assigned;
    }
    for (const c of comments) {
      const e = entry(c.user_id);
      e.isAgent = e.isAgent || c.is_agent === 1;
      e.comments = c.comments;
    }
    return [...byUser.values()];
  }

  getServerMemberActivity(
    startMs: number,
    endMs: number,
    granularity: ReportGranularity,
    projectId?: string,
  ): MemberActivityResponse {
    const scope: Scope = { projectId, startMs, endMs };
    const { where, params } = scopeSql(scope);
    const period = periodSql(granularity);
    const activity = this.sqlite.prepare(`
      SELECT ${period} AS period, src.created_by_id AS user_id,
             max(src.created_by_type = 'agent') AS is_agent,
             sum(src.type = 'task_created') AS created,
             sum(src.type = 'status_change' AND ${FINISHED_STATUS_SQL}) AS completed,
             sum(src.type = 'agent_assigned') AS assigned
      FROM local_task_activity src LEFT JOIN local_tasks t ON t.id = src.task_id
      WHERE ${where.join(' AND ')}
      GROUP BY period, src.created_by_id
    `).all(params) as Array<{ period: string; user_id: string; is_agent: number; created: number; completed: number; assigned: number }>;
    const comments = this.sqlite.prepare(`
      SELECT ${period} AS period, src.created_by_id AS user_id,
             max(src.created_by_type = 'agent') AS is_agent, count(*) AS comments
      FROM local_task_comments src LEFT JOIN local_tasks t ON t.id = src.task_id
      WHERE ${where.join(' AND ')} AND src.deleted_at IS NULL
      GROUP BY period, src.created_by_id
    `).all(params) as Array<{ period: string; user_id: string; is_agent: number; comments: number }>;
    const names = this.namesIn(scope);

    type Member = MemberActivityBucket['members'][number];
    const byPeriod = new Map<string, Map<string, Member>>();
    const member = (p: string, userId: string): Member => {
      let members = byPeriod.get(p);
      if (!members) byPeriod.set(p, (members = new Map()));
      let m = members.get(userId);
      if (!m) {
        m = { userId, userName: names.get(userId) ?? '', isAgent: false, total: 0, created: 0, completed: 0, assigned: 0, comments: 0 };
        members.set(userId, m);
      }
      return m;
    };
    for (const a of activity) {
      const m = member(a.period, a.user_id);
      m.isAgent = m.isAgent || a.is_agent === 1;
      m.created += a.created;
      m.completed += a.completed;
      m.assigned += a.assigned;
    }
    for (const c of comments) {
      const m = member(c.period, c.user_id);
      m.isAgent = m.isAgent || c.is_agent === 1;
      m.comments += c.comments;
    }
    const buckets: MemberActivityBucket[] = [...byPeriod.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([p, members]) => ({
        period: p,
        members: [...members.values()]
          .map((m) => ({ ...m, total: m.created + m.completed + m.assigned + m.comments }))
          .sort((a, b) => (b.total - a.total) || a.userId.localeCompare(b.userId)),
      }));
    return { buckets };
  }
}
