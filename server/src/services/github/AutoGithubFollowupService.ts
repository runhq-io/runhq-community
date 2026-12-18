/**
 * AutoGithubFollowupService — the automatic counterparts of the manual "Fix
 * issues" and "Resolve conflicts" buttons.
 *
 * When a project opts in (per-project GitHub-link settings `autoFixEnabled` /
 * `autoResolveConflictsEnabled`), this listens for the moments those buttons
 * exist for and dispatches the SAME follow-up automatically:
 *
 *   - auto-fix: a `pr-audit:change` reaching `completed` with a failing verdict
 *     and ≥1 issue → reopen the PR's coder and hand it the findings
 *     ({@link dispatchAuditFix}). The findings are delivered whether or not the
 *     coder is at rest: the live-coder node keystroke-injects into the running PTY
 *     (or resumes a dead one) and the CLI queues the message until its current turn
 *     ends, so a `working` / `needs_help` job is fixed the moment it frees up
 *     instead of being held back (this is what makes it immune to the
 *     completion-clobber race, and to a coder that ends its round in `needs_help`).
 *   - auto-resolve: a branch that conflicts with its base → reopen its coder to
 *     rebase and resolve ({@link dispatchResolveConflicts}). Evaluated BOTH when
 *     a coder job completes AND when the project's base branch moves
 *     (`branch-status:invalidated`). The second trigger is the load-bearing one:
 *     a conflict is born when a sibling PR merges, not when a job finishes — a
 *     job finishes having just rebased and pushed, which is when its branch is
 *     LEAST likely to conflict.
 *   - auto-sync-base: a merge landed on GitHub but the workspace's LOCAL base
 *     refused the fast-forward (`base-branch:synced` with a failure) → reopen the
 *     merged PR's coder to reconcile it ({@link dispatchBaseSync}) — the "Sync in
 *     a job" button, pressed for you.
 *
 * Four invariants keep this from looping, colliding, spending pointlessly, or
 * overruling a person:
 *
 *  1. **Bounded rounds.** Each PR (fix) / branch (resolve) may auto-dispatch at
 *     most MAX_* times; the counter resets when the audit later passes / the
 *     branch stops conflicting. A change the coder can't satisfy stops on its own
 *     instead of re-dispatching (and re-billing) forever.
 *  2. **Bounded, non-duplicating dispatch.** Concurrent DECISIONS are serialized by
 *     a short mutex (`dispatching`), always released in `finally`. Beyond that the
 *     two behaviors differ, on purpose:
 *       - auto-fix does NOT gate on job status — the findings are queued into the
 *         live coder even mid-run (see above). It cannot loop because `markFixing`
 *         flips the audit to `fixing` (onAuditChange only ever acts on `completed`),
 *         `fixedHeads` refuses to re-feed a commit a fix already ran against, and the
 *         round cap bounds total attempts.
 *       - auto-resolve DOES stand down while its branch's job is non-`completed`: a
 *         rebase must not run concurrently with other work, and a job under a
 *         follow-up has been reopened, so `completed` is its "safe to drive" signal.
 *     Nothing is held across the run, so no hung coder, dead run, deleted job, or
 *     duplicate event can leave a branch's automation silently switched off.
 *  3. **Never reopen a session a person ended.** End session lands a job on
 *     `completed` like an agent finishing its round; `endedAt` is what tells them
 *     apart, and every dispatcher refuses an ended job for the auto trigger
 *     ({@link endedByPerson}). The loop stands down, costs no round, and says so
 *     once in the ticket activity; a person working the job again re-arms it.
 *  4. **Never re-feed an unmoved head.** Findings that come back at the same
 *     commit a fix already ran against mean that fix pushed nothing; the coder
 *     has had this exact work order and did not act on it (`fixedHeads`).
 *
 * Both behaviors default OFF, so a project that hasn't opted in sees no change.
 */
import type { GitHubCredentials } from '../../edition/contracts.js';
import { linkRepoRef } from './repoRef.js';
import { isAutoSyncableBaseFailure, type BaseBranchSyncedPayload, type BranchStatusInvalidatedPayload, type Job, type PrAudit, type Project, type RepoPullRequest } from '@runhq/server-protocol';
import { dispatchBaseSync, isDispatchableBaseSyncOutcome } from './baseSyncFollowup.js';
import {
  dispatchAuditFix,
  dispatchResolveConflicts,
  isJobAtRestForFollowup,
  recordFollowupStopped,
  resolveFollowupJob,
  type GithubFollowupDeps,
  type FollowupJobService,
  type FollowupPrAuditService,
} from './githubJobFollowup.js';

/** Ceiling on consecutive automatic fix attempts for a single PR. */
export const MAX_AUTO_FIX_ROUNDS = 3;
/** Ceiling on consecutive automatic conflict-resolution attempts for a branch. */
export const MAX_AUTO_RESOLVE_ROUNDS = 3;
/** Ceiling on consecutive automatic local-base syncs for a project. */
export const MAX_AUTO_SYNC_BASE_ROUNDS = 3;

const SYSTEM_AUDIT_SENDER = { senderId: 'system', senderName: 'Audit' };
const SYSTEM_RUNHQ_SENDER = { senderId: 'system', senderName: 'RunHQ' };

