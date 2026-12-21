import { eq, ne, and, or, desc, asc, inArray, notInArray, isNull, isNotNull, lt, lte, sql } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';
import type {
  AutomaticJobArchiveReason,
  Job,
  JobArchiveReason,
  JobWidgetStarter,
  JobStatus,
  Modality,
  ExecutionType,
  CreateJobInput,
  JobConversation,
  JobMessage,
  JobAgentConfig,
  AgentCharacter,
  AgentRuntime,
} from '@runhq/server-protocol';
import { DEFAULT_CODER_LAUNCH_MODE, workOriginOf } from '@runhq/server-protocol';
import { JobPrivacyError, type JobActAttempt } from './privacy/JobPrivacy.js';
import type { DrizzleDb } from '../db/index.js';
import type { JobPeople } from './RoleService.js';
import { parseShippedReopenMarker, type ShippedReopenMarker } from './resumedRoundTicketSync.js';
import {
  jobs,
  chatChannels,
  canonicalTaskExecutionStates,
  jobConversations,
  jobMessages,
  jobCompressionState,
  agentEntities,
  type JobRow,
  type JobConversationRow,
  type JobMessageRow,
  type JobCompressionStateRow,
} from '../db/schema.js';

/**
 * Read a stored `archive_reason` back into its union. The column is written
 * only by this service, but it is ALSO the one field on a job that can predate
 * its own schema (rows archived before the column existed hold null) — and a
 * row hand-edited to nonsense must not take the job list down with it, so a
 * value that will not parse degrades to "no reason recorded", exactly like an
 * old row.
 */
function parseArchiveReason(raw: string | null | undefined): JobArchiveReason | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as JobArchiveReason;
    return parsed && typeof parsed === 'object' && typeof parsed.kind === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

export class JobService {
  constructor(private db: DrizzleDb) {}

  private toJob(row: JobRow): Job {
    const normalizedStatus: JobStatus = row.status === 'paused'
      ? 'idle'
      : (row.status as JobStatus);

    return {
      id: row.id,
      serverId: row.serverId,
      projectId: row.projectId,
      agentId: row.agentId,
      todoId: row.todoId ?? null,
      name: row.name ?? null,
      status: normalizedStatus,
      untrusted: row.untrusted === 1,
      coderLaunchMode: row.coderLaunchMode ?? 'terminal',
      coderModel: row.coderModel ?? null,
      statusSummary: row.statusSummary ?? null,
      objective: row.objective ?? null,
      result: row.result ?? null,
      error: row.error ?? null,
      currentNode: row.currentNode ?? null,
      currentNodeType: row.currentNodeType ?? null,
      activeModality: (row.activeModality as Modality) ?? null,
      executionType: (row.executionType as ExecutionType) ?? null,
      gitBranch: row.gitBranch ?? null,
      gitWorktreePath: row.gitWorktreePath ?? null,
      previewUrl: row.previewUrl ?? null,
      previewPort: row.previewPort ?? null,
      lastSeen: row.lastSeen ?? null,
      openclawPort: row.openclawPort ?? null,
      openclawPid: row.openclawPid ?? null,
      nextCheckAt: row.nextCheckAt ?? null,
      queuedAt: row.queuedAt ?? null,
      summary: row.summary ?? null,
      configSnapshot: row.configSnapshot ? JSON.parse(row.configSnapshot) : null,
      channelId: row.channelId ?? null,
      ownerUserId: row.ownerUserId ?? null,
      startedByUserId: row.startedByUserId ?? null,
      startedByWidgetUser: row.startedByWidgetUserId && row.startedByWidgetUserName
        ? { id: row.startedByWidgetUserId, name: row.startedByWidgetUserName }
        : null,
      origin: workOriginOf(row.origin),
      sortOrder: row.sortOrder ?? 0,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      closedAt: row.closedAt ?? null,
      archivedAt: row.archivedAt ?? null,
      archiveReason: parseArchiveReason(row.archiveReason),
      unarchivedAt: row.unarchivedAt ?? null,
      keptAt: row.keptAt ?? null,
      endedAt: row.endedAt ?? null,
      pinnedAt: row.pinnedAt ?? null,
      readyHeadSha: row.readyHeadSha ?? null,
    };
  }

  // =========================================================================
  // Job CRUD
  // =========================================================================

  get(id: string): Job | null {
    const row = this.db.select().from(jobs).where(eq(jobs.id, id)).get();
    return row ? this.toJob(row) : null;
  }

  /**
   * Build a `WHERE archived_at IS NULL` clause unless the caller opted in to
   * archived rows. All public list methods route through this so the rule
   * "archived jobs are hidden by default" is enforced in one place.
   */
  private archiveFilter(includeArchived: boolean | undefined) {
    return includeArchived ? undefined : isNull(jobs.archivedAt);
  }

  /**
   * The channels that are an archived job's OWN chat: made for that one job
   * (referenced by no other, created no earlier than it) and the job is
   * archived. A job's `channelId` is not always its own — before per-job
   * channels, and on today's fallback when provisioning one fails, a job
   * spawned from a chat room records the ROOM, which stays a room whatever
   * becomes of the job. A room predates the jobs it spawns; a job's own
   * channel is created right after the job (`channel.created_at` is whole
   * seconds, `job.created_at` milliseconds).
   */
  archivedJobChannelIds(serverId: string): Set<string> {
    const rows = this.db
      .select({ channelId: jobs.channelId })
      .from(jobs)
      .innerJoin(chatChannels, eq(chatChannels.id, jobs.channelId))
      .where(eq(jobs.serverId, serverId))
      .groupBy(jobs.channelId)
      .having(sql`count(*) = 1
        and max(${jobs.archivedAt}) is not null
        and max(${chatChannels.createdAt}) >= max(${jobs.createdAt}) / 1000`)
      .all();
    return new Set(rows.map(r => r.channelId!));
  }

  listByProject(projectId: string, options?: { includeArchived?: boolean }): Job[] {
    const rows = this.db.select().from(jobs)
      .where(and(eq(jobs.projectId, projectId), this.archiveFilter(options?.includeArchived)))
      .orderBy(asc(jobs.sortOrder), desc(jobs.createdAt))
      .all();
    return rows.map(r => this.toJob(r));
  }

  listByAgent(agentId: string, options?: { includeArchived?: boolean }): Job[] {
    const rows = this.db.select().from(jobs)
      .where(and(eq(jobs.agentId, agentId), this.archiveFilter(options?.includeArchived)))
      .orderBy(asc(jobs.sortOrder), desc(jobs.createdAt))
      .all();
    return rows.map(r => this.toJob(r));
  }

  listByChannel(channelId: string, options?: { includeArchived?: boolean }): Job[] {
    const rows = this.db.select().from(jobs)
      .where(and(eq(jobs.channelId, channelId), this.archiveFilter(options?.includeArchived)))
      .orderBy(asc(jobs.sortOrder), desc(jobs.createdAt))
      .all();
    return rows.map(r => this.toJob(r));
  }

