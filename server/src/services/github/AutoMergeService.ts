/**
 * AutoMergeService — the automatic counterpart of the Merge button.
 *
 * When a project opts in (`ProjectGithubLink.autoMergeEnabled`), a job's pull
 * request is merged the moment it is READY, so a finished job completes itself
 * instead of waiting in "N jobs waiting to be merged". Ready means every one of:
 *
 *   - the job's round is FINISHED and its coder is not mid-turn. Finished is
 *     either the job at rest (`completed`, or the `idle` a finished job settles
 *     to — {@link isAutoMergeRestingJobStatus}), or the coder having declared
 *     the PR's very head commit ready (`Job.readyHeadSha`, written by
 *     `runhq ready-for-review`). The second exists because `status` is a
 *     guess the activity monitor keeps re-making from the screen: the coder's
 *     closing summary after its declaration reads as `working`, and a coder
 *     then sitting at its prompt is classified `needs_help` ("awaiting user
 *     command"), so a PR declared ready could sit unmerged until a restart
 *     reset the guess. Mid-turn is the coder's own answer
 *     ({@link AutoMergeDeps.coderMidTurn}), never the screen's. A coder that
 *     was reopened to resolve conflicts or fix findings is still working on
 *     what will merge;
 *   - its task is done (`done` / `reviewed`) — the coder said the round is over;
 *   - the work is TRUSTED: the task was written by someone on the project's
 *     auto-merge list — a member (`autoMergeUserIds`), or for a widget ticket
 *     the app user who filed it (`autoMergeAppUserIds`) — and everyone who ran
 *     its job (started it, owns it) is a listed member. Error-report and Evolve
 *     tasks never qualify. Merging is a judgment about WHO did the work — a
 *     decision maker's ticket can ship itself, a newcomer's or an unlisted app
 *     user's waits for a person to look;
 *   - the branch has an OPEN pull request from this repository, out of draft;
 *   - when audits are on, the audit PASSED at the PR's current head — a failing
 *     or stale audit is exactly what auto-fix exists to act on, not something to
 *     merge past;
 *   - the branch does not conflict with the base the PR targets.
 *
 * Everything else — branch protection, required checks, approvals — is GitHub's
 * call, and the merge itself is asked of GitHub through the very executor the
 * Merge button uses ({@link executeMergePullRequest}): same in-flight claim, same
 * local base fast-forward, same broadcasts. Nothing here re-implements a merge.
 *
 * It composes with the other automations rather than duplicating them. A
 * conflicting branch is left to auto-resolve (which reopens the coder; the job
 * completing again brings it back here); a failing audit is left to auto-fix
 * (whose re-audit passing brings it back here); a merge the local base cannot
 * take is left to auto-sync-base (AutoGithubFollowupService).
 *
 * Readiness is re-evaluated on every event that can complete it — the job
 * finishing, its task reaching done, its PR opening / leaving draft, its audit
 * passing, the project's auto-merge settings changing — so whichever lands last
 * merges. A refusal from GitHub (most often required checks still running) is
 * retried on a short backoff at the same head, then handed back with one
 * activity row saying why. A new head resets that.
 *
 * Every conclusion is PUBLISHED ({@link AutoMergeStatus}, `auto-merge:status`)
 * and logged when it changes, so the job header says what this service is
 * actually waiting for — the audit, a fix round, GitHub — instead of a finished
 * job sitting beside a Merge button with no word on why it hasn't merged.
 *
 * It also decides what a finished job TELLS people. A job it will merge
 * ({@link AutoMergeService.takesOver}) sends no "Ready for review" when its task
 * reaches done — nobody needs to review it — so the merge's "Completed" is the
 * one notification. Every way it leaves the round to a person instead (not
 * trusted, GitHub refusing, conflicts or findings nothing will fix, a draft it
 * could not promote, auto-fix / auto-resolve giving up) announces the held
 * "Ready for review" then, once per round.
 *
 * Default OFF: a project that hasn't opted in sees no change.
 */
import {
  autoMergeTrustGap, autoMergeTrustOf, isAuditPassedAtHead, isAutoMergeReadyTaskStatus, isAutoMergeRestingJobStatus, isShippedTaskStatus, testFixEnvironmentOf, activeDeployFixLoopOfTask, deployFixLoopIsRunning,
  type AutoMergeDecision, type AutoMergeRefusal, type AutoMergeStatus, type AutoMergeTrustGap,
  type Job, type PrAudit, type PrLinkedPayload, type Project, type RepoPullRequest, type Todo,
} from '@runhq/server-protocol';
import { executeMergePullRequest, humanizeMergeError, MergeInFlightError, type MergeExecutorDeps } from './mergeExecutor.js';
import type { PrMergeRegistry } from './PrMergeRegistry.js';
import type { ServerEventBus } from '../../events/ServerEventBus.js';
import { recordFollowupActivity, recordFollowupStopped, type FollowupActivityRecorder, type FollowupStoppedPayload, type FollowupTodoService } from './githubJobFollowup.js';
import type { JobActGuard } from '../privacy/JobPrivacy.js';
import type { GitHubCredentials } from '../../edition/contracts.js';
import { linkRepoRef } from './repoRef.js';

