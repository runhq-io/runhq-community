/**
 * githubJobFollowup — the one place that drives a coder job to carry out a
 * GitHub follow-up (fix AI-audit findings, resolve merge conflicts). Both the
 * manual buttons (the audit-fix / resolve-conflicts HTTP routes) and the
 * automatic behaviors (AutoGithubFollowupService) go through here, so the two
 * can never drift: resolve a reusable coder job → reopen it → inject the work
 * order into its channel → drive its coder.
 *
 * What is GitHub-specific lives here: resolving which job carries a branch's
 * follow-up, the work-order text, the audit badge and the activity log. The
 * "reopen → record the message → drive the coder" tail is not GitHub-specific
 * at all and lives in {@link driveJobMessage}, which the chat assistant's
 * `send_job_message` drives too. The base-sync route keeps its own copy of the
 * resolution — it is keyed on a base branch with different rules — but shares
 * that same tail.
 */
import type { Job, JobStatus, PrAudit, PrAuditAutoFixStop } from '@runhq/server-protocol';
import { buildAuditFixInstruction } from './auditFixInstruction.js';
import { buildResolveConflictsInstruction } from './resolveConflictsInstruction.js';
import type { CoderFollowupTriggerRouter, CoderFollowupWorkflowSvc } from './driveCoderFollowup.js';
import { driveJobMessage, type JobMessageDispatch } from '../coder/driveJobMessage.js';
import type { JobActGuard } from '../privacy/JobPrivacy.js';

/** The slice of JobService a follow-up needs to resolve + reopen a coder job. */
export interface FollowupJobService {
  get(id: string): Job | null;
  getByGitBranch(serverId: string, branch: string): Job | null;
  listByTodoId(todoId: string, options?: { includeArchived?: boolean }): Job[];
  /** Reopens a job to 'idle' — and puts it back to whatever it was if no run starts. */
  updateStatus(id: string, status: JobStatus, fields?: { statusSummary?: string | null; result?: string | null; error?: string | null }): Job | null;
  /** Unhides a job a follow-up actually drove: a coder is running in it again. */
  unarchive(jobId: string): boolean;
}

/** The slice of ChannelService a follow-up needs to record its work order. The
 *  return values are only forwarded to the (loosely-typed) event bus. */
export interface FollowupChannelService {
  addConversationMessage(channelId: string, role: 'user', content: string, metadata?: Record<string, unknown>): unknown;
  addChatMessage(channelId: string, userId: string, userName: string, content: string): unknown;
}

/** Minimal event emitter — optional, mirrors the routes' `eventBus?.emit(...)`. */
export interface FollowupEventBus {
  emit(event: string, ...args: unknown[]): unknown;
}

/** `followup:stopped` — an auto loop handed a job's branch back to a person. */
export interface FollowupStoppedPayload {
  projectId: string;
  branch: string;
  kind: FollowupActivityEvent['kind'];
  reason: NonNullable<FollowupActivityEvent['reason']>;
}

export interface FollowupTodoService {
  getTodoIdByBranch(serverId: string, branch: string): string | null;
}

export interface GithubFollowupDeps {
  serverId: string;
  /** Who may act on which job (services/privacy/JobPrivacy.ts); RunHQ's own (`auto`) follow-ups reach no private job. */
  privacy: JobActGuard;
  jobService: FollowupJobService;
  channelService: FollowupChannelService;
  todoService?: FollowupTodoService | null;
  eventBus?: FollowupEventBus | null;
  triggerRouter: CoderFollowupTriggerRouter;
  workflowSvc?: CoderFollowupWorkflowSvc;
  /** Records each dispatched follow-up in the ticket ACTIVITY log (best-effort). */
  activityRecorder?: FollowupActivityRecorder | null;
  /**
   * Why the job's coder is mid-turn right now, or null (services/jobCoderTurn.ts).
   * Lets a coder the monitor classified `needs_help` while it sits at its prompt
   * after declaring its work ready count as at rest ({@link isJobAtRestForFollowup}).
   */
  coderMidTurn?: ((jobId: string) => string | null) | null;
}

/** Who the injected work order is attributed to (system actors for the auto path). */
export interface FollowupSender {
  senderId: string;
  senderName: string;
}