  /**
   * Jobs created for a given task (jobs.todoId — which holds the canonical task
   * id). Used by the live-coder inbound route to find the running coder job for
   * a widget ticket: the coder runs in its OWN per-job channel ("Coder: <title>"),
   * distinct from the ticket's todo channel that the BE forwards, so a
   * channel-only lookup misses it. The canonical task id is the stable bridge.
   */
  listByTodoId(todoId: string, options?: { includeArchived?: boolean }): Job[] {
    const rows = this.db.select().from(jobs)
      .where(and(eq(jobs.todoId, todoId), this.archiveFilter(options?.includeArchived)))
      .orderBy(asc(jobs.sortOrder), desc(jobs.createdAt))
      .all();
    return rows.map(r => this.toJob(r));
  }

  /**
   * The statuses a job is FINISHED in: its run is over (`completed`) or ending
   * (`closing`). Every other status is a job still open to its task, including
   * one whose run failed: failure is not a status. A failed job keeps its
   * `error` and rests at `idle`/`needs_help`, and is resumed in place (Resume /
   * a message), never replaced. Typed against `JobStatus`, so a new terminal
   * status cannot be added without the compiler pointing here.
   */
  static readonly FINISHED_STATUSES = ['completed', 'closing'] as const satisfies readonly JobStatus[];

  /**
   * The task's open job: not archived and not finished
   * ({@link JobService.FINISHED_STATUSES}). A task has at most one; starting it
   * again while this exists means "open this job", never "make another" (see
   * POST /jobs). A job that failed is still this job: the member resumes it.
   * Newest first if a legacy database already holds several.
   */
  openJobOfTodo(todoId: string): Job | null {
    const row = this.db.select().from(jobs)
      .where(and(
        eq(jobs.todoId, todoId),
        isNull(jobs.archivedAt),
        notInArray(jobs.status, [...JobService.FINISHED_STATUSES]),
      ))
      .orderBy(desc(jobs.createdAt))
      .get();
    return row ? this.toJob(row) : null;
  }

  /** The jobs with these ids (archived included), in one statement per 500 ids. */
  getMany(ids: string[]): Job[] {
    const out: Job[] = [];
    for (let i = 0; i < ids.length; i += 500) {
      const slice = ids.slice(i, i + 500);
      out.push(...this.db.select().from(jobs).where(inArray(jobs.id, slice)).all().map(r => this.toJob(r)));
    }
    return out;
  }

  listByServer(serverId: string, options?: { includeArchived?: boolean }): Job[] {
    const rows = this.db.select().from(jobs)
      .where(and(eq(jobs.serverId, serverId), this.archiveFilter(options?.includeArchived)))
      .orderBy(asc(jobs.sortOrder), desc(jobs.createdAt))
      .all();
    return rows.map(r => this.toJob(r));
  }

  /** Find the (most recent) job whose git branch matches — used to route a
   *  BE pr:linked notification to the right job/project for live UI updates. */
  getByGitBranch(serverId: string, branch: string): Job | null {
    return this.listByGitBranch(serverId, branch)[0] ?? null;
  }

  /** Every job on this git branch, newest first. Branch names are unique only
   *  WITHIN a project, so a caller that knows which repository the branch lives
   *  in picks among these rather than trusting the newest. */
  listByGitBranch(serverId: string, branch: string): Job[] {
    return this.db.select().from(jobs)
      .where(and(eq(jobs.serverId, serverId), eq(jobs.gitBranch, branch)))
      .orderBy(desc(jobs.createdAt))
      .all()
      .map((r) => this.toJob(r));
  }

  /**
   * The ids `listByGitBranch` answers, in its order. The privacy checks ask this per pull request of every list
   * (RepoPrivacy): one prepared, indexed (`idx_jobs_git_branch`), id-only statement rather than a query built and
   * whole rows mapped per item, which held the event loop for most of a second on a large repository.
   */
  jobIdsOnGitBranch(serverId: string, branch: string): string[] {
    this.idsOnGitBranchStmt ??= this.prepareIdsOnGitBranch();
    return this.idsOnGitBranchStmt.all({ serverId, branch }).map((r) => r.id);
  }
  private idsOnGitBranchStmt?: ReturnType<JobService['prepareIdsOnGitBranch']>;
  private prepareIdsOnGitBranch() {
    return this.db.select({ id: jobs.id }).from(jobs)
      .where(and(eq(jobs.serverId, sql.placeholder('serverId')), eq(jobs.gitBranch, sql.placeholder('branch'))))
      .orderBy(desc(jobs.createdAt))
      .prepare();
  }

  /**
   * The id `listByChannel(channelId, { includeArchived: true })[0]` answers: the job behind a channel / agent id.
   * Asked by the privacy checks for every channel of every permission check and WebSocket send (JobPrivacy), so one
   * prepared, indexed (`idx_jobs_channel_id`), id-only statement.
   */
  jobIdOfChannel(channelId: string): string | null {
    this.idOfChannelStmt ??= this.prepareIdOfChannel();
    return this.idOfChannelStmt.get({ channelId })?.id ?? null;
  }
  private idOfChannelStmt?: ReturnType<JobService['prepareIdOfChannel']>;
  private prepareIdOfChannel() {
    return this.db.select({ id: jobs.id }).from(jobs)
      .where(eq(jobs.channelId, sql.placeholder('channelId')))
      .orderBy(asc(jobs.sortOrder), desc(jobs.createdAt))
      .limit(1)
      .prepare();
  }

  /**
   * Who the job behind a channel / agent id is the job OF — its owner and whoever started it — for the permission
   * check (RoleService.setJobPeople), which asks it for every channel of every check: one prepared, indexed
   * (`idx_jobs_channel_id`) statement, the same row {@link jobIdOfChannel} answers. Archived jobs included: archiving
   * a job does not make it anyone else's.
   */
  jobPeopleOfChannel(channelId: string): JobPeople | null {
    this.peopleOfChannelStmt ??= this.preparePeopleOfChannel();
    return this.peopleOfChannelStmt.get({ channelId }) ?? null;
  }
  private peopleOfChannelStmt?: ReturnType<JobService['preparePeopleOfChannel']>;
  private preparePeopleOfChannel() {
    return this.db.select({ jobId: jobs.id, ownerUserId: jobs.ownerUserId, startedByUserId: jobs.startedByUserId }).from(jobs)
      .where(eq(jobs.channelId, sql.placeholder('channelId')))
      .orderBy(asc(jobs.sortOrder), desc(jobs.createdAt))
      .limit(1)
      .prepare();
  }