/**
 * How long to wait before asking GitHub again after it refused the merge at a
 * given head. Required checks typically finish within minutes; past the last
 * delay the refusal is treated as real and handed back to a person.
 */
export const AUTO_MERGE_RETRY_DELAYS_MS: readonly number[] = [60_000, 3 * 60_000, 10 * 60_000, 30 * 60_000];

const SYSTEM_RUNHQ_SENDER = { senderId: 'system', senderName: 'RunHQ' };

/**
 * How soon to judge again a declared round whose coder was still mid-turn (or
 * whose status the monitor still reads as active). The coder finishing its turn
 * emits nothing auto-merge hears, so it looks again itself.
 */
export const AUTO_MERGE_SETTLE_RECHECK_MS = 30_000;

/** One evaluation's conclusion, with what its {@link AutoMergeStatus} needs to explain it. */
interface Verdict {
  decision: AutoMergeDecision;
  /** The job on the branch, once looked up. */
  jobId?: string;
  pr?: Pick<RepoPullRequest, 'number' | 'headSha'>;
  trustGap?: AutoMergeTrustGap;
  refusal?: AutoMergeRefusal;
}

export type AutoMergeGithubClient = Pick<GitHubCredentials, 'mergePullRequest' | 'listPullRequests' | 'getPullRequest'>;

export interface AutoMergeEventBus extends Pick<ServerEventBus, 'emit'> {
  on(event: 'project:change', listener: (project: Project, action: string) => void): unknown;
  on(event: 'job:change', listener: (job: Job, action: string) => void): unknown;
  on(event: 'todo:change', listener: (todo: Todo, action: string) => void): unknown;
  on(event: 'pr:linked', listener: (payload: PrLinkedPayload) => void): unknown;
  on(event: 'pr-audit:change', listener: (audit: PrAudit) => void): unknown;
  on(event: 'followup:stopped', listener: (payload: FollowupStoppedPayload) => void): unknown;
}

export interface AutoMergeDeps {
  serverId: string;
  /**
   * Why the job's coder is mid-turn right now, or null when nothing says it is
   * (services/jobCoderTurn.ts — the coder's own answer: its chat turn, its
   * CLI's busy/idle registry, background agents). Absent = never mid-turn.
   */
  coderMidTurn?: ((jobId: string) => string | null) | null;
  /**
   * Hand a conflicting branch to auto-resolve (AutoGithubFollowupService
   * .resolveConflictsFor), which applies its own opt-in, at-rest, mutex and
   * round-cap guards. Absent = auto-resolve is only reached by its own triggers.
   */
  resolveConflicts?: ((job: Job, baseBranch: string) => Promise<void>) | null;
  /**
   * Take a finished round's draft pull request out of draft — the same request
   * `runhq ready-for-review` makes (the task's `done` re-asserted with
   * `readyForReview`; the BE asks GitHub). Throws when it did not happen.
   * Absent = a draft waits for a person's Mark ready.
   */
  markPullRequestReady?: ((job: Job, todo: Todo) => Promise<void>) | null;
  /**
   * Auto-merge has handed a finished round back to a person: send the "Ready
   * for review" the task's `done` held back because auto-merge was going to
   * merge it ({@link AutoMergeService.takesOver}). Once per round on the BE's
   * side. Absent = the hand-back is only in the job header and the ticket log.
   */
  announceReadyForReview?: ((job: Job) => Promise<void>) | null;
  /** Who may act on which job (services/privacy/JobPrivacy.ts): RunHQ merges no private job's pull request. */
  privacy: JobActGuard;
  projectService: { get(id: string): Project | null; list(serverId: string): Project[] };
  jobService: { getByGitBranch(serverId: string, branch: string): Job | null };
  /** Reads the task's canonical status (the BE owns it). */
  taskReadService: { get(todoId: string): Promise<Todo | null> };
  prAuditService?: { get(projectId: string, prNumber: number): PrAudit | null } | null;
  projectRepoService: NonNullable<MergeExecutorDeps['projectRepoService']> & {
    getBranchSummary(projectId: string, branch: string, opts?: { baseBranch?: string | null }): Promise<{ conflictsWithBase: boolean | null }>;
  };
  github: AutoMergeGithubClient;
  prMergeRegistry?: PrMergeRegistry;
  eventBus: AutoMergeEventBus;
  todoService?: FollowupTodoService | null;
  activityRecorder?: FollowupActivityRecorder | null;
  /** Timer seam for tests; defaults to an unref'd `setTimeout`. */
  schedule?: (fn: () => void, ms: number) => () => void;
  /** Clock seam for tests; defaults to `Date.now`. */
  now?: () => number;
}