/** Whether a follow-up was started by a human (a button) or a project auto-behavior. */
export type FollowupTrigger = 'manual' | 'auto';

/**
 * A dispatched GitHub follow-up worth a ticket ACTIVITY-log entry. Emitted from
 * the shared dispatch core so the manual routes and the automatic service log
 * identically and can't disagree on manual-vs-auto. Only emitted once a coder
 * run has actually been driven — a follow-up that never started (capacity, not a
 * coder graph) records nothing, matching `markFixing` and the auto round guards.
 */
export interface FollowupActivityEvent {
  /** The workspace-local todo id the follow-up acts on. */
  todoId: string;
  /**
   * `base_sync`: reconciling the local base branch after a merge it couldn't take.
   * `merge`: the auto-merge behavior merging (or giving up on) the ticket's PR —
   * not a coder dispatch, but the same ticket log and the same started/stopped voice.
   */
  kind: 'audit_fix' | 'resolve_conflicts' | 'base_sync' | 'merge';
  trigger: FollowupTrigger;
  /**
   * Which side of the follow-up this row records. 'started' (the default) is a
   * dispatch onto the coder — the historical behaviour. 'stopped' is the AUTO loop
   * giving UP for a user-actionable reason and handing the ticket back for manual
   * review, so the user isn't left watching the loop go silently quiet.
   */
  phase?: 'started' | 'stopped';
  /**
   * Why the auto loop stopped (phase === 'stopped' only). `merge_refused`: GitHub
   * kept declining the auto-merge (see `detail`); `conflicts`: auto-merge is held
   * by conflicts with base and nothing is set to resolve them.
   */
  reason?: 'round_cap' | 'no_changes' | 'merge_refused' | 'conflicts' | 'session_ended';
  /** GitHub's refusal, already worded for a person (`merge_refused` only). */
  detail?: string | null;
  sender: FollowupSender;
  prNumber?: number | null;
  branch?: string | null;
  baseBranch?: string | null;
  /** Audit findings handed to the coder ('started'), or still needing manual
   *  attention when the loop gave up ('stopped'). Audit-fix only. */
  issueCount?: number;
}

/** Writes {@link FollowupActivityEvent}s to the ticket log. Implementations are
 *  best-effort — a logging failure must never block the fix it describes. */
export interface FollowupActivityRecorder {
  record(event: FollowupActivityEvent): Promise<void>;
}

/** Outcome of resolving a reusable coder job for a branch. */
export type FollowupJobResolution =
  | { kind: 'job'; job: Job & { channelId: string } }
  | { kind: 'needsAgent'; todoId: string }
  | { kind: 'none' };

/**
 * Resolve the coder job to drive a follow-up for `branch`. Prefers the CURRENT
 * job on the branch (`getByGitBranch` → the one holding the live worktree /
 * coder session), then an explicit `fallbackJobId` (e.g. the job an audit was
 * recorded against — which may be older/archived), then any job on the branch's
 * task (catches a freshly-assigned agent). When nothing is reusable but the
 * branch maps to a task, returns `needsAgent` so the caller can point the user
 * at the assign-agent flow. Mirrors the resolution the two routes used inline.
 */
export function resolveFollowupJob(
  deps: GithubFollowupDeps,
  args: { branch: string | null; fallbackJobId?: string | null; projectId?: string | null },
): FollowupJobResolution {
  const { serverId, jobService, todoService } = deps;
  const { branch, fallbackJobId, projectId } = args;
  // Branch names are only unique WITHIN a project. `getByGitBranch` searches the
  // whole workspace, so two projects both carrying `ticket-x` can resolve to each
  // other's job — and a follow-up would reopen the wrong project's coder and hand
  // it another project's work order. When the caller knows the project (all of
  // them do), hold the resolution to it. Same guard the in-app merge route applies
  // before it broadcasts a `pr:linked`.
  const inProject = <T extends { projectId?: string | null }>(job: T | null): T | null =>
    job && (!projectId || job.projectId === projectId) ? job : null;

  const taskTodoId = branch ? todoService?.getTodoIdByBranch(serverId, branch) ?? null : null;
  const job =
    (branch ? inProject(jobService.getByGitBranch(serverId, branch)) : null) ??
    (fallbackJobId ? inProject(jobService.get(fallbackJobId)) : null) ??
    (taskTodoId
      ? (jobService.listByTodoId(taskTodoId, { includeArchived: true }).find((j) => j.channelId && inProject(j)) ?? null)
      : null);
  if (!job || !job.channelId) {
    return taskTodoId ? { kind: 'needsAgent', todoId: taskTodoId } : { kind: 'none' };
  }
  return { kind: 'job', job: job as Job & { channelId: string } };
}