  /** {@link jobPeopleOfChannel} for a whole batch of channels in as few statements as SQLite's variable limit allows. */
  jobPeopleOfChannels(channelIds: string[]): Map<string, JobPeople> {
    const out = new Map<string, JobPeople>();
    const CHUNK = 500;
    for (let i = 0; i < channelIds.length; i += CHUNK) {
      const rows = this.db.select({ channelId: jobs.channelId, jobId: jobs.id, ownerUserId: jobs.ownerUserId, startedByUserId: jobs.startedByUserId })
        .from(jobs)
        .where(inArray(jobs.channelId, channelIds.slice(i, i + CHUNK)))
        .orderBy(asc(jobs.sortOrder), desc(jobs.createdAt))
        .all();
      // First row per channel wins, as in jobPeopleOfChannel's ORDER BY … LIMIT 1.
      for (const { channelId, ...people } of rows) if (channelId && !out.has(channelId)) out.set(channelId, people);
    }
    return out;
  }

  listActive(serverId: string): Job[] {
    // Track ALL jobs including 'completed'. Previously excluded completed jobs,
    // but that prevented the monitor from detecting activity resumption
    // (e.g., after a server reboot or when a user re-runs a completed job).
    // The monitor will transition completed→working when output is detected.
    // Archived jobs are excluded — once archived they are intentionally out of
    // the active-set conversation.
    return this.listByServer(serverId);
  }

  /**
   * Jobs across ALL servers, non-archived, non-terminal, linked to a todo —
   * the narrow candidate set for the background `backfillUntrustedJobs`
   * sweep (see server.ts and backfillUntrustedJobs.ts).
   *
   * Boot-time classification of a job about to be *restored* is handled
   * inline in server.ts's terminal-restoration loop (bounded to the small
   * set actually being restored, in order, before each job's PTY spawns) —
   * that covers the completed-but-resumable case this method used to be
   * widened for. This sweep exists for the remaining case: a legacy
   * widget-origin job that respawns mid-session outside of boot restoration
   * (e.g. a design-loop respawn that inherits `untrusted` from the
   * originating job). It's fire-and-forget and non-blocking, so it can
   * afford to just cover the active set rather than every non-archived
   * status — completed/closing jobs are excluded both because they're
   * unlikely to respawn mid-session and to keep this cheap: without a
   * status filter this query — and therefore the per-job BE lookups in
   * `backfillUntrustedJobs` — grows without bound as history accumulates,
   * re-querying the BE for jobs (mostly native, which never flip) that will
   * never respawn again. `orderBy(updatedAt desc)` + `limit(500)` cap the
   * cost further: only the most recently touched jobs are worth sweeping.
   *
   * SAFETY (load-bearing): excluding completed/closing here is only sound
   * because every widget coder job carries `terminal` in `startupTools` and so
   * is inline-classified at boot restoration (`server.ts`, before each
   * `createSession`) regardless of status — that path, not this sweep, is what
   * confines a restored/resumed legacy widget job.
   */
  listBackfillCandidatesWithTodo(): Job[] {
    const rows = this.db.select().from(jobs)
      .where(and(
        isNull(jobs.archivedAt),
        isNotNull(jobs.todoId),
        notInArray(jobs.status, [...JobService.FINISHED_STATUSES]),
      ))
      .orderBy(desc(jobs.updatedAt))
      .limit(500)
      .all();
    return rows.map(r => this.toJob(r));
  }

  /**
   * `actorUserId` is the member starting the job (null for RunHQ itself).
   * `opts.startedByWidgetUser` is a starter who is NOT a member — the widget
   * user whose ticket the job works — recorded for display only
   * (Job.startedByWidgetUser); ignored when a member starts the job.
   */
  create(input: CreateJobInput, serverId: string, actorUserId?: string | null, opts?: { startedByWidgetUser?: JobWidgetStarter | null }): Job {
    // A task a private browser job works is its member's: a job created on it would take the task (its link, its
    // branch, its context) from that job. Refused here, where every job on a task is made (POST /jobs, startCoderJob
    // and the unattended actions, the scheduler's JobCreator), so no caller can forget it. RunHQ itself (null) acts
    // on no private job.
    if (input.todoId && this.taskPrivacy) {
      const theirs = this.taskPrivacy.privateJobsOfTodo(input.todoId).filter((jobId) => !this.taskPrivacy!.canAct(actorUserId ?? null, jobId, 'act'));
      if (theirs.length > 0) throw new JobPrivacyError('A teammate’s browser job works this task, so only they can start a job on it.');
    }
    const id = ids.job();
    const now = Date.now();
    const widgetStarter = actorUserId ? null : opts?.startedByWidgetUser ?? null;

    // Snapshot the agent's current config. Three cases:
    //   1. input.agentId  → snapshot from agent_entities row (if it exists)
    //   2. input.agentConfig (no agentId) → snapshot directly from the inline
    //      config so the job is self-contained even though no agent row exists
    //   3. neither → null snapshot (degenerate; route handlers reject this)
    let configSnapshot: JobAgentConfig | null = null;
    if (input.agentId) {
      const agentRow = this.db.select().from(agentEntities)
        .where(eq(agentEntities.id, input.agentId)).get();
      if (agentRow) {
        configSnapshot = {
          systemPrompt: agentRow.systemPrompt ?? null,
          model: agentRow.model ?? null,
          character: (agentRow.character as AgentCharacter) ?? null,
          enabledTools: agentRow.enabledTools ? JSON.parse(agentRow.enabledTools) : [],
          runtime: (agentRow.runtime as AgentRuntime) ?? 'peonbot',
          config: agentRow.config ? JSON.parse(agentRow.config) : null,
        };
      }
    } else if (input.agentConfig) {
      configSnapshot = {
        systemPrompt: input.agentConfig.systemPrompt ?? null,
        model: input.agentConfig.model ?? null,
        character: (input.agentConfig.character as AgentCharacter) ?? null,
        enabledTools: input.agentConfig.enabledTools ?? [],
        runtime: input.agentConfig.runtime ?? 'peonbot',
        config: null,
      };
    }

    this.db.insert(jobs).values({
      id,
      serverId,
      projectId: input.projectId,
      agentId: input.agentId ?? null,
      todoId: input.todoId || null,
      name: input.name || null,
      status: 'idle',
      untrusted: input.untrusted ? 1 : 0,
      coderLaunchMode: input.coderLaunchMode ?? DEFAULT_CODER_LAUNCH_MODE,
      coderModel: input.coderModel || null,
      configSnapshot: configSnapshot ? JSON.stringify(configSnapshot) : null,
      ownerUserId: actorUserId ?? null,
      startedByUserId: actorUserId ?? null,
      startedByWidgetUserId: widgetStarter?.id ?? null,
      startedByWidgetUserName: widgetStarter?.name ?? null,
      origin: workOriginOf(input.origin),
      createdAt: now,
      updatedAt: now,
    }).run();

    // Create initial conversation
    this.createConversation(id);

    return this.get(id)!;
  }