/** Same conclusion about the same PR head — `since` is when it was first reached. */
function sameConclusion(a: AutoMergeStatus, b: AutoMergeStatus): boolean {
  return a.decision === b.decision
    && a.jobId === b.jobId
    && a.prNumber === b.prNumber
    && a.headSha === b.headSha
    && JSON.stringify(a.trustGap) === JSON.stringify(b.trustGap)
    && JSON.stringify(a.refusal) === JSON.stringify(b.refusal);
}

/** The project settings that change auto-merge's answer for every branch (and Deploy until it works' running jobs). */
function settingsSignature(project: Project): string {
  const link = project.github;
  return JSON.stringify(link
    ? [
      link.autoMergeEnabled ?? false,
      [...(link.autoMergeUserIds ?? [])].sort(),
      [...(link.autoMergeAppUserIds ?? [])].sort(),
      link.autoAuditEnabled ?? false,
      link.autoResolveConflictsEnabled ?? false,
      // Deploy until it works merges its job's rounds — not while paused.
      (project.deployFixLoops ?? []).filter(deployFixLoopIsRunning).map((l) => l.todoId).sort(),
    ]
    : null);
}

function defaultSchedule(fn: () => void, ms: number): () => void {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
}

export class AutoMergeService {
  /** Branches with an evaluation running. A second trigger while one runs is not
   *  dropped — it marks the branch for one more pass ({@link again}), because the
   *  event that arrived may be the one that makes it ready. */
  private readonly running = new Set<string>();
  private readonly again = new Set<string>();
  /** Branch → GitHub refusals at one head. A new head starts a fresh budget. */
  private readonly refusals = new Map<string, { headSha: string | null; count: number }>();
  /** Branch → cancel for its pending retry. */
  private readonly retries = new Map<string, () => void>();
  /** Branch → the hand-back already announced (`<why>@<head>`), so re-judging the same stall asks once. */
  private readonly handedBack = new Map<string, string>();
  /** Branch → the head already reported as "held by conflicts" — one row per head. */
  private readonly conflictNotified = new Map<string, string | null>();
  /** Branch → the last conclusion published for it. */
  private readonly statuses = new Map<string, AutoMergeStatus>();
  /** Branch → mark-ready requests made at one head (a draft a finished round left behind). */
  private readonly readyRequests = new Map<string, { headSha: string | null; count: number; pending: boolean; backingOff: boolean }>();
  /** Branch → cancel for its pending settle recheck ({@link AUTO_MERGE_SETTLE_RECHECK_MS}). */
  private readonly settleRechecks = new Map<string, () => void>();
  /** Job → its status and declared commit as last heard, so only a real change re-judges it. */
  private readonly jobsSeen = new Map<string, string>();
  /** Project → its auto-merge settings as last seen, to notice a change. */
  private readonly settingsSeen = new Map<string, string>();
  private readonly schedule: (fn: () => void, ms: number) => () => void;
  private readonly now: () => number;

  constructor(private readonly deps: AutoMergeDeps) {
    this.schedule = deps.schedule ?? defaultSchedule;
    this.now = deps.now ?? Date.now;
  }

  /** Cancel every pending retry and settle recheck (the server is closing). */
  stop(): void {
    for (const cancel of [...this.retries.values(), ...this.settleRechecks.values()]) cancel();
    this.retries.clear();
    this.settleRechecks.clear();
  }