/** A dispatched (or attempted) follow-up — {@link JobMessageDispatch}. */
export type FollowupDispatch = JobMessageDispatch;

/** The slice of PrAuditService the audit-fix dispatch needs. */
export interface FollowupPrAuditService {
  get(projectId: string, prNumber: number): PrAudit | null;
  markFixing(projectId: string, prNumber: number, jobId: string): PrAudit | null;
  /** Record that auto-fix gave up on the PR's failing verdict (PrAudit.autoFixStopped). */
  markAutoFixStopped?(projectId: string, prNumber: number, stop: PrAuditAutoFixStop): PrAudit | null;
}

/** Rich outcome of an audit-fix dispatch, mapped by callers to HTTP / logs. */
export type AuditFixOutcome =
  | ({ kind: 'dispatched' } & FollowupDispatch)
  | { kind: 'needsAgent'; todoId: string }
  | { kind: 'noAudit' }        // no completed audit to fix
  | { kind: 'notActionable' }  // audit passed / has no issues
  | { kind: 'busy' }           // a run is already driving the job (auto trigger only)
  | { kind: 'ended'; job: Job } // a person ended the job's session (auto trigger only)
  | { kind: 'noJob' };         // nothing to reuse and no task to assign to

/**
 * How long a job must have sat `idle` before an automatic follow-up treats it
 * as at rest. `idle` is reached two ways: a finished job settling (opened, the
 * 24h sweep, a restart) — at rest — and the activity monitor dropping a job
 * that was set `working` but has produced no output YET — a follow-up just
 * dispatched, not started. The second stamps a fresh rest anchor (`closedAt`)
 * and lasts seconds; the same bound PrAuditService uses for a stranded fix
 * round (`STRANDED_FIX_MIN_AGE_MS`) tells them apart.
 */
export const FOLLOWUP_IDLE_SETTLE_MS = 2 * 60_000;

/**
 * Is the job at rest, so an automatic follow-up may drive it?
 *
 *   - `completed`;
 *   - `idle` long enough that it is not a dispatch still starting
 *     ({@link FOLLOWUP_IDLE_SETTLE_MS});
 *   - `needs_help` from a coder that declared its work ready
 *     (`Job.readyHeadSha`) and is, by its own account, not mid-turn: the
 *     monitor classifies a coder sitting at its prompt after
 *     `ready-for-review` as "awaiting user command". (`working` is never
 *     taken: a dispatch reopens the job as `working` before its coder's turn
 *     registers, and driving it again then would double the work order.)
 *
 * A finished job outside `completed` used to read as "already driving" for
 * good — its conflicts and audit findings were never acted on.
 */
export function isJobAtRestForFollowup(
  job: Pick<Job, 'id' | 'status' | 'closedAt' | 'readyHeadSha'>,
  now: number = Date.now(),
  coderMidTurn?: ((jobId: string) => string | null) | null,
): boolean {
  if (job.status === 'completed') return true;
  if (job.status === 'idle') return job.closedAt != null && now - job.closedAt >= FOLLOWUP_IDLE_SETTLE_MS;
  if (job.status === 'needs_help') return !!job.readyHeadSha && !!coderMidTurn && coderMidTurn(job.id) == null;
  return false;
}