  updateStatus(id: string, status: JobStatus, fields?: {
    statusSummary?: string | null;
    objective?: string | null;
    result?: string | null;
    error?: string | null;
    currentNode?: string | null;
    currentNodeType?: string | null;
    activeModality?: Modality | null;
    executionType?: ExecutionType | null;
    summary?: string | null;
    queuedAt?: number | null;
    /** Serialized QueuedStartDescriptor; null clears it. See jobs.queued_start. */
    queuedStart?: string | null;
    /** Stamps `ended_at` — a person ended the session. Only {@link finishClose} for End session passes it. */
    endedAt?: number;
  }): Job | null {
    const now = Date.now();
    const updates: Record<string, unknown> = {
      status,
      updatedAt: now,
      lastSeen: now,
    };

    const existing = this.get(id);

    // Rest-anchor (`closed_at`) is the timestamp the auto-archive timer keys
    // off. It must record when the job last came to REST from an active state —
    // covering BOTH explicit completion AND the common case of a job simply
    // going `idle` (agent finished its turn, user stopped it). The latter
    // previously never got an anchor, so such jobs could never be archived and
    // polluted the sidebar forever.
    if (status === 'completed') {
      // Stamp only when arriving from a non-resting state — the same rest→rest rule
      // the `idle` branch below applies, and for the same reason: the anchor records
      // when the job CAME to rest, not every time something re-asserts that it is.
      //
      // A rest→rest write here is not hypothetical. A GitHub follow-up reopens a
      // completed job to drive it and, when no run can be started (the server is at
      // its run cap), restores it — idle→completed with identical fields. Re-stamping
      // there pushes the archive/auto-idle timer forward every time, so a job whose
      // dispatch keeps failing can be kept "freshly completed" indefinitely by
      // nothing more than being re-probed.
      const wasResting = existing?.status === 'idle' || existing?.status === 'completed';
      if (!existing || !wasResting) updates.closedAt = now;
      console.log(`[JobService] Job ${id} → completed (was ${existing?.status}). Objective: "${existing?.objective?.slice(0, 60)}". Stack:`, new Error().stack?.split('\n').slice(1, 5).join(' | '));
    } else if (status === 'idle') {
      // Stamp only when arriving from a non-resting (active / needs_help) state.
      // Preserve the existing anchor on a rest→rest transition — notably the
      // completed→idle cleanup, whose original completion time must remain the
      // timer — and never fabricate one for a never-worked job (an idle→idle
      // monitor re-affirmation).
      const wasResting = existing?.status === 'idle' || existing?.status === 'completed';
      if (existing && !wasResting) {
        updates.closedAt = now;
      }
    }

    // A job that is being WORKED ON is not archived, whatever an earlier SWEEP
    // decided. Archiving is a judgement about a job at rest ({@link archive}
    // refuses anything else); the moment the job leaves rest that judgement is
    // stale, and leaving it standing produced the state this rule exists to
    // make impossible — a `working` job wearing an Archived badge, absent from
    // every list query while its agent was mid-turn.
    //
    // Two exclusions, both load-bearing:
    //   - `closing` is teardown, not work, and it is the status the
    //     deployed-jobs reaper drives the session through on its way to the
    //     archive it is about to write.
    //   - a MANUAL archive is not a stale judgement about rest, it is a person
    //     saying they do not want this job in their list. Only a sweep's
    //     verdict yields to the work resuming; the user's stands until they
    //     take it back. (A legacy row with no reason recorded predates manual
    //     archiving entirely, so it is a sweep's.)
    //
    // This is also a way back from the archive — the one Resume takes on an
    // archived job — so it records itself the way {@link unarchive} does: a
    // sweep whose cause predates this moment has been overruled and may not
    // re-fire. Without the stamp the reaper took the terminal the user had
    // just worked in back down ten minutes after the round ended, because the
    // deployment it judges was still the old one. The invariant: whenever
    // `archived_at` goes null, `unarchived_at` records when.
    const archivedByUser = existing?.archiveReason?.kind === 'manual';
    if (existing?.archivedAt != null && !archivedByUser && status !== 'closing' && !JobService.ARCHIVABLE_STATUSES.includes(status)) {
      updates.archivedAt = null;
      updates.archiveReason = null;
      updates.unarchivedAt = now;
    }

    // A person ending the session is a standing "stop" — until the job is worked
    // again. Only real work voids it: the completed → idle cleanup and any other
    // rest → rest write are not anyone starting the session back up. A person
    // messaging the job, resuming it or pressing a follow-up button all reach
    // `working` this way; the automatic follow-ups never get that far on an ended
    // job, because they refuse it before reopening (githubJobFollowup).
    if (existing?.endedAt != null && JobService.WORKING_STATUSES.includes(status)) {
      updates.endedAt = null;
    }

    if (fields) {
      if (fields.endedAt !== undefined) updates.endedAt = fields.endedAt;
      if (fields.statusSummary !== undefined) updates.statusSummary = fields.statusSummary;
      if (fields.objective !== undefined) updates.objective = fields.objective;
      if (fields.result !== undefined) updates.result = fields.result;
      if (fields.error !== undefined) updates.error = fields.error;
      if (fields.currentNode !== undefined) updates.currentNode = fields.currentNode;
      if (fields.currentNodeType !== undefined) updates.currentNodeType = fields.currentNodeType;
      if (fields.activeModality !== undefined) updates.activeModality = fields.activeModality;
      if (fields.executionType !== undefined) updates.executionType = fields.executionType;
      if (fields.summary !== undefined) updates.summary = fields.summary;
      if (fields.queuedAt !== undefined) updates.queuedAt = fields.queuedAt;
      if (fields.queuedStart !== undefined) updates.queuedStart = fields.queuedStart;
    }

    this.db.update(jobs).set(updates).where(eq(jobs.id, id)).run();
    return this.get(id);
  }

  /**
   * Drop a job's user-facing warning, leaving its lifecycle untouched.
   *
   * Deliberately NOT `updateStatus(id, job.status, { error: null })`: that
   * re-asserts the status, re-runs the rest-anchor rules and bumps `lastSeen`,
   * none of which a "this warning no longer applies" write has any business
   * doing. The only warning written today is the PR-open failure stamped by the
   * ready-for-review route, and the fact that retires it — a pull request now
   * exists for the branch — says nothing about where the job is in its life.
   *
   * Returns the updated job, or null when there was nothing to clear (so the
   * caller can skip a pointless `job:change` broadcast).
   */
  clearError(id: string): Job | null {
    const existing = this.get(id);
    if (!existing || existing.error == null) return null;
    this.db.update(jobs).set({ error: null, updatedAt: Date.now() }).where(eq(jobs.id, id)).run();
    return this.get(id);
  }

  /**
   * The raw serialized start descriptor held for a `queued` job, or null.
   *
   * Deliberately NOT surfaced on the `Job` protocol type: it is internal
   * admission-queue bookkeeping (it can carry a resolved shell command), and no
   * client has any use for it.
   */
  getQueuedStart(id: string): string | null {
    const row = this.db.select({ queuedStart: jobs.queuedStart })
      .from(jobs).where(eq(jobs.id, id)).get();
    return row?.queuedStart ?? null;
  }

  /**
   * Ending a job's session is not the task losing its job: the row,
   * transcript, worktree and branch all survive, and the task's link to them
   * is how the work is continued later. Only {@link delete} unlinks the task.
   */
  close(id: string): Job | null {
    return this.updateStatus(id, 'completed');
  }