  /** Subscribe to every event that can complete readiness. Call once. */
  start(): void {
    const { eventBus } = this.deps;
    eventBus.on('project:change', (project, action) => {
      if (action === 'deleted') {
        this.settingsSeen.delete(project.id);
        for (const status of this.statusesOf(project.id)) this.forget(this.key(project.id, status.branch));
        return;
      }
      // The list, the switch or audits changed: every answer already given for
      // this project may be wrong now ("not on the list" after they were added).
      const signature = settingsSignature(project);
      const seen = this.settingsSeen.get(project.id);
      this.settingsSeen.set(project.id, signature);
      if (seen === undefined || seen === signature) return;
      for (const status of this.statusesOf(project.id)) this.request(project.id, status.branch);
    });
    eventBus.on('job:change', (job, action) => {
      if (action !== 'updated' && action !== 'closed') return;
      if (!job.projectId || !job.gitBranch) return;
      // Row updates are frequent (last-seen, renames); only a change of status
      // or of the declared commit can change the answer.
      const seen = `${job.status}\u0000${job.readyHeadSha ?? ''}`;
      if (this.jobsSeen.get(job.id) === seen) return;
      this.jobsSeen.set(job.id, seen);
      if (!isAutoMergeRestingJobStatus(job.status)) {
        const key = this.key(job.projectId, job.gitBranch);
        this.cancelRetry(key);
        // A declared round: the status may be the monitor's guess about a coder
        // that is done — judge it (the coder's own word decides).
        if (job.readyHeadSha) {
          this.request(job.projectId, job.gitBranch);
          return;
        }
        // A reopened coder is working on what will merge; its completion re-triggers.
        // Only news for a branch already judged (a fix round after a failed
        // audit, a conflict resolution): a job's first round is just working.
        const known = this.statuses.get(key);
        if (known && known.decision !== 'job_busy' && known.decision !== 'merged') {
          this.publish(job.projectId, job.gitBranch, { decision: 'job_busy', jobId: job.id });
        }
        return;
      }
      this.request(job.projectId, job.gitBranch);
    });
    eventBus.on('todo:change', (todo, action) => {
      if (action !== 'updated' || !todo.projectId || !todo.gitBranch) return;
      if (!isAutoMergeReadyTaskStatus(todo.status) && !isShippedTaskStatus(todo.status)) return;
      this.request(todo.projectId, todo.gitBranch);
    });
    eventBus.on('pr:linked', (payload) => {
      if (!payload.projectId) return;
      if (payload.state !== 'open') {
        const key = this.key(payload.projectId, payload.branch);
        // Our own merge announces itself mid-flight; its outcome is published by it.
        if (this.statuses.get(key)?.decision === 'in_flight' && this.running.has(key)) this.clearAttempts(key);
        else this.forget(key);
        return;
      }
      if (payload.isDraft === true) return;
      this.request(payload.projectId, payload.branch);
    });
    eventBus.on('pr-audit:change', (audit) => {
      if (audit.status !== 'completed' || audit.verdict !== 'pass' || !audit.headRef) return;
      this.request(audit.projectId, audit.headRef);
    });
    // Auto-fix / auto-resolve gave up on a branch this service was going to
    // merge: the findings or conflicts are a person's now, so is the round.
    // (Auto-merge's own stops hand back where they happen.)
    eventBus.on('followup:stopped', ({ projectId, branch, kind, reason }) => {
      if (kind === 'merge' || kind === 'base_sync') return;
      const job = this.deps.jobService.getByGitBranch(this.deps.serverId, branch);
      if (!job || job.projectId !== projectId || !this.takesOver(job)) return;
      this.handBack(job, branch, `${kind}:${reason}`, job.readyHeadSha ?? null);
    });
  }

  private key(projectId: string, branch: string): string {
    return `${projectId}\u0000${branch}`;
  }

  private cancelRetry(key: string): void {
    this.retries.get(key)?.();
    this.retries.delete(key);
  }

  private cancelSettleRecheck(key: string): void {
    this.settleRechecks.get(key)?.();
    this.settleRechecks.delete(key);
  }

  /** Look at a declared round again soon: the coder finishing its turn is not an event. */
  private settleRecheck(projectId: string, branch: string): void {
    const key = this.key(projectId, branch);
    if (this.settleRechecks.has(key)) return;
    this.settleRechecks.set(key, this.schedule(() => {
      this.settleRechecks.delete(key);
      this.request(projectId, branch);
    }, AUTO_MERGE_SETTLE_RECHECK_MS));
  }

  /** Drop the attempts held for a branch: pending retry, refusal budget, conflict note. */
  private clearAttempts(key: string): void {
    this.cancelRetry(key);
    this.refusals.delete(key);
    this.readyRequests.delete(key);
    this.conflictNotified.delete(key);
  }

  /** The branch's PR is gone (merged / closed elsewhere): drop everything held for it. */
  private forget(key: string): void {
    this.clearAttempts(key);
    this.cancelSettleRecheck(key);
    this.statuses.delete(key);
    this.handedBack.delete(key);
  }

  /**
   * Will auto-merge merge this job's pull request itself once its round is
   * finished? True when the project merges when ready (or the job's task is
   * under "Deploy until it works") and the job is not a private one. Whether
   * the work is TRUSTED needs its task and is judged when the round ends; work
   * that is not is handed back then ({@link handBack}), like every other stall.
   *
   * What a ready task tells people hangs on this: the "Ready for review" of a
   * job auto-merge will merge is held back, and the merge's "Completed" is the
   * one word they hear — unless auto-merge hands the round back.
   */
  takesOver(job: Job): boolean {
    if (!job.projectId || !job.gitBranch) return false;
    const project = this.deps.projectService.get(job.projectId);
    if (!project || !this.mergesFor(project, job)) return false;
    return this.deps.privacy.canAct(null, job.id, 'act');
  }