/**
 * Is the job an AUTOMATIC follow-up resolved to already being driven?
 *
 * A follow-up reopens the job it drives, so a job under one is not at rest
 * ({@link isJobAtRestForFollowup}).
 * That makes the job's own status the authoritative answer to "is this branch
 * already busy?" — no in-memory lease to hand back, nothing to leak. The check
 * belongs HERE, on the job the dispatcher actually resolved (which may come from a
 * fallback), rather than on a job the caller guessed at separately: checking one
 * job and driving another is how the two drift apart.
 *
 * Manual triggers are exempt on purpose. A human pressing "Fix issues" on a job
 * that is idle mid-follow-up is making a deliberate choice, and has always been
 * able to.
 */
function alreadyDriving(job: Job, trigger: FollowupTrigger, coderMidTurn?: GithubFollowupDeps['coderMidTurn']): boolean {
  return trigger === 'auto' && !isJobAtRestForFollowup(job, Date.now(), coderMidTurn);
}

/**
 * Did a person end this job's session, so that an AUTOMATIC follow-up must not
 * reopen it?
 *
 * End session lands a job on `completed` — the same status as an agent finishing
 * its round, and the one {@link alreadyDriving} reads as "safe to drive". Only
 * `endedAt` tells the two apart. Without this the `closed` event End session
 * emits came straight back as an auto-resolve (or the audit it triggers as an
 * auto-fix) and reopened the job a second later, pasting the work order in again
 * on every End session.
 *
 * Manual triggers are exempt, exactly as for {@link alreadyDriving}: a person
 * pressing "Resolve conflicts" on a job they ended is starting it again, and
 * that is theirs to do. Every automatic dispatcher asks this on the job it
 * actually resolved.
 */
export function endedByPerson(job: Pick<Job, 'endedAt'>, trigger: FollowupTrigger): boolean {
  return trigger === 'auto' && job.endedAt != null;
}

/**
 * Reopen the PR's coder job and hand it the audit findings to fix — the shared
 * core of the manual "Fix issues" button and the auto-fix behavior. Flips the
 * audit to 'fixing' (and queues a re-audit) only once a run is actually
 * dispatched, so a failed dispatch leaves it retryable rather than stuck.
 */
export async function dispatchAuditFix(
  deps: GithubFollowupDeps & { prAuditService: FollowupPrAuditService },
  args: {
    projectId: string;
    prNumber: number;
    sender: FollowupSender;
    trigger: FollowupTrigger;
    /** The member who pressed the button (`manual`); null for RunHQ's own (`auto`). */
    actingUserId: string | null;
  },
): Promise<AuditFixOutcome> {
  const { prAuditService } = deps;
  const { projectId, prNumber, sender, trigger } = args;

  const audit = prAuditService.get(projectId, prNumber);
  if (!audit || audit.status !== 'completed') return { kind: 'noAudit' };
  if (audit.verdict !== 'fail' || audit.issues.length === 0) return { kind: 'notActionable' };

  const resolution = resolveFollowupJob(deps, { branch: audit.headRef, fallbackJobId: audit.jobId, projectId });
  if (resolution.kind === 'needsAgent') return { kind: 'needsAgent', todoId: resolution.todoId };
  if (resolution.kind === 'none') return { kind: 'noJob' };
  if (endedByPerson(resolution.job, trigger)) return { kind: 'ended', job: resolution.job };
  // Deliberately NO "already driving / busy" gate here. Handing the coder the
  // findings while it is mid-run is safe: the live-coder node keystroke-injects
  // into the running PTY and the CLI queues the message until its current turn
  // ends (see driveCoderFollowup → LiveCoderNodeExecutor). Holding the fix until
  // the job reads `completed` is what stranded it when the coder ended its round
  // in `working`/`needs_help` and never settled back. `markFixing` (below) flips
  // the audit to `fixing`, so this can't be re-entered until a fresh re-audit.

  const n = audit.issues.length;
  const dispatch = await driveJobMessage(deps, {
    job: resolution.job,
    instruction: buildAuditFixInstruction(audit),
    reopenSummary: `Reopened to fix ${n} audit finding${n === 1 ? '' : 's'}`,
    conversationId: `audit-fix:${audit.id}`,
    logTag: 'audit-fix',
    sender,
    actingUserId: args.actingUserId,
    // RunHQ composed this instruction, whoever pressed the button: nobody is
    // waiting on a chat reply, so it reaches the coder as written.
    origin: 'runhq',
  });

  // Only flip the badge and log once a run actually started: a follow-up that
  // couldn't be driven (capacity, not a coder graph) leaves the audit retryable
  // and writes no misleading "started fixing" row (the auto path re-enters and
  // logs once when a later attempt succeeds).
  if (dispatch.dispatched) {
    prAuditService.markFixing(projectId, prNumber, dispatch.jobId);
    await recordFollowupActivity(deps, {
      job: resolution.job,
      branch: audit.headRef ?? null,
      kind: 'audit_fix',
      trigger,
      sender,
      prNumber,
      issueCount: n,
    });
  }
  return { kind: 'dispatched', ...dispatch };
}