  /**
   * Atomic state transition for the close path. Moves a live job into
   * 'closing' so concurrent close requests can't both run teardown.
   *
   * Returns the updated job only if the caller won the transition (i.e.,
   * the job was previously idle/working/running/queued/needs_help). Returns
   * null if the job is missing or already closing/completed.
   *
   * `fromCompleted` also accepts a `completed` job. That is a person's End
   * session: `completed` usually means the agent finished its ROUND (ready for
   * review) while its coder still sits at its prompt, and the person ending it
   * is exactly what should tear that down. The internal reclaim path leaves it
   * off — it tears a completed job down in place without touching its status.
   */
  startClose(id: string, opts?: { fromCompleted?: boolean }): Job | null {
    const now = Date.now();
    // Whitelist statuses we can transition from. Anything else (closing,
    // completed, paused) means another caller is handling it or there is
    // nothing to close. SQLite UPDATE…WHERE is atomic, so two concurrent
    // calls cannot both succeed.
    //
    // `queued` is closeable: a job held at the admission door is still the
    // user's to end. Its queue anchor and start descriptor go in the SAME
    // write, so neither the release loop nor boot recovery can start it after.
    const closeable: Array<JobRow['status']> = ['idle', 'working', 'running', 'queued', 'needs_help'];
    if (opts?.fromCompleted) closeable.push('completed');
    const result = this.db.update(jobs)
      .set({ status: 'closing', updatedAt: now, lastSeen: now, queuedAt: null, queuedStart: null })
      .where(and(eq(jobs.id, id), inArray(jobs.status, closeable)))
      .run();

    if (result.changes === 0) return null;
    return this.get(id);
  }

  /**
   * Complete a close. Sets 'closing' → 'completed'. Idempotent: if the job
   * is already completed, returns the current row unchanged.
   *
   * `endedByPerson` records, in the same write, that a person ended the
   * session (`ended_at`) — End session. The automatic closes (the deployed-jobs
   * reaper, crash recovery) leave it unset: nobody told the job to stop.
   */
  finishClose(id: string, statusSummary?: string | null, opts?: { endedByPerson?: boolean }): Job | null {
    const job = this.get(id);
    if (!job) return null;
    if (job.status === 'completed') return job;

    return this.updateStatus(id, 'completed', {
      ...(statusSummary !== undefined ? { statusSummary } : {}),
      ...(opts?.endedByPerson ? { endedAt: Date.now() } : {}),
    });
  }

  /** Statuses that mean the job is being worked — the ones that void `ended_at`. */
  private static readonly WORKING_STATUSES: Array<JobStatus> = ['working', 'running', 'queued', 'needs_help'];

  /** List jobs by status for startup recovery. */
  listByStatus(serverId: string, status: JobStatus): Job[] {
    const rows = this.db.select().from(jobs)
      .where(and(eq(jobs.serverId, serverId), eq(jobs.status, status)))
      .orderBy(asc(jobs.sortOrder), desc(jobs.createdAt))
      .all();
    return rows.map(r => this.toJob(r));
  }

  /** How long a finished round keeps its `completed` badge before boot rests it to `idle`. */
  static readonly COMPLETED_EXPIRY_MS = 24 * 60 * 60 * 1000;

  /**
   * Boot cleanup: a round the agent finished more than a day ago rests to
   * `idle`. A session a PERSON ended (`ended_at`) is not a finished round — it
   * is a standing "stop", so it stays `completed`; resting it to `idle` is what
   * brought ended jobs back as live sessions after every restart.
   * Returns how many jobs were rested.
   */
  settleStaleCompleted(serverId: string, now: number = Date.now()): number {
    const stale = this.db.select({ id: jobs.id }).from(jobs)
      .where(and(
        eq(jobs.serverId, serverId),
        this.archiveFilter(false),
        eq(jobs.status, 'completed'),
        isNull(jobs.endedAt),
        lt(jobs.closedAt, now - JobService.COMPLETED_EXPIRY_MS),
      ))
      .all();
    for (const { id } of stale) this.updateStatus(id, 'idle');
    return stale.length;
  }

  delete(id: string): boolean {
    const existing = this.get(id);
    console.log(`[JobService] DELETING job ${id} (was ${existing?.status}). Objective: "${existing?.objective?.slice(0, 60)}". Stack:`, new Error().stack?.split('\n').slice(1, 5).join(' | '));
    this.unassignTodo(id);
    // Cascade: delete conversations, messages, compression state
    const convs = this.db.select().from(jobConversations)
      .where(eq(jobConversations.jobId, id)).all();
    for (const conv of convs) {
      this.db.delete(jobMessages).where(eq(jobMessages.conversationId, conv.id)).run();
    }
    this.db.delete(jobConversations).where(eq(jobConversations.jobId, id)).run();
    this.db.delete(jobCompressionState).where(eq(jobCompressionState.jobId, id)).run();
    const result = this.db.delete(jobs).where(eq(jobs.id, id)).run();
    return result.changes > 0;
  }

  /**
   * Statuses from which auto-archive may fire. Both `completed` (the agent
   * just finished) and `idle` (the existing 24h `completed → idle` cleanup
   * already ran) are valid: in either case the job is at rest and was last
   * touched by the agent's own close, not a user re-engaging. `working`,
   * `running`, `needs_help`, `paused`, and `closing` are excluded so a user
   * who reopens a job between candidate selection and archive write blocks
   * the archive (race guard).
   */
  private static readonly ARCHIVABLE_STATUSES: Array<JobStatus> = ['completed', 'idle'];

  /**
   * Soft-archive a job AUTOMATICALLY. Idempotent and race-safe: the UPDATE only
   * writes when `archived_at IS NULL`, the job is in an archivable status, AND
   * the job is not pinned. Every automatic close funnels through here, so the
   * pin check in the WHERE is what makes a pin placed between candidate
   * selection and the archive write still win. Returns `true` only when this
   * call performed the write.
   *
   * `reason` is REQUIRED, and that is the point: archiving happens to a user's
   * job while they are not looking, so an archive that cannot say what did it
   * is a job that vanished for no stated reason. Making it an argument means a
   * new sweep cannot be added without naming itself. It is stored verbatim and
   * comes back on the job as `archiveReason`.
   *
   * A user archiving their own job goes through {@link archiveByUser} instead —
   * the guards here exist to keep AUTOMATIC removal off a job someone is still
   * using, and have no business overruling an explicit instruction.
   *
   * `causeAt` is WHEN the thing the sweep is acting on happened: the deploy
   * that promoted the task, or the deployment the reaper's threshold is
   * measured from. It defaults to `now` — right for a sweep reacting to an
   * event it is part of — and the write refuses a cause older than the job's
   * last {@link unarchive}. Someone who brought a job back after that cause
   * already overruled it; without this the reaper re-applied the same verdict
   * ten minutes after every Unarchive click, because the condition it checks
   * (task deployed longer than the threshold) never stops being true.
   */
  archive(jobId: string, reason: AutomaticJobArchiveReason, now: number = Date.now(), causeAt: number = now): boolean {
    const result = this.db.update(jobs)
      .set({ archivedAt: now, archiveReason: JSON.stringify(reason), updatedAt: now })
      .where(and(
        eq(jobs.id, jobId),
        isNull(jobs.archivedAt),
        isNull(jobs.pinnedAt),
        isNull(jobs.keptAt),
        inArray(jobs.status, JobService.ARCHIVABLE_STATUSES),
        or(isNull(jobs.unarchivedAt), lt(jobs.unarchivedAt, causeAt)),
      ))
      .run();
    return result.changes > 0;
  }