/** Is `next` the better PR to rebase a shared head against than `prev`? The main
 *  line wins; otherwise the lowest PR number, so the answer never depends on the
 *  order GitHub happened to return them in. */
function betterBase(
  prev: { base: string; number: number },
  next: { base: string; number: number },
  defaultBranch: string,
): boolean {
  const prevIsMain = prev.base === defaultBranch;
  const nextIsMain = next.base === defaultBranch;
  if (prevIsMain !== nextIsMain) return nextIsMain;
  return next.number < prev.number;
}

export interface AutoFollowupProjectService {
  get(id: string): Project | null;
}

export interface AutoFollowupRepoService {
  getBranchSummary(
    projectId: string,
    branch: string,
    opts?: { baseBranch?: string | null },
  ): Promise<{ conflictsWithBase: boolean | null }>;
  /** Which local files stand in a refused fast-forward's way (auto-sync's work order). */
  blockingPathsForBase?(projectId: string, baseBranch: string): Promise<string[]>;
}

/** Sweeping a project's branches after its base moved needs the project's jobs. */
export interface AutoFollowupJobService extends FollowupJobService {
  listByProject(projectId: string, options?: { includeArchived?: boolean }): Job[];
}

/** Lists the project's open PRs, so a base-moved sweep only touches branches that
 *  are actually queued to merge. */
export type AutoFollowupGithubClient = Pick<GitHubCredentials, 'listPullRequests'>;

/** The event bus slice this subscribes to (plus the emit `GithubFollowupDeps` needs). */
export interface AutoFollowupEventBus {
  on(event: 'pr-audit:change', listener: (audit: PrAudit) => void): unknown;
  on(event: 'job:change', listener: (job: Job, action: string) => void): unknown;
  on(event: 'branch-status:invalidated', listener: (payload: BranchStatusInvalidatedPayload) => void): unknown;
  on(event: 'base-branch:synced', listener: (payload: BaseBranchSyncedPayload) => void): unknown;
  emit(event: string, ...args: unknown[]): unknown;
}

export interface AutoGithubFollowupDeps extends Omit<GithubFollowupDeps, 'eventBus' | 'jobService'> {
  jobService: AutoFollowupJobService;
  projectService: AutoFollowupProjectService;
  projectRepoService: AutoFollowupRepoService;
  prAuditService: FollowupPrAuditService;
  eventBus: AutoFollowupEventBus;
  /** Absent when the workspace has no cloud GitHub client — base-moved sweeps
   *  then stand down rather than guess which branches are live. */
  github?: AutoFollowupGithubClient | null;
}

export class AutoGithubFollowupService {
  /**
   * Branches with a dispatch DECISION in progress.
   *
   * This is a short-lived mutex, not a lease on the coder run — and that
   * distinction is the whole design. Two things have to be prevented, and they want
   * different mechanisms:
   *
   *  1. *Two triggers deciding at once.* Between "read the job's state" and "reopen
   *     it", several git subprocesses and an HTTP call go by; a second trigger
   *     arriving in that window would read the same stale state and dispatch a
   *     duplicate. That window is what this mutex covers, and it is always released
   *     in a `finally` — so it cannot leak.
   *
   *  2. *Driving a job a follow-up is already running.* This is NOT tracked here.
   *     It is already recorded in the truth: reopening a job moves it out of
   *     `completed`, and every trigger only ever acts on a `completed` job. The
   *     authoritative check lives in the dispatchers, on the job they actually
   *     resolve; {@link AutoGithubFollowupService.definitelyBusy} is only a cheap
   *     pre-read that skips the expensive git probe when the answer is already no.
   *
   * Deriving (2) from the DB instead of holding an in-memory lease across the whole
   * run is what makes this leak-proof. A lease has to be handed back exactly once,
   * by an event that may never arrive — a coder that hangs, a run that is enqueued
   * but never executes, a job deleted mid-flight, a duplicate completion — and every
   * one of those silently disables the automation for that branch until restart,
   * which is precisely the "it just stops working" failure this whole change exists
   * to remove. Nothing is held across the run, so there is nothing to lose.
   */
  private readonly dispatching = new Set<string>();
  /** PR → consecutive auto-fix rounds (bounded by MAX_AUTO_FIX_ROUNDS). */
  private readonly fixRounds = new Map<string, number>();
  /** Branch → consecutive auto-resolve rounds (bounded by MAX_AUTO_RESOLVE_ROUNDS). */
  private readonly resolveRounds = new Map<string, number>();
  /**
   * PR → the branch head the last auto-fix was dispatched against. Findings that
   * come back naming that same head prove the fix round pushed nothing: the coder
   * could not (or would not) act on them, and handing it the identical work order
   * again cannot produce a different outcome — it only burns a round and the
   * owner's AI credits. Cleared when the audit passes, like the round counter.
   */
  private readonly fixedHeads = new Map<string, string>();
  /**
   * PRs whose auto-fix loop has already reported that it STOPPED (round cap /
   * pushed-nothing) to the ticket activity feed. `onAuditChange` re-fires on every
   * `pr-audit:change`, so a PR stuck failing would re-hit a stop site on every
   * re-run; this de-dups so exactly ONE "stopped" row is written per stopped
   * episode. Cleared when the audit next passes (alongside the round/head budgets),
   * so a later regression that stops again re-notifies.
   */
  private readonly fixStopNotified = new Set<string>();
  /**
   * Branches whose auto-RESOLVE loop has already reported that it STOPPED (round
   * cap) to the ticket activity feed. Keyed on `bKey` (the same key `resolveRounds`
   * uses), because both triggers re-hit the round-cap stop site on every re-eval of
   * a still-conflicting branch; this de-dups so exactly ONE "stopped" row is written
   * per stopped episode. Cleared when the branch is next seen merging cleanly
   * (alongside the round budget), so a later re-conflict past the cap re-notifies.
   */
  private readonly resolveStopNotified = new Set<string>();
  /**
   * Ended sessions (job id + `endedAt`, per loop) already told that an automatic
   * follow-up left them alone. Every base move, audit and completion re-reaches a
   * job that stays ended, so without this each would write the same row. Keyed on
   * the `endedAt` stamp, so a session started again and ended again is a new
   * episode and is told again.
   */
  private readonly endedNotified = new Set<string>();
  /** Project → consecutive auto-sync rounds (bounded by MAX_AUTO_SYNC_BASE_ROUNDS);
   *  cleared the moment the local base is seen current again. */
  private readonly syncRounds = new Map<string, number>();
  /** Projects with an auto-sync decision in progress — the per-project twin of
   *  `dispatching`, released in `finally` for the same reason. */
  private readonly syncing = new Set<string>();
  /** Projects whose auto-sync loop already reported that it stopped (one row per episode). */
  private readonly syncStopNotified = new Set<string>();