  /** The project merges when ready, or this job's task is under "Deploy until it works". */
  private mergesFor(project: Project, job: Job | null): boolean {
    const link = project.github;
    if (!link) return false;
    const armedDeployFix = !!job && !job.untrusted && activeDeployFixLoopOfTask(project, job.todoId) !== null;
    return !!link.autoMergeEnabled || armedDeployFix;
  }

  /**
   * A finished round auto-merge will not merge without a person — tell them,
   * once per reason and head: the task's "Ready for review" was held back for
   * the merge that is now not coming.
   */
  private handBack(job: Job, branch: string, why: string, headSha: string | null): void {
    const announce = this.deps.announceReadyForReview;
    if (!announce || !job.projectId) return;
    const key = this.key(job.projectId, branch);
    const mark = `${why}@${headSha ?? ''}`;
    if (this.handedBack.get(key) === mark) return;
    this.handedBack.set(key, mark);
    console.log(`[auto-merge] ${branch}: handed back to a person (${why}) — announcing it ready for review`);
    void announce(job).catch((err) => console.warn(`[auto-merge] could not announce ${branch} ready for review:`, err));
  }

  private statusesOf(projectId: string): AutoMergeStatus[] {
    return [...this.statuses.values()].filter((s) => s.projectId === projectId);
  }

  /**
   * Record a conclusion; when it differs from the last one for the branch, log
   * it and push it to clients. An unchanged conclusion keeps its `since`.
   */
  private publish(projectId: string, branch: string, verdict: Verdict): AutoMergeStatus {
    const key = this.key(projectId, branch);
    const next: AutoMergeStatus = {
      projectId,
      branch,
      jobId: verdict.jobId ?? null,
      decision: verdict.decision,
      prNumber: verdict.pr?.number ?? null,
      headSha: verdict.pr?.headSha ?? null,
      since: this.now(),
      trustGap: verdict.trustGap ?? null,
      refusal: verdict.refusal ?? null,
    };
    const prior = this.statuses.get(key);
    if (prior && sameConclusion(prior, next)) return prior;
    this.statuses.set(key, next);
    // A project that never opted in is not news, branch after branch: kept for
    // reads, neither logged nor pushed.
    if (next.decision === 'off' && (!prior || prior.decision === 'off')) return next;
    const pr = next.prNumber != null ? ` PR #${next.prNumber}` : '';
    const head = next.headSha ? ` @ ${next.headSha.slice(0, 9)}` : '';
    console.log(`[auto-merge] ${branch}${pr}${head}: ${prior?.decision ?? '(new)'} → ${next.decision}`);
    this.deps.eventBus.emit('auto-merge:status', next);
    return next;
  }

  /**
   * Auto-merge's current word on `branch`. A branch it hasn't judged since this
   * process started (a restart drops the in-memory record, and with it any
   * trigger that fired meanwhile) is evaluated now — which merges it if it is
   * ready, exactly as the missed trigger would have.
   */
  async statusOf(projectId: string, branch: string): Promise<AutoMergeStatus | null> {
    const key = this.key(projectId, branch);
    if (!this.statuses.has(key)) await this.evaluate(projectId, branch);
    return this.statuses.get(key) ?? null;
  }

  /**
   * Try again now, with a fresh budget — after GitHub's refusals ran out (or a
   * person fixed what GitHub refused), rather than waiting for a new commit.
   */
  async retry(projectId: string, branch: string): Promise<AutoMergeStatus | null> {
    const key = this.key(projectId, branch);
    this.cancelRetry(key);
    this.refusals.delete(key);
    await this.evaluate(projectId, branch);
    return this.statuses.get(key) ?? null;
  }

  /**
   * Judge every open pull request of every opted-in project once — the boot
   * catch-up. Triggers live in memory, so whatever made a PR ready while this
   * process was down (or before it started listening) is gone; without this a
   * ready PR waits until someone happens to open its job. Branches are judged
   * one after another: each may merge, and a merge moves the base the next is
   * probed against.
   */
  async sweep(): Promise<void> {
    for (const project of this.deps.projectService.list(this.deps.serverId)) {
      const link = project.github;
      if (!link || (!link.autoMergeEnabled && !project.deployFixLoops?.some((l) => !l.stoppedAt))) continue;
      let open: RepoPullRequest[];
      try {
        open = await this.deps.github.listPullRequests(linkRepoRef(link), 'open');
      } catch (err) {
        console.warn(`[auto-merge] catch-up could not list ${project.id}'s pull requests:`, err);
        continue;
      }
      for (const branch of new Set(open.map((p) => p.headRef))) {
        if (this.statuses.has(this.key(project.id, branch))) continue;
        await this.evaluate(project.id, branch).catch((err) => console.warn(`[auto-merge] catch-up of ${branch} failed:`, err));
      }
    }
  }