  /**
   * Archive a job because a user said so, from the job's own menu.
   *
   * Unlike {@link archive} this is not status-gated and not pin-gated: both of
   * those guards protect a user from having a job taken away automatically, and
   * a pin is the same user's earlier instruction about AUTOMATIC removal — see
   * `setPinned`, where explicit user actions are already documented as exempt.
   * The one guard kept is `archived_at IS NULL`, so a double-click (or a retry
   * of the same request) cannot restamp an archive and lose the original
   * reason. Returns `true` only when this call performed the write.
   *
   * Ends any keep from an earlier {@link unarchiveByUser}: the person has now
   * said the opposite, so once the job comes back by some other route
   * (its task going back to work) automatic archives apply to it again.
   */
  archiveByUser(jobId: string, userId: string | null, now: number = Date.now()): boolean {
    const reason: JobArchiveReason = { kind: 'manual', userId: userId ?? null };
    const result = this.db.update(jobs)
      .set({ archivedAt: now, archiveReason: JSON.stringify(reason), keptAt: null, updatedAt: now })
      .where(and(
        eq(jobs.id, jobId),
        isNull(jobs.archivedAt),
      ))
      .run();
    return result.changes > 0;
  }

  /**
   * Bring an archived job back into the active list. The inverse of
   * {@link archive}, and the reason it exists: `archived_at` used to be a
   * one-way flag, so a job archived because its task shipped stayed hidden for
   * good — including when that task was reopened and the very same job became
   * the live work item again (see `activeTaskJobRestore`).
   *
   * Deliberately NOT status-gated the way `archive()` is. Archiving is a
   * judgement about a job at rest and must refuse a job that is no longer at
   * rest; UNarchiving only undoes that judgement, and the reasons to undo it
   * (its task is being worked on again) say nothing about the job's own status
   * — the archived job of a reopened task is typically still `completed` until
   * someone presses Resume.
   *
   * Idempotent: the UPDATE only writes when the row is actually archived, so a
   * caller can reconcile blindly. Returns `true` only when this call performed
   * the write, so the caller can skip a pointless `job:change` broadcast.
   *
   * Stamps `unarchived_at`, the record that this archive was overruled. Every
   * automatic archive checks its cause against it ({@link archive}) and the
   * deployed-jobs reaper skips a job un-archived after the deployment it is
   * judging ({@link findDeployedCloseCandidates}), so bringing a job back
   * holds until something NEW happens to its task — not merely until the next
   * ten-minute tick re-reads a condition that was already true.
   */
  unarchive(jobId: string, now: number = Date.now()): boolean {
    const result = this.db.update(jobs)
      .set({ archivedAt: null, archiveReason: null, unarchivedAt: now, updatedAt: now })
      .where(and(
        eq(jobs.id, jobId),
        isNotNull(jobs.archivedAt),
      ))
      .run();
    return result.changes > 0;
  }

  /**
   * Bring an archived job back because a PERSON said so, from the job's own
   * menu. Everything {@link unarchive} does, plus `kept_at`: the job is then
   * exempt from automatic archives (`isJobKeptFromAutomaticArchive`) until
   * a person archives it again.
   *
   * `unarchived_at` alone is not that. It refuses an automatic cause that
   * PREDATES the un-archive, which stops the reaper re-judging the same
   * deployment, but the next deploy of the job's own branch is a newer cause
   * and archived the job straight back — 13 minutes after the click.
   * Someone who took a job out of the archive wants it in their list; a sweep
   * has no newer information about that than they do.
   *
   * The system-driven un-archives (the task going back to work, a coder
   * dispatched into the job) stay on {@link unarchive}: they are not anyone's
   * instruction, and a job they restore archives normally once it ships again.
   */
  unarchiveByUser(jobId: string, now: number = Date.now()): boolean {
    const result = this.db.update(jobs)
      .set({ archivedAt: null, archiveReason: null, unarchivedAt: now, keptAt: now, updatedAt: now })
      .where(and(
        eq(jobs.id, jobId),
        isNotNull(jobs.archivedAt),
      ))
      .run();
    return result.changes > 0;
  }

  /**
   * The outstanding "this job's resumed round demoted its shipped ticket"
   * marker, or null when there is none — which is the case for almost every
   * job almost always. See `services/resumedRoundTicketSync.ts` for what it is
   * for and when it is cleared.
   *
   * Deliberately NOT part of the `Job` wire type: it is server bookkeeping, no
   * client reads it, and putting it on every job payload would invite one to.
   */
  getReopenedFrom(jobId: string): ShippedReopenMarker | null {
    const row = this.db.select({ reopenedFrom: jobs.reopenedFrom }).from(jobs).where(eq(jobs.id, jobId)).get();
    return parseShippedReopenMarker(row?.reopenedFrom);
  }

  /** Write (or clear, with null) this job's reopen marker. */
  setReopenedFrom(jobId: string, marker: ShippedReopenMarker | null, now: number = Date.now()): void {
    this.db.update(jobs)
      .set({ reopenedFrom: marker ? JSON.stringify(marker) : null, updatedAt: now })
      .where(eq(jobs.id, jobId))
      .run();
  }

  /**
   * Pin or unpin a job. A pinned job is exempt from every automatic removal
   * ({@link archive} refuses it and {@link findDeployedCloseCandidates} never
   * selects it); explicit user actions are unaffected. Pinning an already
   * pinned job preserves the original `pinned_at`. Returns the refreshed job,
   * or null when it doesn't exist.
   */
  /** Record the commit the coder just declared ready (see {@link Job.readyHeadSha}). */
  recordReadyHead(jobId: string, headSha: string, now: number = Date.now()): Job | null {
    this.db.update(jobs).set({ readyHeadSha: headSha, updatedAt: now }).where(eq(jobs.id, jobId)).run();
    return this.get(jobId);
  }

  setPinned(jobId: string, pinned: boolean, now: number = Date.now()): Job | null {
    if (pinned) {
      this.db.update(jobs)
        .set({ pinnedAt: now, updatedAt: now })
        .where(and(eq(jobs.id, jobId), isNull(jobs.pinnedAt)))
        .run();
    } else {
      this.db.update(jobs)
        .set({ pinnedAt: null, updatedAt: now })
        .where(and(eq(jobs.id, jobId), isNotNull(jobs.pinnedAt)))
        .run();
    }
    return this.get(jobId);
  }