  constructor(private readonly deps: AutoGithubFollowupDeps) {}

  /** Subscribe to the audit + job + base-branch lifecycle. Idempotent per instance
   *  is NOT guaranteed — call once. */
  start(): void {
    this.deps.eventBus.on('pr-audit:change', (audit) => {
      void this.onAuditChange(audit).catch((err) => console.warn('[auto-fix] handler error:', err));
    });
    this.deps.eventBus.on('job:change', (job, action) => {
      if (action !== 'updated' && action !== 'closed') return;
      void this.onJobComplete(job).catch((err) => console.warn('[auto-resolve] handler error:', err));
    });
    this.deps.eventBus.on('branch-status:invalidated', (payload) => {
      // `branches: null` is the project-wide "the base branch moved" signal — a
      // PR merged and the local base was re-synced. A named branch list is a ref
      // DELETION (a worktree was removed); there is nothing there to rebase.
      if (payload.branches !== null) return;
      void this.onBaseMoved(payload.projectId).catch((err) => console.warn('[auto-resolve] base-moved handler error:', err));
    });
    this.deps.eventBus.on('base-branch:synced', (payload) => {
      void this.onBaseSynced(payload).catch((err) => console.warn('[auto-sync-base] handler error:', err));
    });
  }

  private branchKey(projectId: string, branch: string): string {
    return `${projectId}\u0000${branch}`;
  }

  private prKey(projectId: string, prNumber: number): string {
    return `${projectId}#${prNumber}`;
  }

  /**
   * `project.github` with `defaultBranch` overridden by the project's computed
   * base branch (override ?? GitHub default mirror), so a user-set base-branch
   * override actually changes which PR the auto-resolve sweep treats as "the
   * main line" and what a caller-omitted PR base falls back to.
   */
  private effectiveLink(project: Project): NonNullable<Project['github']> {
    const link = project.github!;
    return { ...link, defaultBranch: project.baseBranch ?? link.defaultBranch };
  }

  /** The plain follow-up deps (GithubFollowupDeps) this hands to the dispatchers. */
  private followupDeps(): GithubFollowupDeps {
    return {
      serverId: this.deps.serverId,
      privacy: this.deps.privacy,
      jobService: this.deps.jobService,
      channelService: this.deps.channelService,
      todoService: this.deps.todoService,
      eventBus: this.deps.eventBus,
      triggerRouter: this.deps.triggerRouter,
      workflowSvc: this.deps.workflowSvc,
      activityRecorder: this.deps.activityRecorder,
      coderMidTurn: this.deps.coderMidTurn,
    };
  }

  /** A failing audit finished → auto-start the fix, if opted in and under the cap.
   *  Public so the event wiring (and tests) can await it directly. */
  async onAuditChange(audit: PrAudit): Promise<void> {
    const key = this.prKey(audit.projectId, audit.prNumber);
    // A pass clears the PR's budget so a future regression gets a full one.
    if (audit.status === 'completed' && audit.verdict === 'pass') {
      this.fixRounds.delete(key);
      this.fixedHeads.delete(key);
      this.fixStopNotified.delete(key);
      return;
    }
    if (audit.status !== 'completed' || audit.verdict !== 'fail' || audit.issues.length === 0) return;
    await this.attemptAutoFix(audit);
  }