/** Rich outcome of a resolve-conflicts dispatch. */
export type ResolveConflictsOutcome =
  | ({ kind: 'dispatched' } & FollowupDispatch)
  | { kind: 'needsAgent'; todoId: string }
  | { kind: 'busy' }           // a run is already driving the job (auto trigger only)
  | { kind: 'ended'; job: Job } // a person ended the job's session (auto trigger only)
  | { kind: 'noJob' };

/**
 * Reopen a branch's coder job to rebase and resolve its conflicts with base —
 * the shared core of the manual "Resolve conflicts" button and the auto-resolve
 * behavior.
 */
export async function dispatchResolveConflicts(
  deps: GithubFollowupDeps,
  args: {
    prNumber: number | null;
    branch: string;
    baseBranch: string;
    sender: FollowupSender;
    trigger: FollowupTrigger;
    /** Scopes the branch→job lookup; branch names collide across projects. */
    projectId?: string | null;
    /** The member who pressed the button (`manual`); null for RunHQ's own (`auto`). */
    actingUserId: string | null;
  },
): Promise<ResolveConflictsOutcome> {
  const { prNumber, branch, baseBranch, sender, trigger, projectId } = args;

  const resolution = resolveFollowupJob(deps, { branch, projectId });
  if (resolution.kind === 'needsAgent') return { kind: 'needsAgent', todoId: resolution.todoId };
  if (resolution.kind === 'none') return { kind: 'noJob' };
  if (endedByPerson(resolution.job, trigger)) return { kind: 'ended', job: resolution.job };
  if (alreadyDriving(resolution.job, trigger, deps.coderMidTurn)) return { kind: 'busy' };

  const dispatch = await driveJobMessage(deps, {
    job: resolution.job,
    instruction: buildResolveConflictsInstruction({ prNumber, branch, baseBranch }),
    reopenSummary: `Reopened to resolve merge conflicts with ${baseBranch}`,
    conversationId: `resolve-conflicts:${prNumber ?? branch}`,
    logTag: 'resolve-conflicts',
    sender,
    actingUserId: args.actingUserId,
    // RunHQ composed this instruction, whoever pressed the button: nobody is
    // waiting on a chat reply, so it reaches the coder as written.
    origin: 'runhq',
  });
  // Log only once a run actually started (see dispatchAuditFix) — a follow-up
  // that couldn't be driven writes no misleading "started resolving" row.
  if (dispatch.dispatched) {
    await recordFollowupActivity(deps, {
      job: resolution.job,
      branch,
      kind: 'resolve_conflicts',
      trigger,
      sender,
      prNumber,
      baseBranch,
    });
  }
  return { kind: 'dispatched', ...dispatch };
}

/**
 * Resolve the follow-up's todo id (the job's own task, falling back to the
 * branch→task link) and hand the event to the activity recorder. Activity
 * logging is strictly best-effort: this guards a missing recorder / unresolvable
 * todo AND wraps the recorder call itself, so no injected implementation —
 * however it fails — can throw out of a dispatch after the job was reopened.
 */