  /**
   * Find at-rest jobs whose parent task may be an auto-close-deployed candidate.
   *
   * The policy is project-wide, so selection is scoped by `jobs.project_id`.
   * Returns jobs that:
   *   - belong to the project,
   *   - have an execution-state row for their parent todo (INNER JOIN) — we need
   *     the `canonical_task_id` to confirm the task is *currently* deployed on
   *     BE, and orphaned jobs (no execution state) can't be gated, so they're
   *     out of scope,
   *   - are unarchived, unpinned, and at rest (`completed` or `idle`) — never
   *     touch an actively `working`/`running` session, and never touch a job
   *     the user pinned (the reaper tears down the live session BEFORE it
   *     archives, so the pin has to be honoured at selection, not just in
   *     `archive()`),
   *   - have an age anchor at or before `deployedBefore`. The anchor is the
   *     task's `deployed_at` when known (stamped by the deploy pipeline), else
   *     the job's `closed_at` (a safe approximation for tasks deployed before
   *     the `deployed_at` column existed),
   *   - were not un-archived at or after that anchor. An un-archive is a
   *     verdict on the deployment the rule is judging, and the rule does not
   *     get to re-fire for it; a task reopened and shipped again carries a
   *     newer anchor (`deployed_at` clears on leaving a deployed status and
   *     restamps on the next deploy), and THAT deployment is fair game. Like
   *     the pin, this has to hold at selection, because the reaper tears the
   *     live session down before it archives.
   *
   * Ordered by oldest anchor first so a per-tick `LIMIT` drains the
   * longest-deployed candidates. The reaper still confirms deployment against BE
   * before acting — this is coarse pre-filtering, not the authoritative gate.
   */
  findDeployedCloseCandidates(input: {
    projectId: string;
    deployedBefore: number;
    limit: number;
  }): Array<{ jobId: string; canonicalTaskId: string; deployedAt: number | null; closedAt: number | null }> {
    // COALESCE(deployed_at, closed_at) is the age anchor; require it be known
    // and at/older than the threshold.
    const anchor = sql<number>`COALESCE(${canonicalTaskExecutionStates.deployedAt}, ${jobs.closedAt})`;
    const rows = this.db
      .select({
        jobId: jobs.id,
        canonicalTaskId: canonicalTaskExecutionStates.canonicalTaskId,
        deployedAt: canonicalTaskExecutionStates.deployedAt,
        closedAt: jobs.closedAt,
      })
      .from(jobs)
      .innerJoin(canonicalTaskExecutionStates, eq(canonicalTaskExecutionStates.todoId, jobs.todoId))
      .where(and(
        eq(jobs.projectId, input.projectId),
        isNull(jobs.archivedAt),
        isNull(jobs.pinnedAt),
        isNull(jobs.keptAt),
        inArray(jobs.status, JobService.ARCHIVABLE_STATUSES),
        // A NULL anchor (no deployed_at and no closed_at) fails `<=` in SQL, so
        // rows with no age anchor are naturally excluded.
        lte(anchor, input.deployedBefore),
        or(isNull(jobs.unarchivedAt), lt(jobs.unarchivedAt, anchor)),
      ))
      .orderBy(asc(anchor))
      .limit(input.limit)
      .all();
    return rows.map(r => ({
      jobId: r.jobId,
      canonicalTaskId: r.canonicalTaskId,
      deployedAt: r.deployedAt ?? null,
      closedAt: r.closedAt ?? null,
    }));
  }

  /** Unlink any task from this (deleted) job, preserving the task's status. */
  private unassignTodo(jobId: string): void {
    this.db.update(canonicalTaskExecutionStates).set({
      assignedAgentId: null,
      jobId: null,
      updatedAt: Date.now(),
    }).where(eq(canonicalTaskExecutionStates.jobId, jobId)).run();
  }

  rename(id: string, name: string): Job | null {
    this.db.update(jobs).set({
      name,
      updatedAt: Date.now(),
    }).where(eq(jobs.id, id)).run();
    return this.get(id);
  }

  /**
   * Persist a display order: sortOrder = position in `jobIds`. One
   * transaction — a drop is one change, not N of them — and only the rows
   * whose position moved are written, so a reorder neither costs a commit
   * per job nor stamps `updatedAt` on jobs that did not change (that column
   * orders "most recently active" lists).
   */
  reorder(jobIds: string[]): void {
    const now = Date.now();
    this.db.transaction((tx) => {
      for (let i = 0; i < jobIds.length; i++) {
        tx.update(jobs).set({ sortOrder: i, updatedAt: now })
          .where(and(eq(jobs.id, jobIds[i]), ne(jobs.sortOrder, i))).run();
      }
    });
  }

  setChannelId(id: string, channelId: string): Job | null {
    this.db.update(jobs).set({
      channelId,
      updatedAt: Date.now(),
    }).where(eq(jobs.id, id)).run();
    return this.get(id);
  }

  /** Reassign the job's owner (the user it's grouped under). Null = unassigned/System. */
  setOwner(id: string, ownerUserId: string | null): Job | null {
    this.db.update(jobs).set({
      ownerUserId,
      updatedAt: Date.now(),
    }).where(eq(jobs.id, id)).run();
    return this.get(id);
  }

  /**
   * Flip the sandbox-confinement flag. Used by the startup backfill
   * (`backfillUntrustedJobs`) to mark pre-existing widget-origin jobs as
   * untrusted, and by job-creation paths that already know the source.
   * Callers are expected to only ever flip 0→1 (never downgrade a job that
   * was already confined) — this method itself is a plain setter and does
   * not enforce that invariant.
   */
  /**
   * Where the job's coder runs from now on — Chat (a stream-json process the
   * chat owns) or the terminal (a TUI in the job's PTY). Chat from creation,
   * terminal only for a launch that types its coder into a PTY, moved back to
   * chat by a Run once the terminal has let go;
   * the conversation itself is the same either way (pinned session id).
   */
  setCoderLaunchMode(id: string, mode: 'chat' | 'terminal'): Job | null {
    this.db.update(jobs).set({ coderLaunchMode: mode, updatedAt: Date.now() }).where(eq(jobs.id, id)).run();
    return this.get(id);
  }

  /**
   * Forget the model its starter picked: it named a model of the coder the job
   * ran then, and means nothing to another (a switch to Codex must not hand
   * `claude --model opus` on, or Codex a Claude model).
   */
  clearCoderModel(id: string): void {
    this.db.update(jobs).set({ coderModel: null, updatedAt: Date.now() }).where(eq(jobs.id, id)).run();
  }

  setUntrusted(id: string, untrusted: boolean): Job | null {
    this.db.update(jobs).set({
      untrusted: untrusted ? 1 : 0,
      updatedAt: Date.now(),
    }).where(eq(jobs.id, id)).run();
    return this.get(id);
  }

  // =========================================================================
  // Git Branch / Worktree
  // =========================================================================