  /**
   * Dispatch the auto-fix for a completed, failing audit.
   *
   * We deliberately do NOT gate on the coder being "at rest". Handing a follow-up
   * message to a coder that is mid-run is safe and is exactly how live-chat already
   * works: the live-coder node keystroke-injects the message into the running PTY
   * (or resumes a dead one), and Claude Code / codex queues it and acts on it once
   * the current turn ends (see `deliverLiveMessage` / `LiveCoderNodeExecutor`). So a
   * `working` / `needs_help` job is no reason to hold the fix back — it is delivered
   * now and picked up the moment the coder is free. This is what makes the fix
   * robust to the completion-clobber race (the monitor flipping a just-done job back
   * to `working` while its terminal settles) AND to a coder that ends its round in
   * `needs_help` (conversationally waiting on the audit) and never returns to
   * `completed` — neither can strand the fix, because nothing is deferred.
   *
   * Loops are bounded without a busy-gate: `markFixing` flips the audit to `fixing`
   * (so onAuditChange won't re-fire until a fresh re-audit at a new head), the
   * `fixedHeads` guard refuses to re-feed a commit a fix already ran against, the
   * round cap bounds total attempts, and the `dispatching` mutex serialises
   * concurrent decisions.
   */
  private async attemptAutoFix(audit: PrAudit): Promise<void> {
    const key = this.prKey(audit.projectId, audit.prNumber);
    const project = this.deps.projectService.get(audit.projectId);
    if (!project?.github?.autoFixEnabled) return;

    // The same findings, at the same commit we already fixed against: that round
    // pushed nothing, so the coder has already been given this exact work order
    // and did not resolve it. Repeating it verbatim is the one thing guaranteed
    // not to help.
    if (audit.headSha && this.fixedHeads.get(key) === audit.headSha) {
      console.log(`[auto-fix] ${key} still fails at head ${audit.headSha.slice(0, 7)} — the last fix pushed nothing; leaving it for manual review rather than re-feeding the same findings`);
      this.notifyFixStopped(audit, 'no_changes');
      return;
    }

    const rounds = this.fixRounds.get(key) ?? 0;
    if (rounds >= MAX_AUTO_FIX_ROUNDS) {
      console.log(`[auto-fix] round cap (${MAX_AUTO_FIX_ROUNDS}) reached for ${key} — leaving the failing audit for manual review`);
      this.notifyFixStopped(audit, 'round_cap');
      return;
    }

    // A completed audit always names its head branch (execute() takes it from the
    // PR). Without one there is no branch to serialize the decision on, so decline.
    if (!audit.headRef) {
      console.warn(`[auto-fix] ${key} has no head branch — nothing to serialize a follow-up on; leaving the failing audit for manual review`);
      return;
    }
    const bKey = this.branchKey(audit.projectId, audit.headRef);
    // Serialise concurrent DECISIONS only (two triggers landing together); always
    // released in `finally`. This is NOT a job-status gate — the fix is delivered
    // whether the coder is at rest or mid-run (it queues in the live PTY).
    if (this.dispatching.has(bKey)) return;
    this.dispatching.add(bKey);
    try {
      const outcome = await dispatchAuditFix(
        { ...this.followupDeps(), prAuditService: this.deps.prAuditService },
        { projectId: audit.projectId, prNumber: audit.prNumber, sender: SYSTEM_AUDIT_SENDER, trigger: 'auto', actingUserId: null },
      );
      // An ATTEMPT is a round, whether or not a run actually started. The cap exists
      // to stop re-attempting what doesn't work, and a coder that cannot be driven —
      // the server is pinned at its run cap, the job isn't a coder graph — is exactly
      // that. Counting only successes would leave a permanently undriveable job to be
      // re-attempted on every future trigger, forever, with the cap never engaging.
      // The counter resets when the audit next passes, so a transient capacity blip
      // costs a few attempts and then backs off rather than churning.
      if (outcome.kind === 'ended') {
        this.notifySessionEnded(outcome.job, 'audit_fix', { branch: audit.headRef, prNumber: audit.prNumber, issueCount: audit.issues.length });
      } else if (outcome.kind === 'dispatched') {
        this.fixRounds.set(key, rounds + 1);
        if (outcome.dispatched) {
          if (audit.headSha) this.fixedHeads.set(key, audit.headSha);
          console.log(`[auto-fix] dispatched fix for ${key} (round ${rounds + 1}/${MAX_AUTO_FIX_ROUNDS})`);
        } else {
          console.warn(`[auto-fix] no run could be started for ${key} — counted as round ${rounds + 1}/${MAX_AUTO_FIX_ROUNDS}`);
        }
      }
    } finally {
      this.dispatching.delete(bKey);
    }
  }