  /** Fire-and-forget entry for event handlers. */
  private request(projectId: string, branch: string): void {
    void this.evaluate(projectId, branch).catch((err) => console.warn(`[auto-merge] evaluation of ${branch} failed:`, err));
  }

  /**
   * Decide — and when ready, merge — `branch` of `projectId`. Serialized per
   * branch; a call arriving mid-evaluation is folded into one more pass and
   * answers `in_flight` itself. Public so tests can await it.
   */
  async evaluate(projectId: string, branch: string): Promise<AutoMergeDecision> {
    const key = this.key(projectId, branch);
    if (this.running.has(key)) {
      this.again.add(key);
      return 'in_flight';
    }
    this.running.add(key);
    try {
      let verdict: Verdict;
      do {
        this.again.delete(key);
        verdict = await this.evaluateOnce(projectId, branch, key);
        this.publish(projectId, branch, verdict);
      } while (this.again.has(key) && verdict.decision !== 'merged');
      return verdict.decision;
    } finally {
      this.running.delete(key);
      this.again.delete(key);
    }
  }

  /** {@link judge}, stamped with the job on the branch — every status about a job's branch names its job. */
  private async evaluateOnce(projectId: string, branch: string, key: string): Promise<Verdict> {
    const found = this.deps.jobService.getByGitBranch(this.deps.serverId, branch);
    const job = found && found.projectId === projectId ? found : null;
    const verdict = await this.judge(projectId, branch, key, job);
    return job ? { ...verdict, jobId: job.id } : verdict;
  }