  /**
   * Point the job at its worktree branch, or clear both with nulls — which is
   * what every un-provisioning path does (worktree deleted, bulk cleanup). The
   * nulls are in the signature because callers were reaching them through
   * `null as any` casts regardless.
   */
  /**
   * A private browser job's tree is its working tree for good: nothing re-points it at a
   * shared worktree (a workflow's Worktree node, a task's "run on an isolated branch"), where another job could plant
   * what it runs. Set by the server to the isolation policy's registry.
   */
  private worktreePin: ((jobId: string) => string | null) | null = null;

  setWorktreePin(pin: ((jobId: string) => string | null) | null): void {
    this.worktreePin = pin;
  }

  /**
   * The branches of private browser jobs (services/privacy/JobPrivacy.ts): `owners` names every private job that ever held
   * a branch, and `record` keeps one a private job takes. No other job is ever pointed at such a branch (its worktree
   * would hold the private job's commits). Set by the server; absent, nothing is private.
   */
  private branchPrivacy: { owners(branch: string): string[]; record(jobId: string, branch: string): void } | null = null;
  /** Which private jobs work a task, and who may act on them (services/privacy/JobPrivacy.ts). Set once at boot. */
  private taskPrivacy: { privateJobsOfTodo(todoId: string): string[]; canAct(userId: string | null | undefined, jobId: string, attempt?: JobActAttempt): boolean } | null = null;

  setTaskPrivacy(privacy: { privateJobsOfTodo(todoId: string): string[]; canAct(userId: string | null | undefined, jobId: string, attempt?: JobActAttempt): boolean } | null): void {
    this.taskPrivacy = privacy;
  }

  setBranchPrivacy(privacy: { owners(branch: string): string[]; record(jobId: string, branch: string): void } | null): void {
    this.branchPrivacy = privacy;
  }

  setGitBranch(id: string, branch: string | null, worktreePath?: string | null): Job | null {
    const pinned = this.worktreePin?.(id) ?? null;
    if (pinned && (worktreePath || null) !== pinned) {
      console.warn(`[JobService] job ${id} is a private browser job working in ${pinned}; not moving it to ${worktreePath ?? 'no worktree'}`);
      return this.get(id);
    }
    if (branch && this.branchPrivacy) {
      const owners = this.branchPrivacy.owners(branch);
      if (owners.some((owner) => owner !== id)) {
        console.warn(`[JobService] branch ${branch} belongs to a private browser job; not pointing job ${id} at it`);
        return this.get(id);
      }
      this.branchPrivacy.record(id, branch);
    }
    this.db.update(jobs).set({
      gitBranch: branch,
      gitWorktreePath: worktreePath || null,
      updatedAt: Date.now(),
    }).where(eq(jobs.id, id)).run();
    return this.get(id);
  }

  setPreview(id: string, url: string, port?: number): Job | null {
    this.db.update(jobs).set({
      previewUrl: url,
      previewPort: port || null,
      updatedAt: Date.now(),
    }).where(eq(jobs.id, id)).run();
    return this.get(id);
  }

  /**
   * Clear `previewPort` and `previewUrl` on all rows for this server.
   *
   * Used on workspace boot: PreviewManager's in-memory allocation map starts
   * empty, so the DB column is stale until a job re-allocates. Without this,
   * the port→projectId resolver would return projectIds for ports that no
   * process is actually bound to. Returns the number of rows updated.
   */
  clearPreviewPortsForServer(serverId: string): number {
    const result = this.db.update(jobs).set({
      previewPort: null,
      previewUrl: null,
      updatedAt: Date.now(),
    }).where(eq(jobs.serverId, serverId)).run();
    return result.changes;
  }

  // =========================================================================
  // Conversations
  // =========================================================================

  createConversation(jobId: string, title?: string): JobConversation {
    const id = ids.jobConv();
    const now = Date.now();
    this.db.insert(jobConversations).values({
      id,
      jobId,
      title: title || null,
      createdAt: now,
    }).run();
    return { id, jobId, title: title || null, createdAt: now };
  }

  getConversations(jobId: string): JobConversation[] {
    return this.db.select().from(jobConversations)
      .where(eq(jobConversations.jobId, jobId))
      .orderBy(jobConversations.createdAt)
      .all()
      .map(r => ({
        id: r.id,
        jobId: r.jobId,
        title: r.title ?? null,
        createdAt: r.createdAt,
      }));
  }

  /** The job a job conversation (`job_conversations`) belongs to, if it exists. */
  jobOfConversation(conversationId: string): string | null {
    return this.db.select({ jobId: jobConversations.jobId }).from(jobConversations).where(eq(jobConversations.id, conversationId)).get()?.jobId ?? null;
  }

  getLatestConversation(jobId: string): JobConversation | null {
    const convs = this.getConversations(jobId);
    return convs.length > 0 ? convs[convs.length - 1] : null;
  }

  // =========================================================================
  // Messages
  // =========================================================================

  getMessages(conversationId: string): JobMessage[] {
    return this.db.select().from(jobMessages)
      .where(eq(jobMessages.conversationId, conversationId))
      .orderBy(jobMessages.createdAt)
      .all()
      .map(r => ({
        id: r.id,
        conversationId: r.conversationId,
        role: r.role as 'user' | 'assistant' | 'system',
        content: r.content,
        metadata: r.metadata ? JSON.parse(r.metadata) : null,
        createdAt: r.createdAt,
      }));
  }

  getMessageCount(conversationId: string): number {
    return this.db.select().from(jobMessages)
      .where(eq(jobMessages.conversationId, conversationId))
      .all().length;
  }

  // =========================================================================
  // Compression State
  // =========================================================================

  getCompressionState(jobId: string): JobCompressionStateRow | null {
    return this.db.select().from(jobCompressionState)
      .where(eq(jobCompressionState.jobId, jobId)).get() ?? null;
  }

  updateCompressionState(jobId: string, state: {
    lastSummarizedIndex: number;
    lastMaskingMessageCount: number;
    totalCompressions: number;
  }): void {
    const existing = this.getCompressionState(jobId);
    if (existing) {
      this.db.update(jobCompressionState).set(state)
        .where(eq(jobCompressionState.jobId, jobId)).run();
    } else {
      this.db.insert(jobCompressionState).values({
        jobId,
        ...state,
      }).run();
    }
  }

  // =========================================================================
  // OpenClaw runtime
  // =========================================================================

  setOpenclawProcess(id: string, port: number, pid: number): Job | null {
    this.db.update(jobs).set({
      openclawPort: port,
      openclawPid: pid,
      updatedAt: Date.now(),
    }).where(eq(jobs.id, id)).run();
    return this.get(id);
  }

  clearOpenclawProcess(id: string): Job | null {
    this.db.update(jobs).set({
      openclawPort: null,
      openclawPid: null,
      updatedAt: Date.now(),
    }).where(eq(jobs.id, id)).run();
    return this.get(id);
  }

  touchLastSeen(id: string): void {
    this.db.update(jobs).set({
      lastSeen: Date.now(),
      updatedAt: Date.now(),
    }).where(eq(jobs.id, id)).run();
  }
}