  /**
   * Surface, ONCE, that the auto-fix loop has stopped on this PR for a
   * user-actionable reason — so the user learns WHY the loop went quiet instead of
   * silently going back to fixing by hand. De-dup is keyed on the PR and reserved
   * BEFORE the async write, so a PR stuck failing (which re-hits the stop site on
   * every audit re-run) logs exactly one row; {@link onAuditChange}'s pass branch
   * clears the key so a future regression re-notifies.
   *
   * Strictly best-effort — mirrors the dispatch recorder. The `void`/`catch`, plus
   * `recordFollowupStopped`'s own try/catch, guarantee a recorder failure never
   * touches the fix logic (which has already decided to stop, regardless).
   */
  private notifyFixStopped(audit: PrAudit, reason: 'round_cap' | 'no_changes'): void {
    const key = this.prKey(audit.projectId, audit.prNumber);
    // On the audit itself, durably: the job header says auto-fix handed it
    // over, instead of promising a fix round that will not come.
    if (!audit.autoFixStopped) {
      this.deps.prAuditService.markAutoFixStopped?.(audit.projectId, audit.prNumber, {
        reason,
        rounds: reason === 'round_cap' ? MAX_AUTO_FIX_ROUNDS : (this.fixRounds.get(key) ?? 0),
        at: Date.now(),
      });
    }
    if (this.fixStopNotified.has(key)) return;
    this.fixStopNotified.add(key);

    const deps = this.followupDeps();
    // Resolve the coder job the same way the dispatch did, to carry its todo id.
    const resolution = resolveFollowupJob(deps, {
      branch: audit.headRef,
      fallbackJobId: audit.jobId,
      projectId: audit.projectId,
    });
    void recordFollowupStopped(deps, {
      branch: audit.headRef ?? null,
      job: resolution.kind === 'job' ? resolution.job : null,
      todoId: resolution.kind === 'needsAgent' ? resolution.todoId : null,
      kind: 'audit_fix',
      reason,
      sender: SYSTEM_RUNHQ_SENDER,
      prNumber: audit.prNumber,
      issueCount: audit.issues.length,
    }).catch((err) => console.warn('[auto-fix] could not record the auto-stop activity:', err));
  }

  /**
   * Surface, ONCE per ended session, that an automatic follow-up found work for a
   * job a person had ended and left it alone — so the conflict / findings / stale
   * base the loop would have handled are visibly the person's again, rather than
   * the loop going quiet with no word on why. Best-effort, like the other stop rows.
   */
  private notifySessionEnded(
    job: Job,
    kind: 'audit_fix' | 'resolve_conflicts' | 'base_sync',
    detail: { branch: string | null; baseBranch?: string; prNumber?: number; issueCount?: number },
  ): void {
    console.log(`[auto-${kind}] job ${job.id} on ${detail.branch ?? '(no branch)'} was ended by a person — not reopening it`);
    const key = `${kind}\u0000${job.id}\u0000${job.endedAt}`;
    if (this.endedNotified.has(key)) return;
    this.endedNotified.add(key);
    void recordFollowupStopped(this.followupDeps(), {
      branch: detail.branch,
      job,
      kind,
      reason: 'session_ended',
      sender: SYSTEM_RUNHQ_SENDER,
      prNumber: detail.prNumber ?? null,
      baseBranch: detail.baseBranch ?? null,
      issueCount: detail.issueCount,
    }).catch((err) => console.warn(`[auto-${kind}] could not record the ended-session stand-down:`, err));
  }

  /**
   * Surface, ONCE, that the auto-RESOLVE loop has stopped on this branch because it
   * hit its round cap — the mirror of {@link notifyFixStopped}, so the user learns
   * WHY the "Resolve conflicts" automation went quiet rather than silently going back
   * to rebasing by hand. De-dup is keyed on the branch (`bKey`, the same key
   * `resolveRounds` uses) and reserved BEFORE the async write, so a branch that keeps
   * re-hitting the cap on every base-move / completion re-eval logs exactly one row;
   * {@link maybeResolveConflicts}'s no-conflict branch clears the key so a future
   * re-conflict re-notifies.
   *
   * Strictly best-effort — mirrors the dispatch recorder. The `void`/`catch`, plus
   * `recordFollowupStopped`'s own try/catch, guarantee a recorder failure never
   * touches the resolve logic (which has already decided to stop, regardless).
   */
  private notifyResolveStopped(branch: string, baseBranch: string, projectId: string): void {
    const bKey = this.branchKey(projectId, branch);
    if (this.resolveStopNotified.has(bKey)) return;
    this.resolveStopNotified.add(bKey);

    const deps = this.followupDeps();
    // Resolve the coder job the same way the dispatch did, to carry its todo id.
    const resolution = resolveFollowupJob(deps, { branch, projectId });
    void recordFollowupStopped(deps, {
      branch,
      job: resolution.kind === 'job' ? resolution.job : null,
      todoId: resolution.kind === 'needsAgent' ? resolution.todoId : null,
      kind: 'resolve_conflicts',
      reason: 'round_cap',
      baseBranch,
      sender: SYSTEM_RUNHQ_SENDER,
    }).catch((err) => console.warn('[auto-resolve] could not record the auto-stop activity:', err));
  }

