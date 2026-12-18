import { and, desc, eq, getTableColumns } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';
import type {
  Project,
  ProjectGithubLink,
  CreateProjectInput,
  UpdateProjectInput,
  DeployConfig,
  DeployEnvironment,
  DeployRecord,
  AutoCloseDeployedJobsConfig,
  AutoDeployConfig,
  ScheduledDeploy,
  AutoFixTestsConfig,
  AutoFixTestsState,
  DeployFixLoop,
  QueuedDeploy,
} from '@runhq/server-protocol';
import {
  AUTO_CLOSE_MIN_THRESHOLD_MS,
  DEFAULT_AUTO_CLOSE_DEPLOYED_JOBS_CONFIG,
  normalizeDeployAudits,
  normalizeDeployEnvColor,
  normalizeDeployEnvUrl,
  normalizeDeploySuccessAction,
  readAutoDeployConfig,
  readScheduledDeploy,
  readAutoFixTestsConfig,
  readAutoFixTestsState,
  readDeployFixLoops,
  readQueuedDeploys,
} from '@runhq/server-protocol';
import type { DrizzleDb } from '../db/index.js';
import { projects, type ProjectRow } from '../db/schema.js';
import { getProjectBaseDir } from '../config/paths.js';

/** Cap on retained deploy-history entries per project (most-recent kept). */
const MAX_DEPLOY_HISTORY = 100;

/**
 * The columns a `Project` is built from — everything except `deploy_history`.
 *
 * Deploy history is a per-project JSON array of up to MAX_DEPLOY_HISTORY
 * records, each carrying a log tail, and is read on demand by
 * `getDeployHistory`; `toProject` never mapped it. Selecting it anyway meant
 * every roster read pulled megabytes through SQLite into JS strings and
 * dropped them — ~27 ms per `list()` on a project with a full history, on a
 * call the preview proxy was making per request.
 */
const { deployHistory: _deployHistory, ...PROJECT_COLUMNS } = getTableColumns(projects);