  private async judge(projectId: string, branch: string, key: string, job: Job | null): Promise<Verdict> {
    const { serverId, projectService, jobService, taskReadService, github } = this.deps;
    const project = projectService.get(projectId);
    const link = project?.github;
    if (project && !this.settingsSeen.has(projectId)) this.settingsSeen.set(projectId, settingsSignature(project));
    // A job under "Deploy until it works" merges whether or not the project's
    // switch is on: ticking that box is the request for this job's work to ship.
    const armedDeployFix = !!project && !!job && !job.untrusted && activeDeployFixLoopOfTask(project, job.todoId) !== null;
    if (!project || !link || !this.mergesFor(project, job)) return { decision: 'off' };

    // Only RunHQ jobs' branches: a teammate's hand-opened PR is theirs to merge.
    if (!job) return { decision: 'no_job' };
    if (!this.deps.privacy.canAct(null, job.id, 'act')) return { decision: 'private_job' };
    // Finished: at rest, or — whatever the monitor now guesses — the coder
    // declared a commit ready, checked against the PR's head below. Never
    // while it is being queued, torn down, or is mid-turn by its own account.
    this.cancelSettleRecheck(key);
    const atRest = isAutoMergeRestingJobStatus(job.status);
    const declared = !atRest && !!job.readyHeadSha && job.status !== 'queued' && job.status !== 'closing';
    if (!atRest && !declared) return { decision: 'job_busy' };
    const midTurn = this.deps.coderMidTurn?.(job.id) ?? null;
    if (midTurn) {
      if (job.readyHeadSha) this.settleRecheck(projectId, branch);
      return { decision: 'job_busy' };
    }
    if (!job.todoId) return { decision: 'task_not_done' };
    const todo = await taskReadService.get(job.todoId).catch((err) => {
      console.warn(`[auto-merge] could not read task ${job.todoId}:`, err);
      return null;
    });
    // A shipped task (merged / deployed) whose job carries a follow-up PR is
    // past done, not short of it: the round is judged by the job, as for any
    // task. (A production PR sat unmerged because its task had shipped with
    // the PR before it.)
    if (!todo || !(isAutoMergeReadyTaskStatus(todo.status) || isShippedTaskStatus(todo.status))) return { decision: 'task_not_done' };
    // Fix failed deploys' own fix (its latest task, on the job it started) is
    // trusted by the loop having been switched on — that switch, made by a
    // member who may manage deploys, is the consent for its fixes to ship. The
    // "whose work" list is about people's work; requiring the armer on it
    // stranded a production fix PR when they were not. The audit still gates.
    const armedTestFix = job.origin === 'deploy' && !job.untrusted && testFixEnvironmentOf(project, job.todoId) !== null;
    const trustGap = armedTestFix || armedDeployFix ? null : autoMergeTrustGap(autoMergeTrustOf(link), todo, job);
    if (trustGap) {
      this.handBack(job, branch, 'not_trusted', null);
      return { decision: 'not_trusted', trustGap };
    }

    const pr = await this.openPullRequest(project, branch);
    if (!pr) return { decision: 'no_pr' };
    // A fork's head is not this project's branch, whatever its name says.
    const ownRepo = `${link.repoOwner}/${link.repoName}`.toLowerCase();
    if (pr.headRepo !== undefined && pr.headRepo?.toLowerCase() !== ownRepo) {
      this.handBack(job, branch, 'foreign_head', pr.headSha ?? null);
      return { decision: 'foreign_head', pr };
    }
    const headSha = pr.headSha ?? null;
    // Commits pushed after the declaration are a round the coder has not
    // called finished: its next declaration, or the job coming to rest, is a
    // job:change that judges it again.
    if (declared && headSha !== job.readyHeadSha) return { decision: 'job_busy', pr };
    if (pr.isDraft) {
      // The round is finished and its task done, so the draft is a promotion
      // that did not happen — a production PR stayed a draft for hours
      // after GitHub failed the one request ready-for-review made. Ask again.
      if (todo.status === 'done') this.requestReady(projectId, branch, key, job, todo, pr.headSha ?? null);
      return { decision: 'draft', pr };
    }

    if (link.autoAuditEnabled) {
      const audit = this.deps.prAuditService?.get(projectId, pr.number) ?? null;
      if (!isAuditPassedAtHead(audit, headSha)) {
        // Findings nothing is set to fix are a person's. (With auto-fix on, its
        // own stop — round cap, no changes — is the hand-back; see server.ts.)
        const failedHere = audit?.status === 'completed' && audit.verdict === 'fail' && (!headSha || audit.headSha === headSha);
        if (failedHere && !link.autoFixEnabled) this.handBack(job, branch, 'audit_failed', headSha);
        return { decision: 'audit_pending', pr };
      }
    }

    // Measure against the base the PR actually targets — never the project default.
    let conflicts: boolean | null = null;
    try {
      conflicts = (await this.deps.projectRepoService.getBranchSummary(projectId, branch, { baseBranch: pr.baseRef })).conflictsWithBase;
    } catch (err) {
      // Unknown is not "conflicting": GitHub refuses a conflicting merge itself.
      console.warn(`[auto-merge] conflict probe failed for ${branch}; leaving it to GitHub:`, err);
    }
    if (conflicts === true) {
      this.cancelRetry(key);
      // Auto-resolve takes it from here, and the coder completing brings it back.
      // It is asked outright: a job that settled to idle, or a conflict older
      // than this process, reaches it through no event of its own.
      // With auto-resolve off nothing will — say so once per head.
      if (link.autoResolveConflictsEnabled) {
        void this.deps.resolveConflicts?.(job, pr.baseRef).catch((err) => console.warn(`[auto-merge] could not hand ${branch}'s conflicts to auto-resolve:`, err));
      } else {
        this.notifyHeldByConflicts(job, branch, pr, headSha);
        this.handBack(job, branch, 'conflicts', headSha);
      }
      return { decision: 'conflicts', pr };
    }

    // A pending retry is superseded by this attempt.
    this.cancelRetry(key);
    const prior = this.refusals.get(key);
    const refusalsAtHead = prior && prior.headSha === headSha ? prior.count : 0;
    // Say so while GitHub is asked: the merge takes seconds, not nothing.
    this.publish(projectId, branch, { decision: 'in_flight', pr, jobId: job.id });
    try {
      const result = await executeMergePullRequest(
        {
          github: {
            mergePullRequest: (...a) => github.mergePullRequest(...a),
            getPullRequest: (...a) => github.getPullRequest(...a),
          },
          privacy: this.deps.privacy,
          projectRepoService: this.deps.projectRepoService,
          jobService,
          eventBus: this.deps.eventBus,
          prMergeRegistry: this.deps.prMergeRegistry,
          serverId,
        },
        {
          projectId,
          link: linkRepoRef(link),
          prNumber: pr.number,
          method: 'merge',
          baseRef: pr.baseRef,
          headRef: branch,
          actor: { userId: null, userName: 'RunHQ' },
        },
      );
      if (!result.merged) throw new Error(result.message);
      this.clearAttempts(key);
      console.log(`[auto-merge] merged PR #${pr.number} (${branch}) into ${pr.baseRef}`);
      await recordFollowupActivity(this.deps, {
        job, branch, kind: 'merge', trigger: 'auto', sender: SYSTEM_RUNHQ_SENDER, prNumber: pr.number, baseBranch: pr.baseRef,
      });
      return { decision: 'merged', pr };
    } catch (err) {
      if (err instanceof MergeInFlightError) return { decision: 'in_flight', pr };
      const count = refusalsAtHead + 1;
      this.refusals.set(key, { headSha, count });
      const reason = humanizeMergeError(err instanceof Error ? err.message : null);
      const delay = AUTO_MERGE_RETRY_DELAYS_MS[count - 1];
      const refusal: AutoMergeRefusal = {
        reason,
        attempt: count,
        maxAttempts: AUTO_MERGE_RETRY_DELAYS_MS.length + 1,
        retryAt: delay !== undefined ? this.now() + delay : null,
      };
      if (delay !== undefined) {
        console.log(`[auto-merge] GitHub declined PR #${pr.number} (${branch}), attempt ${count}: ${reason} — retrying in ${Math.round(delay / 1000)}s`);
        this.retries.set(key, this.schedule(() => {
          this.retries.delete(key);
          this.request(projectId, branch);
        }, delay));
      } else {
        console.log(`[auto-merge] GitHub declined PR #${pr.number} (${branch}) ${count} times at this head — handing it back: ${reason}`);
        // Exactly once: the budget is now spent, so later triggers at this head
        // refuse again and land here with a higher count — only the first logs.
        if (count === AUTO_MERGE_RETRY_DELAYS_MS.length + 1) {
          await recordFollowupStopped(this.deps, {
            branch, job, kind: 'merge', reason: 'merge_refused', detail: reason,
            sender: SYSTEM_RUNHQ_SENDER, prNumber: pr.number, baseBranch: pr.baseRef,
          });
          this.handBack(job, branch, 'merge_refused', headSha);
        }
      }
      return { decision: 'refused', pr, refusal };
    }
  }