  /**
   * A cheap "don't bother" read: the branch's job is plainly mid-run, so there is
   * nothing to dispatch and no point paying for the git conflict probe first.
   *
   * This is an OPTIMISATION, not the guard. The authoritative check lives in the
   * dispatchers ({@link dispatchAuditFix} / {@link dispatchResolveConflicts}), on
   * the job they actually resolve — which may come from a fallback this lookup
   * doesn't model. Checking one job here and driving another there is exactly how
   * the two would drift apart, so this only ever says "definitely busy": an absent
   * job is left for the dispatcher to resolve properly.
   */
  private definitelyBusy(projectId: string, branch: string): boolean {
    const job = this.deps.jobService.getByGitBranch(this.deps.serverId, branch);
    return !!job && job.projectId === projectId && !isJobAtRestForFollowup(job, Date.now(), this.deps.coderMidTurn);
  }

  /**
   * Auto-merge found this job's pull request held by conflicts with `baseBranch`
   * (the base that PR targets). Nothing else would bring auto-resolve to a job
   * that came to rest without a completion it heard — one that settled to
   * `idle`, or whose conflict predates this process — so auto-merge asks.
   * Same guards as every other trigger: opted in, at rest, the dispatch mutex,
   * the round cap. Public so the wiring (and tests) can await it.
   */
  async resolveConflictsFor(job: Job, baseBranch: string): Promise<void> {
    if (!job.projectId || !job.gitBranch) return;
    if (this.dispatching.has(this.branchKey(job.projectId, job.gitBranch))) return;
    if (!this.deps.projectService.get(job.projectId)?.github?.autoResolveConflictsEnabled) return;
    await this.maybeResolveConflicts(job, baseBranch);
  }

  /** A coder job finished → auto-resolve its branch's conflicts, if opted in.
   *  Public so the event wiring (and tests) can await it directly. */
  async onJobComplete(job: Job): Promise<void> {
    if (job.status !== 'completed' || !job.projectId || !job.gitBranch) return;

    // Bail SYNCHRONOUSLY if we are the ones mid-dispatch on this branch — before any
    // await, because that is the only point at which this is still true.
    //
    // A dispatch that fails to start rolls its optimistic reopen back and emits the
    // restored `completed` job. That event is indistinguishable from a real coder
    // completion, and without this guard it re-enters here, waits out a GitHub call,
    // finds the mutex released, sees the same unresolved conflict, and dispatches
    // again — which fails again, and emits again. A job that can never be driven (not
    // a coder graph) would loop forever, re-probing git and stacking duplicate work
    // orders in the channel.
    if (this.dispatching.has(this.branchKey(job.projectId, job.gitBranch))) return;

    const project = this.deps.projectService.get(job.projectId);
    if (!project?.github?.autoResolveConflictsEnabled) return;
    // Measure the branch against the base its PR actually targets — NOT the project
    // default. Getting this wrong on the follow-up round is how a branch that
    // conflicts with `release/1.0` gets probed against `main`, reads as clean, and
    // has its round budget reset while the conflict it was sent to fix still stands.
    // A null base means GitHub could not be asked; stand down rather than guess.
    const baseBranch = await this.baseBranchFor(this.effectiveLink(project), job.gitBranch);
    if (!baseBranch) {
      console.warn(`[auto-resolve] could not determine the base of ${job.gitBranch} — skipping this round rather than probing against a guess`);
      return;
    }
    await this.maybeResolveConflicts(job, baseBranch);
  }

  /**
   * The project's base branch moved — a PR merged and the local base was
   * re-synced — so branches that merged cleanly a minute ago may now conflict.
   *
   * This, not job completion, is when a conflict is BORN. A coder job finishes
   * having just rebased and pushed, which is precisely when its branch is LEAST
   * likely to conflict; with completion as the only trigger, auto-resolve had
   * almost nothing to catch and the "Resolve conflicts" button stayed a manual
   * chore. Re-evaluate every at-rest branch in the project instead.
   *
   * Public so the event wiring (and tests) can await it directly.
   */
  async onBaseMoved(projectId: string): Promise<void> {
    const project = this.deps.projectService.get(projectId);
    if (!project?.github?.autoResolveConflictsEnabled) return;
    const link = this.effectiveLink(project);

    // Only branches with an OPEN pull request. A base move makes every stale
    // branch in the project conflict, including long-abandoned ones — sweeping
    // them all would reopen dead coders and bill the owner for rebases nobody
    // asked for. An open PR is the branch saying "I am queued to merge", which is
    // exactly the population this feature exists to keep mergeable.
    //
    // If that list can't be fetched we stand down rather than guess: the next
    // merge re-triggers the sweep, and spending the owner's credits on a guess is
    // the worse failure.
    const openPrs = await this.openPrBases(link);
    if (!openPrs || openPrs.size === 0) return;

    // Only jobs at rest: reopening a coder that is mid-run would collide with the
    // work it is doing. A branch can carry several jobs (a reassigned task) —
    // probe it once.
    const seen = new Set<string>();
    for (const job of this.deps.jobService.listByProject(projectId)) {
      if (!isJobAtRestForFollowup(job, Date.now(), this.deps.coderMidTurn) || !job.gitBranch || seen.has(job.gitBranch)) continue;
      // Each PR is measured against ITS OWN base, not the project default. A PR
      // targeting `release/1.0` is unaffected by a merge into `main` — probing it
      // against `main` would report a conflict that does not exist and send its
      // coder off to rebase onto the wrong branch.
      const baseBranch = openPrs.get(job.gitBranch);
      if (!baseBranch) continue;
      seen.add(job.gitBranch);
      await this.maybeResolveConflicts(job, baseBranch);
    }
  }