export async function recordFollowupActivity(
  deps: Pick<GithubFollowupDeps, 'activityRecorder' | 'todoService' | 'serverId'>,
  args: {
    /** The job the follow-up acted on; carries the todo id. */
    job: { todoId?: string | null } | null;
    branch: string | null;
    kind: FollowupActivityEvent['kind'];
    trigger: FollowupTrigger;
    sender: FollowupSender;
    prNumber?: number | null;
    baseBranch?: string | null;
    issueCount?: number;
  },
): Promise<void> {
  if (!deps.activityRecorder) return;
  const todoId = resolveFollowupTodoId(deps, { job: args.job, branch: args.branch });
  if (!todoId) {
    console.warn(`[${args.kind}] no todo resolved for the follow-up; skipping activity log`);
    return;
  }
  try {
    await deps.activityRecorder.record({
      todoId,
      kind: args.kind,
      trigger: args.trigger,
      sender: args.sender,
      prNumber: args.prNumber ?? null,
      branch: args.branch,
      baseBranch: args.baseBranch ?? null,
      issueCount: args.issueCount,
    });
  } catch (err) {
    console.warn(`[${args.kind}] activity recorder threw; ignoring so the follow-up is unaffected:`, err);
  }
}

/** Resolve the follow-up's todo id: the job's own task, else the branch→task link.
 *  Shared by the 'started' and 'stopped' recorders so they resolve identically. */
function resolveFollowupTodoId(
  deps: Pick<GithubFollowupDeps, 'todoService' | 'serverId'>,
  args: { job?: { todoId?: string | null } | null; branch: string | null },
): string | null {
  return (
    args.job?.todoId ??
    (args.branch ? deps.todoService?.getTodoIdByBranch(deps.serverId, args.branch) ?? null : null)
  );
}

/**
 * Record that the AUTO loop STOPPED for a user-actionable reason and handed the
 * ticket back for manual review — the mirror of the 'started' entry, written to
 * the same ticket ACTIVITY log so the user is told WHY the loop went quiet instead
 * of just watching it die. Only the auto loop stops itself, so `trigger` is fixed
 * to 'auto'.
 *
 * Strictly best-effort, exactly like {@link recordFollowupActivity}: a missing
 * recorder, an unresolvable todo, or a throwing recorder is logged and swallowed —
 * it can never propagate into the fix loop that called it. Callers still de-dup so
 * a stuck PR logs ONE row, not one per audit re-run.
 */
export async function recordFollowupStopped(
  deps: Pick<GithubFollowupDeps, 'activityRecorder' | 'todoService' | 'serverId'> & { eventBus?: FollowupEventBus | null },
  args: {
    branch: string | null;
    /** The coder job the loop was driving, when known (carries the todo id). */
    job?: (Job & { todoId?: string | null }) | null;
    /** An explicit todo id, when the caller already resolved one (no job). */
    todoId?: string | null;
    kind: FollowupActivityEvent['kind'];
    reason: NonNullable<FollowupActivityEvent['reason']>;
    sender: FollowupSender;
    prNumber?: number | null;
    /** The base branch a stopped conflict-resolution still needs resolving against
     *  (resolve-conflicts only; the recorder renders it into the summary). */
    baseBranch?: string | null;
    /** Findings still needing manual attention (the audit's remaining issues). */
    issueCount?: number;
    /** GitHub's refusal, worded for a person (`merge_refused` only). */
    detail?: string | null;
  },
): Promise<void> {
  // Said on the bus whether or not the ticket log is written: what reacts to a
  // hand-back (auto-merge announcing held-back work) must not hang on a log row.
  if (args.job?.projectId && args.branch) {
    const payload: FollowupStoppedPayload = { projectId: args.job.projectId, branch: args.branch, kind: args.kind, reason: args.reason };
    deps.eventBus?.emit('followup:stopped', payload);
  }
  if (!deps.activityRecorder) return;
  const todoId = args.todoId ?? resolveFollowupTodoId(deps, { job: args.job ?? null, branch: args.branch });
  if (!todoId) {
    console.warn(`[${args.kind}] no todo resolved for the auto-stop; skipping activity log`);
    return;
  }
  try {
    await deps.activityRecorder.record({
      todoId,
      kind: args.kind,
      trigger: 'auto',
      phase: 'stopped',
      reason: args.reason,
      sender: args.sender,
      prNumber: args.prNumber ?? null,
      branch: args.branch,
      baseBranch: args.baseBranch ?? null,
      issueCount: args.issueCount,
      detail: args.detail ?? null,
    });
  } catch (err) {
    console.warn(`[${args.kind}] activity recorder threw on the auto-stop; ignoring:`, err);
  }
}