  /**
   * Ask for a finished round's draft PR to be marked ready; on failure ask again
   * on {@link AUTO_MERGE_RETRY_DELAYS_MS}, then stop until a new head (or a
   * person's Mark ready). On success, judge the branch again at once — GitHub's
   * own notice that the PR left draft may come late or not at all.
   */
  private requestReady(projectId: string, branch: string, key: string, job: Job, todo: Todo, headSha: string | null): void {
    const mark = this.deps.markPullRequestReady;
    if (!mark) return;
    const prior = this.readyRequests.get(key);
    const at = prior && prior.headSha === headSha ? prior : { headSha, count: 0, pending: false, backingOff: false };
    // One request at a time, and after a failure only when its backoff is up —
    // not on whichever event happens to re-judge the branch first.
    if (at.pending || at.backingOff || at.count > AUTO_MERGE_RETRY_DELAYS_MS.length) return;
    at.pending = true;
    at.count += 1;
    this.readyRequests.set(key, at);
    void mark(job, todo).then(
      () => {
        at.pending = false;
        console.log(`[auto-merge] ${branch}: asked for its draft pull request to be marked ready`);
        this.request(projectId, branch);
      },
      (err: unknown) => {
        at.pending = false;
        const reason = err instanceof Error ? err.message : String(err);
        const delay = AUTO_MERGE_RETRY_DELAYS_MS[at.count - 1];
        if (delay === undefined) {
          console.warn(`[auto-merge] ${branch}: its draft pull request could not be marked ready after ${at.count} attempts — leaving it for a person: ${reason}`);
          this.handBack(job, branch, 'draft', headSha);
          return;
        }
        console.warn(`[auto-merge] ${branch}: marking its draft pull request ready failed (attempt ${at.count}): ${reason} — trying again in ${Math.round(delay / 1000)}s`);
        at.backingOff = true;
        this.cancelRetry(key);
        this.retries.set(key, this.schedule(() => {
          this.retries.delete(key);
          at.backingOff = false;
          this.request(projectId, branch);
        }, delay));
      },
    );
  }

  /**
   * The branch's open PR, read fresh from GitHub (draft flag, head commit, head
   * repository). A branch can carry several open PRs; prefer the one aimed at the
   * project's base, otherwise the lowest number — never GitHub's list order.
   */
  private async openPullRequest(project: Project, branch: string): Promise<RepoPullRequest | null> {
    const link = project.github!;
    const base = project.baseBranch ?? link.defaultBranch;
    try {
      const open = (await this.deps.github.listPullRequests(linkRepoRef(link), 'open'))
        .filter((p) => p.headRef === branch)
        .sort((a, b) => Number(b.baseRef === base) - Number(a.baseRef === base) || a.number - b.number);
      if (open.length === 0) return null;
      const pr = await this.deps.github.getPullRequest(linkRepoRef(link), open[0].number);
      return pr.state === 'open' ? pr : null;
    } catch (err) {
      console.warn(`[auto-merge] could not read the pull request for ${branch}:`, err);
      return null;
    }
  }

  private notifyHeldByConflicts(job: Job, branch: string, pr: RepoPullRequest, headSha: string | null): void {
    const key = this.key(job.projectId, branch);
    if (this.conflictNotified.has(key) && this.conflictNotified.get(key) === headSha) return;
    this.conflictNotified.set(key, headSha);
    void recordFollowupStopped(this.deps, {
      branch, job, kind: 'merge', reason: 'conflicts',
      sender: SYSTEM_RUNHQ_SENDER, prNumber: pr.number, baseBranch: pr.baseRef,
    }).catch((err) => console.warn('[auto-merge] could not record the conflict hold:', err));
  }
}