  /**
   * The project's open PRs as head branch → the base that PR targets. Null when
   * GitHub can't be reached (or no client is configured), which means "don't sweep".
   *
   * A branch can carry SEVERAL open PRs (one per base). A rebase can only target
   * one, so the choice must not fall out of GitHub's list ORDER: prefer the PR
   * aimed at the project's default branch — the main line, whose conflicts are the
   * ones that actually block a release — and otherwise the lowest PR number, which
   * is stable no matter how the API happens to page.
   */
  private async openPrBases(link: {
    installationId?: number | null;
    repoOwner: string;
    repoName: string;
    defaultBranch?: string | null;
  }): Promise<Map<string, string> | null> {
    const client = this.deps.github;
    if (!client) return null;
    const fallback = link.defaultBranch || 'main';
    try {
      const pulls = await client.listPullRequests(linkRepoRef(link), 'open');
      const chosen = new Map<string, { base: string; number: number }>();
      for (const pr of pulls) {
        if (!pr.headRef) continue;
        const base = pr.baseRef || fallback;
        const prev = chosen.get(pr.headRef);
        if (!prev || betterBase(prev, { base, number: pr.number }, fallback)) {
          chosen.set(pr.headRef, { base, number: pr.number });
        }
      }
      return new Map([...chosen].map(([head, { base }]) => [head, base]));
    } catch (err) {
      console.warn('[auto-resolve] could not list the project’s open PRs:', err);
      return null;
    }
  }

  /**
   * The base `branch` must be measured against: the base its open PR targets, or
   * the project default when the branch simply has no open PR. Both triggers
   * resolve it the same way, so a follow-up round can't drift onto a different base
   * than the round that started it.
   *
   * Null when GitHub could not be asked. That is NOT the same as "no PR": guessing
   * the default there would re-probe a `release/1.0` branch against `main`, read it
   * as clean, and reset the round budget on a conflict that is still very much
   * there. The caller stands down instead and waits for the next trigger.
   */
  private async baseBranchFor(
    link: { installationId: number; repoOwner: string; repoName: string; defaultBranch?: string | null },
    branch: string,
  ): Promise<string | null> {
    const bases = await this.openPrBases(link);
    if (bases === null) return null; // GitHub unreachable — don't guess
    return bases.get(branch) ?? (link.defaultBranch || 'main');
  }

  /**
   * Dispatch a conflict resolution for `job`'s branch if it now conflicts with
   * base — the shared body of both triggers (a job finishing, and the base moving
   * under a finished job). Bounded by MAX_AUTO_RESOLVE_ROUNDS and serialized per
   * branch, so the two triggers can never double-drive the same job.
   */
  private async maybeResolveConflicts(job: Job, baseBranch: string): Promise<void> {
    const projectId = job.projectId!;
    const branch = job.gitBranch!;
    const bKey = this.branchKey(projectId, branch);

    // Hold the dispatch mutex across the decision. The git probe alone is several
    // subprocesses; without it, two triggers — two merges landing together, or a
    // merge racing a job completion — both read the same state and both dispatch.
    if (this.dispatching.has(bKey)) return;
    this.dispatching.add(bKey);
    try {
      // Is anything still at rest to drive? A follow-up already running on this
      // branch left its job out of `completed`, and a repeat of the event that
      // started this round finds it already reopened. Read the DB rather than trust
      // the (possibly stale) job carried on the event — and do it before paying for
      // the conflict probe below. (dispatchResolveConflicts repeats this
      // authoritatively on the job it resolves.)
      if (this.definitelyBusy(projectId, branch)) return;

      let conflicts: boolean | null;
      try {
        const summary = await this.deps.projectRepoService.getBranchSummary(projectId, branch, { baseBranch });
        conflicts = summary.conflictsWithBase;
      } catch (err) {
        console.warn(`[auto-resolve] branch-summary failed for ${branch}:`, err);
        return;
      }
      // No conflict (or unknown) → reset the branch's counter and stand down. Reset
      // the stop-notified flag alongside it (right here so the two can't drift), so a
      // branch that stops conflicting and later re-conflicts past the cap re-notifies.
      if (conflicts !== true) {
        this.resolveRounds.delete(bKey);
        this.resolveStopNotified.delete(bKey);
        return;
      }

      const rounds = this.resolveRounds.get(bKey) ?? 0;
      if (rounds >= MAX_AUTO_RESOLVE_ROUNDS) {
        console.log(`[auto-resolve] round cap (${MAX_AUTO_RESOLVE_ROUNDS}) reached for ${bKey} — leaving conflicts for manual resolution`);
        this.notifyResolveStopped(branch, baseBranch, projectId);
        return;
      }

      const outcome = await dispatchResolveConflicts(this.followupDeps(), {
        prNumber: null,
        branch,
        baseBranch,
        sender: SYSTEM_RUNHQ_SENDER,
        trigger: 'auto',
        // RunHQ's own: it acts on no private job (JobActGuard).
        actingUserId: null,
        projectId,
      });
      // An attempt is a round even when no run started — see the auto-fix path. The
      // counter resets as soon as the branch is seen merging cleanly again.
      if (outcome.kind === 'ended') {
        this.notifySessionEnded(outcome.job, 'resolve_conflicts', { branch, baseBranch });
      } else if (outcome.kind === 'dispatched') {
        this.resolveRounds.set(bKey, rounds + 1);
        if (outcome.dispatched) {
          console.log(`[auto-resolve] dispatched conflict resolution for ${bKey} (round ${rounds + 1}/${MAX_AUTO_RESOLVE_ROUNDS})`);
        } else {
          console.warn(`[auto-resolve] no run could be started for ${bKey} — counted as round ${rounds + 1}/${MAX_AUTO_RESOLVE_ROUNDS}`);
        }
      }
    } finally {
      this.dispatching.delete(bKey);
    }
  }

