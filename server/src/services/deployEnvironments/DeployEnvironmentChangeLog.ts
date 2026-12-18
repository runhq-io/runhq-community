/**
 * The audit trail of a project's deploy environments: every add, change and
 * removal, field by field, with who made it. Every writer of
 * `deployConfig.environments` records through {@link DeployEnvironmentChangeLog.recordSave}:
 *
 *  - `PATCH /tanks/:id` (Settings › Deploy, and the assistant's browser-side
 *    `save_deploy_environments`) as the signed-in person — `person`;
 *  - the assistant's own `add_` / `update_deploy_environment` — `assistant`;
 *  - a job's coder, `runhq deploy env update` — `job`, with the job and the
 *    person who started it (whose permission allowed it).
 *
 * A save is diffed against what was stored before it, so a record is what
 * actually changed, however the writer sent it (a whole list or one row).
 * Read back newest first per environment: Settings › Deploy shows it under the
 * environment, `runhq deploy env <id>` prints it.
 */
import type { Database } from 'better-sqlite3';
import { ids } from '@runhq/server-shared';
import type {
  DeployEnvironment, DeployEnvironmentChange, DeployEnvironmentChangeSource, DeployEnvironmentFieldChange,
} from '@runhq/server-protocol';
import { diffEnvironment } from './environmentEdit.js';

/** Who saved: the source, the person (null when unknown), and the job for a coder's change. */
export interface DeployEnvironmentActor {
  source: DeployEnvironmentChangeSource;
  userId: string | null;
  jobId?: string | null;
}

/** The most an environment's history read returns. */
export const MAX_CHANGES_LISTED = 100;

interface ChangeRow {
  id: string;
  project_id: string;
  environment_id: string;
  environment_name: string;
  kind: string;
  changes: string;
  source: string;
  user_id: string | null;
  job_id: string | null;
  created_at: number;
}

export class DeployEnvironmentChangeLog {
  constructor(
    private readonly sqlite: Database,
    /** A member's display name, for the records read back (the directory, UserIdentityService). */
    private readonly nameOf: (userId: string) => string | null = () => null,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Record what a save of `projectId`'s environments changed, from `before` to `after` (both whole lists, as stored).
   * One record per environment added, changed or removed; nothing for a save that changed nothing (a reorder moves
   * no field). Returns the records written.
   */
  recordSave(
    projectId: string,
    before: readonly DeployEnvironment[],
    after: readonly DeployEnvironment[],
    actor: DeployEnvironmentActor,
  ): DeployEnvironmentChange[] {
    const at = this.now();
    const prior = new Map(before.map((e) => [e.id, e]));
    const next = new Map(after.map((e) => [e.id, e]));
    const pending: Array<{ env: DeployEnvironment; kind: DeployEnvironmentChange['kind']; changes: DeployEnvironmentFieldChange[] }> = [];
    for (const env of after) {
      const was = prior.get(env.id) ?? null;
      const changes = diffEnvironment(was, env);
      if (changes.length) pending.push({ env, kind: was ? 'changed' : 'added', changes });
    }
    for (const env of before) {
      if (!next.has(env.id)) pending.push({ env, kind: 'removed', changes: diffEnvironment(env, null) });
    }
    if (!pending.length) return [];

    const insert = this.sqlite.prepare(`
      INSERT INTO deploy_environment_changes
        (id, project_id, environment_id, environment_name, kind, changes, source, user_id, job_id, created_at)
      VALUES (@id, @project_id, @environment_id, @environment_name, @kind, @changes, @source, @user_id, @job_id, @created_at)
    `);
    const rows: ChangeRow[] = pending.map(({ env, kind, changes }) => ({
      id: ids.deployEnvChange(),
      project_id: projectId,
      environment_id: env.id,
      environment_name: env.name,
      kind,
      changes: JSON.stringify(changes),
      source: actor.source,
      user_id: actor.userId,
      job_id: actor.jobId ?? null,
      created_at: at,
    }));
    this.sqlite.transaction(() => { for (const row of rows) insert.run(row); })();
    return rows.map((r) => this.toChange(r));
  }

  /** `environmentId`'s changes in `projectId`, newest first, at most `limit` (≤ {@link MAX_CHANGES_LISTED}). */
  listForEnvironment(projectId: string, environmentId: string, limit = MAX_CHANGES_LISTED): DeployEnvironmentChange[] {
    const n = Math.max(1, Math.min(MAX_CHANGES_LISTED, Math.floor(limit)));
    const rows = this.sqlite.prepare(`
      SELECT * FROM deploy_environment_changes
      WHERE project_id = ? AND environment_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?
    `).all(projectId, environmentId, n) as ChangeRow[];
    return rows.map((r) => this.toChange(r));
  }

  private toChange(r: ChangeRow): DeployEnvironmentChange {
    let changes: DeployEnvironmentFieldChange[] = [];
    try {
      const parsed = JSON.parse(r.changes) as unknown;
      if (Array.isArray(parsed)) changes = parsed as DeployEnvironmentFieldChange[];
    } catch {
      // A malformed row reads as "no field list" rather than failing the whole history.
    }
    return {
      id: r.id,
      projectId: r.project_id,
      environmentId: r.environment_id,
      environmentName: r.environment_name,
      kind: r.kind as DeployEnvironmentChange['kind'],
      changes,
      source: r.source as DeployEnvironmentChangeSource,
      userId: r.user_id,
      userName: r.user_id ? this.nameOf(r.user_id) : null,
      jobId: r.job_id,
      at: r.created_at,
    };
  }
}