/** A stored JSON id list; anything unreadable is an empty list, never a throw. */
function parseUserIds(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}
/** A stored JSON value; unreadable reads as null, never a throw (the readers then default it). */
function parseJson(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

type ProjectRosterRow = Omit<ProjectRow, 'deployHistory'>;

/**
 * Parse the stored auto-close-deployed-jobs policy, tolerating the legacy
 * auto-archive shape (`{enabled, idleThresholdMs, parentTodoStatus}`) that older
 * rows — and the per-channel→project backfill migration — persisted into the
 * (reused) `auto_archive_jobs` column. The legacy duration field maps directly
 * onto the new `deployedThresholdMs`; `parentTodoStatus` is dropped.
 */
function parseAutoCloseDeployedJobs(raw: string | null): AutoCloseDeployedJobsConfig | null {
  if (!raw) return null;
  let parsed: { enabled?: unknown; deployedThresholdMs?: unknown; idleThresholdMs?: unknown; environmentIds?: unknown };
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const duration = typeof parsed.deployedThresholdMs === 'number'
    ? parsed.deployedThresholdMs
    : typeof parsed.idleThresholdMs === 'number'
      ? parsed.idleThresholdMs
      : AUTO_CLOSE_MIN_THRESHOLD_MS;
  // Scope the rule to specific environments when present; drop non-strings and
  // omit the field entirely when empty so "apply to all" stays the default.
  const environmentIds = Array.isArray(parsed.environmentIds)
    ? parsed.environmentIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
  return {
    enabled: !!parsed.enabled,
    deployedThresholdMs: Math.max(duration, AUTO_CLOSE_MIN_THRESHOLD_MS),
    ...(environmentIds.length ? { environmentIds } : {}),
  };
}

/**
 * Normalize incoming deploy config: trim text fields, drop environments with no
 * name, and re-stamp ids. Returns null when there are no usable environments so
 * the column clears instead of persisting an empty husk.
 */
function sanitizeDeployConfig(input: DeployConfig | null | undefined): DeployConfig | null {
  if (!input || !Array.isArray(input.environments)) return null;
  const environments: DeployEnvironment[] = input.environments
    .map((env) => {
      const testCommand = (env.testCommand ?? '').trim();
      const color = normalizeDeployEnvColor(env.color);
      const url = normalizeDeployEnvUrl(env.url);
      return {
        id: env.id?.trim() || ids.deployEnv(),
        name: (env.name ?? '').trim(),
        branch: (env.branch ?? '').trim(),
        // Omit when blank so the field is absent (not "") on environments with no
        // test phase — keeps backward-compat semantics: absent = skip tests.
        ...(testCommand ? { testCommand } : {}),
        command: (env.command ?? '').trim(),
        // Upgrades the legacy `autoUpdateStatus` boolean in place, so config
        // written by an older client is stored in the new vocabulary and the
        // dead key never round-trips back out.
        onDeploySuccess: normalizeDeploySuccessAction(env),
        // Persist a normalized hex color only; drop invalid/blank so it stays
        // absent (renders with the neutral default) rather than storing junk.
        ...(color ? { color } : {}),
        // Same rule for the optional site URL: normalized, or absent.
        ...(url ? { url } : {}),
      };
    })
    .filter((env) => env.name.length > 0);
  if (!environments.length) return null;
  const audits = normalizeDeployAudits(input.audits, environments.map((e) => e.id), ids.deployAudit);
  return audits.length ? { environments, audits } : { environments };
}

/** @internal test hook — do not use in production code. */
export const __sanitizeDeployConfigForTest = sanitizeDeployConfig;

export class ProjectService {
  constructor(private db: DrizzleDb) {}

  private toProject(row: ProjectRosterRow): Project {
    return {
      id: row.id,
      serverId: row.serverId,
      name: row.name,
      icon: row.icon ?? null,
      color: row.color ?? null,
      startingFolder: row.startingFolder ?? null,
      tabs: row.tabs ? (JSON.parse(row.tabs) as Project['tabs']) : null,
      prPreviewStartCommand: row.prPreviewStartCommand ?? null,
      prPreviewStartCommands: row.prPreviewStartCommands
        ? (JSON.parse(row.prPreviewStartCommands) as Project['prPreviewStartCommands'])
        : null,
      prPreviewSetupCommand: row.prPreviewSetupCommand ?? null,
      previewMode: (row.previewMode as Project['previewMode']) ?? null,
      previewBasePort: row.previewBasePort ?? null,
      previewServices: row.previewServices
        ? (JSON.parse(row.previewServices) as Project['previewServices'])
        : null,
      previewCopyPaths: row.previewCopyPaths
        ? (JSON.parse(row.previewCopyPaths) as Project['previewCopyPaths'])
        : null,
      previewMainDisabled: row.previewMainDisabled === 1,
      autoCloseDeployedJobs: parseAutoCloseDeployedJobs(row.autoCloseDeployedJobs),
      deployConfig: row.deployConfig ? (JSON.parse(row.deployConfig) as Project['deployConfig']) : null,
      autoDeploy: readAutoDeployConfig(parseJson(row.autoDeploy)),
      scheduledDeploy: readScheduledDeploy(parseJson(row.scheduledDeploy)),
      autoFixTests: readAutoFixTestsConfig(parseJson(row.autoFixTests)),
      autoFixTestsState: readAutoFixTestsState(parseJson(row.autoFixTestsState)),
      deployFixLoops: readDeployFixLoops(parseJson(row.deployFixLoops)),
      queuedDeploys: readQueuedDeploys(parseJson(row.queuedDeploys)),
      github: row.githubInstallationId != null ? {
        installationId: row.githubInstallationId,
        repoOwner: row.githubRepoOwner ?? '',
        repoName: row.githubRepoName ?? '',
        defaultBranch: row.githubDefaultBranch ?? 'main',
        linkedAt: row.githubLinkedAt ?? 0,
        linkedByUserId: row.githubLinkedByUserId ?? null,
        autoAuditEnabled: row.githubAutoAuditEnabled === 1,
        autoFixEnabled: row.githubAutoFixEnabled === 1,
        autoResolveConflictsEnabled: row.githubAutoResolveConflictsEnabled === 1,
        autoMergeEnabled: row.githubAutoMergeEnabled === 1,
        autoMergeUserIds: parseUserIds(row.githubAutoMergeUserIds),
        autoMergeAppUserIds: parseUserIds(row.githubAutoMergeAppUserIds),
        autoSyncBaseEnabled: row.githubAutoSyncBaseEnabled === 1,
      } : null,
      baseBranchOverride: row.baseBranchOverride ?? null,
      baseBranch: row.baseBranchOverride ?? row.githubDefaultBranch ?? null,
      sortOrder: row.sortOrder,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  get(id: string): Project | null {
    const row = this.db.select(PROJECT_COLUMNS).from(projects).where(eq(projects.id, id)).get();
    return row ? this.toProject(row) : null;
  }

  list(serverId: string): Project[] {
    const rows = this.db.select(PROJECT_COLUMNS).from(projects)
      .where(eq(projects.serverId, serverId))
      .orderBy(projects.sortOrder)
      .all();
    return rows.map(r => this.toProject(r));
  }

  create(input: CreateProjectInput): Project {
    const id = ids.tank();
    const now = Date.now();
    this.db.insert(projects).values({
      id,
      serverId: input.serverId,
      name: input.name,
      icon: input.icon || null,
      color: input.color || null,
      startingFolder: input.startingFolder ?? getProjectBaseDir(),
      tabs: input.tabs?.length ? JSON.stringify(input.tabs) : null,
      // Deployed-session cleanup ships ON for new projects. Seeded as a real
      // stored config rather than by reinterpreting "no config" as enabled:
      // projects created before this default existed have no config either, and
      // flipping the meaning of absence would silently start closing their
      // sessions. They keep the old behavior (off) until the user opts in.
      autoCloseDeployedJobs: JSON.stringify(DEFAULT_AUTO_CLOSE_DEPLOYED_JOBS_CONFIG),
      sortOrder: input.sortOrder ?? 0,
      createdAt: now,
      updatedAt: now,
    }).run();
    return this.get(id)!;
  }

  update(id: string, input: UpdateProjectInput): Project | null {
    const existing = this.get(id);
    if (!existing) return null;

    const updates: Partial<ProjectRow> = { updatedAt: Date.now() };
    if (input.name !== undefined) updates.name = input.name;
    if (input.icon !== undefined) updates.icon = input.icon;
    if (input.color !== undefined) updates.color = input.color;
    if (input.startingFolder !== undefined) updates.startingFolder = input.startingFolder;
    if (input.tabs !== undefined) updates.tabs = input.tabs?.length ? JSON.stringify(input.tabs) : null;
    if (input.prPreviewStartCommands !== undefined) {
      // Drop blank-command entries; persist the cleaned list (or null when empty)
      // and keep the legacy single column as a mirror of the first entry so older
      // server paths still resolve a command.
      const cleaned = (input.prPreviewStartCommands ?? [])
        .map((c) => ({ ...c, command: c.command?.trim() ?? '' }))
        .filter((c) => c.command.length > 0);
      updates.prPreviewStartCommands = cleaned.length ? JSON.stringify(cleaned) : null;
      updates.prPreviewStartCommand = cleaned[0]?.command ?? null;
    } else if (input.prPreviewStartCommand !== undefined) {
      // Legacy single-command callers: write the mirror only.
      updates.prPreviewStartCommand = input.prPreviewStartCommand?.trim() || null;
    }
    if (input.prPreviewSetupCommand !== undefined) updates.prPreviewSetupCommand = input.prPreviewSetupCommand?.trim() || null;
    if (input.previewMode !== undefined) updates.previewMode = input.previewMode ?? null;
    if (input.previewBasePort !== undefined) {
      const port = input.previewBasePort;
      // Throw rather than clamp. In slot mode this port IS the preview's public
      // URL, so a bad value has to be corrected by whoever set it — silently
      // substituting one would hand back a working save and a dead link.
      if (port !== null && (!Number.isInteger(port) || port < 1024 || port > 65535)) {
        throw new Error(`Invalid preview base port: ${port} (expected an integer 1024-65535)`);
      }
      updates.previewBasePort = port;
    }
    if (input.previewServices !== undefined) {
      // Dedupe by id: entries are keyed by id when deciding what is already
      // running, so two rows sharing one id would start the same daemon twice.
      const seenIds = new Set<string>();
      const cleaned = (input.previewServices ?? [])
        .map((s) => ({ ...s, command: s.command?.trim() ?? '' }))
        .filter((s) => s.command.length > 0)
        .filter((s) => (seenIds.has(s.id) ? false : (seenIds.add(s.id), true)))
        .map((s) => ({ id: s.id, ...(s.name ? { name: s.name } : {}), command: s.command }));
      updates.previewServices = cleaned.length ? JSON.stringify(cleaned) : null;
    }
    if (input.previewCopyPaths !== undefined) {
      const cleaned = (input.previewCopyPaths ?? []).map((g) => g.trim()).filter((g) => g.length > 0);
      updates.previewCopyPaths = cleaned.length ? JSON.stringify(cleaned) : null;
    }
    if (input.previewMainDisabled !== undefined) updates.previewMainDisabled = input.previewMainDisabled ? 1 : 0;
    if (input.autoCloseDeployedJobs !== undefined) updates.autoCloseDeployedJobs = input.autoCloseDeployedJobs ? JSON.stringify(input.autoCloseDeployedJobs) : null;
    if (input.deployConfig !== undefined) {
      const cleaned = sanitizeDeployConfig(input.deployConfig);
      updates.deployConfig = cleaned ? JSON.stringify(cleaned) : null;
    }
    if (input.sortOrder !== undefined) updates.sortOrder = input.sortOrder;
    if (input.baseBranchOverride !== undefined) updates.baseBranchOverride = input.baseBranchOverride?.trim() || null;

    this.db.update(projects).set(updates).where(eq(projects.id, id)).run();
    return this.get(id)!;
  }

  // --- Deploy history ---------------------------------------------------------

  /** Read the project's deploy history (most-recent-first), or `[]`. */
  getDeployHistory(projectId: string): DeployRecord[] {
    const row = this.db.select({ deployHistory: projects.deployHistory })
      .from(projects).where(eq(projects.id, projectId)).get();
    if (!row?.deployHistory) return [];
    try {
      const parsed = JSON.parse(row.deployHistory) as DeployRecord[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  /** Prepend a new deploy record, capping the retained history. */
  addDeployRecord(projectId: string, record: DeployRecord): void {
    const history = [record, ...this.getDeployHistory(projectId)].slice(0, MAX_DEPLOY_HISTORY);
    this.db.update(projects)
      .set({ deployHistory: JSON.stringify(history), updatedAt: Date.now() })
      .where(eq(projects.id, projectId)).run();
  }

  /**
   * Patch an existing deploy record in place (e.g. running → success/failure).
   * Returns the merged record, or null when the id is unknown.
   */
  updateDeployRecord(projectId: string, recordId: string, patch: Partial<DeployRecord>): DeployRecord | null {
    const history = this.getDeployHistory(projectId);
    const idx = history.findIndex((r) => r.id === recordId);
    if (idx === -1) return null;
    const merged: DeployRecord = { ...history[idx], ...patch, id: recordId };
    history[idx] = merged;
    this.db.update(projects)
      .set({ deployHistory: JSON.stringify(history), updatedAt: Date.now() })
      .where(eq(projects.id, projectId)).run();
    return merged;
  }

  delete(id: string): boolean {
    const result = this.db.delete(projects).where(eq(projects.id, id)).run();
    return result.changes > 0;
  }

  /**
   * Persist a GitHub link. Linking a repo for the FIRST time also turns the
   * three GitHub automations on (auto-audit, auto-fix, auto-resolve conflicts):
   * they are what a linked repo is expected to do, they are inert while the
   * project has no link, and the columns default to 0 because a project row is
   * created before any repo is attached to it.
   *
   * Only the unlinked → linked transition seeds them, in the SAME write as the
   * link itself. Re-linking an already-linked project (`connect` after a GitHub
   * App reinstall, a repo/branch re-resolve) must not resurrect automations the
   * user deliberately switched off — the defaults are for a fresh link, not a
   * standing override of the user's choice.
   *
   * Auto-merge is seeded the same way, for the people named in
   * `link.autoMergeUserIds` — the workspace's admins at link time (the link
   * route resolves them; this store knows no roles). It switches on only with
   * someone listed: "on" with an empty list would merge nothing while reading
   * as on.
   */
  setGithubLink(id: string, link: ProjectGithubLink): void {
    const existing = this.db.select({ installationId: projects.githubInstallationId })
      .from(projects).where(eq(projects.id, id)).get();
    const isFirstLink = existing != null && existing.installationId == null;
    const autoMergeUserIds = [...new Set(link.autoMergeUserIds ?? [])];

    this.db.update(projects).set({
      githubInstallationId: link.installationId,
      githubRepoOwner: link.repoOwner,
      githubRepoName: link.repoName,
      githubDefaultBranch: link.defaultBranch,
      githubLinkedAt: link.linkedAt,
      githubLinkedByUserId: link.linkedByUserId,
      ...(isFirstLink ? {
        githubAutoAuditEnabled: 1 as const,
        githubAutoFixEnabled: 1 as const,
        githubAutoResolveConflictsEnabled: 1 as const,
        ...(autoMergeUserIds.length > 0 ? {
          githubAutoMergeEnabled: 1 as const,
          githubAutoMergeUserIds: JSON.stringify(autoMergeUserIds),
        } : {}),
      } : {}),
      updatedAt: Date.now(),
    }).where(eq(projects.id, id)).run();
  }

  /**
   * Narrow setter for the GitHub default-branch mirror, used by the link-health
   * poll (`GET /projects/:id/github/health`) to self-heal drift: when GitHub
   * reports a different default branch than the one stored at link time (e.g.
   * an org renames `main` -> `trunk`), this refreshes ONLY that column —
   * deliberately not routed through the generic `update()` surface, which has
   * no `githubDefaultBranch` input and would otherwise require widening
   * `UpdateProjectInput` for a single automated, non-user-facing write.
   */
  setGithubDefaultBranch(id: string, branch: string): void {
    this.db.update(projects).set({ githubDefaultBranch: branch, updatedAt: Date.now() }).where(eq(projects.id, id)).run();
  }

  /** Find the project linked to a given GitHub owner/repo, or null. */
  getByGithubRepo(owner: string, repo: string): Project | null {
    const row = this.db.select(PROJECT_COLUMNS).from(projects)
      .where(and(eq(projects.githubRepoOwner, owner), eq(projects.githubRepoName, repo)))
      .get();
    return row ? this.toProject(row) : null;
  }

  /**
   * All projects linked to a given GitHub owner/repo, most-recently-linked
   * first. Several projects can legitimately link the same repo (each with its
   * own App installation), and a stale link from a previous App install can
   * linger; callers that only know the repo (e.g. the git credential helper)
   * use this to try each linked installation rather than an arbitrary one.
   */
  getAllByGithubRepo(owner: string, repo: string): Project[] {
    const rows = this.db.select(PROJECT_COLUMNS).from(projects)
      .where(and(eq(projects.githubRepoOwner, owner), eq(projects.githubRepoName, repo)))
      .orderBy(desc(projects.githubLinkedAt))
      .all();
    return rows.map((row) => this.toProject(row));
  }

  /**
   * Drop the GitHub link and every automation that depended on it. All three
   * flags are cleared, not just auto-audit: leaving `autoFixEnabled = 1` behind
   * would break the "auto-fix ⇒ auto-audit" invariant, and an unlinked project
   * must land back in the state a fresh link seeds its defaults from.
   */
  clearGithubLink(id: string): void {
    this.db.update(projects).set({
      githubInstallationId: null,
      githubRepoOwner: null,
      githubRepoName: null,
      githubDefaultBranch: null,
      githubLinkedAt: null,
      githubLinkedByUserId: null,
      githubAutoAuditEnabled: 0,
      githubAutoFixEnabled: 0,
      githubAutoResolveConflictsEnabled: 0,
      githubAutoMergeEnabled: 0,
      githubAutoMergeUserIds: null,
      githubAutoMergeAppUserIds: null,
      githubAutoSyncBaseEnabled: 0,
      updatedAt: Date.now(),
    }).where(eq(projects.id, id)).run();
  }

  /** Toggle automatic AI audits of pull requests for a linked project. */
  setGithubAutoAudit(id: string, enabled: boolean): void {
    this.db.update(projects).set({
      githubAutoAuditEnabled: enabled ? 1 : 0,
      updatedAt: Date.now(),
    }).where(eq(projects.id, id)).run();
  }

  /**
   * Toggle automatic fixing of audit findings. Auto-fix is meaningless without
   * an audit to produce findings, so enabling it also enables auto-audit in the
   * SAME write — the invariant "auto-fix ⇒ auto-audit" is enforced atomically
   * here rather than orchestrated by two separate client round-trips that could
   * half-apply. Disabling auto-fix leaves the audit preference untouched.
   */
  setGithubAutoFix(id: string, enabled: boolean): void {
    this.db.update(projects).set({
      githubAutoFixEnabled: enabled ? 1 : 0,
      ...(enabled ? { githubAutoAuditEnabled: 1 as const } : {}),
      updatedAt: Date.now(),
    }).where(eq(projects.id, id)).run();
  }

  setGithubAutoResolveConflicts(id: string, enabled: boolean): void {
    this.db.update(projects).set({
      githubAutoResolveConflictsEnabled: enabled ? 1 : 0,
      updatedAt: Date.now(),
    }).where(eq(projects.id, id)).run();
  }

  /**
   * Set auto-merge: whether it is on, and/or whose work it may merge — team
   * members (`userIds`) and app users (`appUserIds`). Any field may be omitted to
   * leave it as it is; all land in one write.
   */
  setGithubAutoMerge(id: string, change: { enabled?: boolean; userIds?: string[]; appUserIds?: string[] }): void {
    this.db.update(projects).set({
      ...(change.enabled !== undefined ? { githubAutoMergeEnabled: change.enabled ? 1 : 0 } : {}),
      ...(change.userIds !== undefined ? { githubAutoMergeUserIds: JSON.stringify([...new Set(change.userIds)]) } : {}),
      ...(change.appUserIds !== undefined ? { githubAutoMergeAppUserIds: JSON.stringify([...new Set(change.appUserIds)]) } : {}),
      updatedAt: Date.now(),
    }).where(eq(projects.id, id)).run();
  }

  /** Persist the project's deploy-after-merging setting (validated by the caller). */
  setAutoDeploy(id: string, config: AutoDeployConfig): void {
    this.db.update(projects).set({
      autoDeploy: JSON.stringify(config),
      updatedAt: Date.now(),
    }).where(eq(projects.id, id)).run();
  }

  /**
   * Persist (or clear, with null) the deploy that landed work scheduled. Does
   * not touch `updatedAt`: this is the scheduler's state, not an edit anyone
   * made to the project.
   */
  setScheduledDeploy(id: string, scheduled: ScheduledDeploy | null): void {
    this.db.update(projects).set({
      scheduledDeploy: scheduled ? JSON.stringify(scheduled) : null,
    }).where(eq(projects.id, id)).run();
  }

  /** Persist the project's fix-failed-tests setting (validated by the caller). */
  setAutoFixTests(id: string, config: AutoFixTestsConfig): void {
    this.db.update(projects).set({
      autoFixTests: JSON.stringify(config),
      updatedAt: Date.now(),
    }).where(eq(projects.id, id)).run();
  }

  /**
   * Persist (or clear, with null) where the fix-failed-tests loop stands. Like
   * {@link setScheduledDeploy}, automation state rather than an edit: `updatedAt` stays.
   */
  setAutoFixTestsState(id: string, state: AutoFixTestsState | null): void {
    this.db.update(projects).set({
      autoFixTestsState: state ? JSON.stringify(state) : null,
    }).where(eq(projects.id, id)).run();
  }

  /** Persist the running "Deploy until it works" loops. Automation state: `updatedAt` stays. */
  setDeployFixLoops(id: string, loops: DeployFixLoop[]): void {
    this.db.update(projects).set({
      deployFixLoops: loops.length ? JSON.stringify(loops) : null,
    }).where(eq(projects.id, id)).run();
  }

  /** Persist the deploys queued behind running ones. Automation state: `updatedAt` stays. */
  setQueuedDeploys(id: string, queued: QueuedDeploy[]): void {
    this.db.update(projects).set({
      queuedDeploys: queued.length ? JSON.stringify(queued) : null,
    }).where(eq(projects.id, id)).run();
  }

  /** Toggle handing a refused local base fast-forward to the merged job's coder. */
  setGithubAutoSyncBase(id: string, enabled: boolean): void {
    this.db.update(projects).set({
      githubAutoSyncBaseEnabled: enabled ? 1 : 0,
      updatedAt: Date.now(),
    }).where(eq(projects.id, id)).run();
  }

  /**
   * Persist an explicit project order: position in `projectIds` becomes the
   * project's `sortOrder`, so the array the caller sends IS the resulting
   * order.
   *
   * Every write is scoped to `serverId` — an id belonging to some other server
   * is skipped rather than having its order rewritten by this server's list.
   * Returns the projects that actually moved so the caller can broadcast the
   * new order to connected clients; without that, other sessions keep the old
   * order until they refetch.
   */
  reorder(serverId: string, projectIds: string[]): Project[] {
    const now = Date.now();
    const updated: Project[] = [];
    for (let i = 0; i < projectIds.length; i++) {
      const id = projectIds[i];
      this.db.update(projects).set({ sortOrder: i, updatedAt: now })
        .where(and(eq(projects.id, id), eq(projects.serverId, serverId))).run();
      const project = this.get(id);
      if (project && project.serverId === serverId) updated.push(project);
    }
    return updated;
  }
}