  /**
   * The workspace tried to bring its local base up to a merge and was refused —
   * hand the reconciliation to the merged PR's coder, if the project opted in.
   *
   * Which failures qualify is {@link isAutoSyncableBaseFailure} — shared with the
   * browser, which holds back its "Sync in a job" prompt for exactly these: a
   * merge that names its branch, never a push or boot (no coder is guessed), and
   * never a fetch failure (the network, not the checkout).
   *
   * Public so the event wiring (and tests) can await it directly.
   */
  async onBaseSynced(payload: BaseBranchSyncedPayload): Promise<void> {
    const { projectId, sync } = payload;
    // Current again (by any route): the episode is over, and the budget with it.
    if (sync.outcome === 'fast_forwarded' || sync.outcome === 'already_current') {
      this.syncRounds.delete(projectId);
      this.syncStopNotified.delete(projectId);
      return;
    }
    // The same rule the browser uses to hold back its "Sync in a job" prompt.
    if (!isAutoSyncableBaseFailure(payload) || !isDispatchableBaseSyncOutcome(sync.outcome) || !payload.branch) return;
    const project = this.deps.projectService.get(projectId);
    if (!project?.github?.autoSyncBaseEnabled) return;

    // One decision per project at a time: a merge's own response and the push
    // webhook routinely report the same refusal back to back.
    if (this.syncing.has(projectId)) return;
    this.syncing.add(projectId);
    try {
      const rounds = this.syncRounds.get(projectId) ?? 0;
      if (rounds >= MAX_AUTO_SYNC_BASE_ROUNDS) {
        console.log(`[auto-sync-base] round cap (${MAX_AUTO_SYNC_BASE_ROUNDS}) reached for ${projectId} — leaving local ${sync.baseBranch} for manual sync`);
        this.notifySyncStopped(projectId, payload.branch, sync.baseBranch);
        return;
      }
      const repo = this.deps.projectRepoService;
      const outcome = await dispatchBaseSync(
        {
          ...this.followupDeps(),
          jobService: this.deps.jobService,
          projectRepoService: repo.blockingPathsForBase
            ? { blockingPathsForBase: (id, base) => repo.blockingPathsForBase!(id, base) }
            : null,
        },
        {
          projectId,
          baseBranch: sync.baseBranch,
          outcome: sync.outcome,
          branch: payload.branch,
          sender: SYSTEM_RUNHQ_SENDER,
          trigger: 'auto',
          // RunHQ's own: it acts on no private job (JobActGuard).
          actingUserId: null,
        },
      );
      // An attempt is a round even when no run started — see the auto-fix path.
      if (outcome.kind === 'dispatched') {
        this.syncRounds.set(projectId, rounds + 1);
        console.log(`[auto-sync-base] ${outcome.dispatched ? 'dispatched' : 'could not start'} local ${sync.baseBranch} sync for ${projectId} in job ${outcome.jobId} (round ${rounds + 1}/${MAX_AUTO_SYNC_BASE_ROUNDS})`);
      } else if (outcome.kind === 'busy') {
        console.log(`[auto-sync-base] job on ${payload.branch} is mid-run — leaving local ${sync.baseBranch} for it to settle`);
      } else if (outcome.kind === 'ended') {
        this.notifySessionEnded(outcome.job, 'base_sync', { branch: payload.branch, baseBranch: sync.baseBranch });
      }
    } finally {
      this.syncing.delete(projectId);
    }
  }

  /** Surface, ONCE per episode, that auto-sync gave up on a project's local base. */
  private notifySyncStopped(projectId: string, branch: string, baseBranch: string): void {
    if (this.syncStopNotified.has(projectId)) return;
    this.syncStopNotified.add(projectId);
    const deps = this.followupDeps();
    const resolution = resolveFollowupJob(deps, { branch, projectId });
    void recordFollowupStopped(deps, {
      branch,
      job: resolution.kind === 'job' ? resolution.job : null,
      todoId: resolution.kind === 'needsAgent' ? resolution.todoId : null,
      kind: 'base_sync',
      reason: 'round_cap',
      baseBranch,
      sender: SYSTEM_RUNHQ_SENDER,
    }).catch((err) => console.warn('[auto-sync-base] could not record the auto-stop activity:', err));
  }
}
