/**
 * PrAuditService — AI review ("audit") of pull requests.
 *
 * One audit row per (project, PR number); re-running replaces the result.
 * Audits run in two ways:
 *   - automatically, when an implementation job reaches 'completed' and the
 *     project's GitHub link has `autoAuditEnabled` (see maybeAuditForJob),
 *   - manually, from the Pull Requests tab (POST .../pulls/:number/audit).
 *
 * This class owns WHEN an audit runs and what becomes of its verdict — the
 * dedup, the freshness checks against the branch head, the 'fixing' handoff to
 * the coder. It does NOT own how the review itself is produced: that is an
 * injected `AuditEngine` (see `auditEngine.ts`), either the coder CLI run
 * headlessly (default, rides the CLI subscription) or the metered Claude API
 * call through the cloud proxy. Both return the same validated shape, so
 * everything in this file is engine-agnostic.
 */

import { and, eq } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';
import type { Job, PrAudit, PrAuditAutoFixStop, PrAuditIssue, RepoPullRequest } from '@runhq/server-protocol';
import type { DrizzleDb } from '../../db/index.js';
import { prAudits, type PrAuditRow } from '../../db/schema.js';
import type { GitHubCredentials, RepoRef } from '../../edition/contracts.js';
import { linkRepoRef } from './repoRef.js';
import type { ProjectService } from '../TankService.js';
import type { AuditEngine, AuditTerminalSession } from './auditEngine.js';

/** One delayed retry for the auto trigger — absorbs the push→PR-open race at job completion. */
const AUTO_RETRY_DELAY_MS = 45_000;

/**
 * How long a 'fixing' row must have sat before an `idle` job is read as "that
 * fix round ended" rather than "the coder hasn't spoken yet".
 *
 * Sized against `JobActivityMonitor`, which re-evaluates every 3s and demotes a
 * freshly-reopened 'working' job to 'idle' the moment it sees no tool output —
 * so the window to protect is seconds, and minutes is comfortably past it while
 * still recovering a genuinely stranded fix long before the next restart.
 */
export const STRANDED_FIX_MIN_AGE_MS = 2 * 60_000;

export interface PrAuditServiceDeps {
  db: DrizzleDb;
  projectService: ProjectService;
  /** GitHub access for the audited PRs (any edition's `GitHubCredentials`). */
  github: Pick<GitHubCredentials, 'listPullRequests' | 'getPullRequest' | 'getPullRequestDiff'>;
  /**
   * Produces the review — CLI (default) or the Claude API. Resolved PER AUDIT,
   * not once at construction, so an owner switching the engine in Server Settings
   * takes effect on the very next audit without a restart. The resolved instance
   * is captured at the start of each `run()` and used for that whole audit, so a
   * mid-flight settings change never splits one audit across two engines.
   */
  resolveEngine: () => AuditEngine;
  /**
   * The commit an audit of `branch` would review — `origin/<branch>`, i.e. what
   * GitHub actually has. Null when it can't be resolved, in which case audit
   * freshness degrades to "always re-audit" rather than guessing.
   */
  resolveBranchHeadSha: (projectId: string, branch: string) => Promise<string | null>;
  /**
   * Whether a job is still doing work, i.e. whether its completion is still
   * coming. Consulted only by {@link PrAuditService.reconcileStrandedAudits},
   * to tell a fix round that is genuinely mid-flight from one whose settling
   * event was lost. Optional: absent, reconciliation treats every fix round as
   * finished, which is the correct reading at startup.
   */
  isJobActive?: (jobId: string) => boolean;
  /**
   * Whether the engine must review this pull request confined
   * (`AuditRunInput.confined`) — see `auditRunsConfined`. Absent: no audit is
   * confined.
   */
  confinesPr?: (projectId: string, pr: { jobId: string | null; headRef: string }) => boolean;
  emit: (audit: PrAudit) => void;
}

/** The stored stop note, or null when there is none or it does not parse. */
function parseAutoFixStop(raw: string | null | undefined): PrAuditAutoFixStop | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<PrAuditAutoFixStop>;
    return (v.reason === 'round_cap' || v.reason === 'no_changes') && typeof v.rounds === 'number' && typeof v.at === 'number'
      ? { reason: v.reason, rounds: v.rounds, at: v.at }
      : null;
  } catch {
    return null;
  }
}

export class PrAuditService {
  /** (projectId#prNumber) audits currently executing — second run() returns the running row. */
  private inFlight = new Set<string>();
  /**
   * Jobs whose CURRENT completion has been auto-audited, so the several
   * `job:change` events one completion produces don't double-run it.
   *
   * Scoped to a completion, NOT to the job: a RunHQ job completes once per round
   * of work and is reopened by the next chat message (`POST /channels/:id/agent`
   * flips it back to 'working'), so a job id that never leaves this set would
   * freeze the audit — and the "N issues" badge, and the finding set "Fix issues"
   * hands to the coder — at whatever the branch looked like on its FIRST
   * completion. The entry is therefore dropped the moment the job is seen in a
   * non-completed status; its next completion is new work and earns a new audit.
   */
  private autoAuditedJobs = new Set<string>();
  /**
   * Jobs reopened by "Fix issues" that owe a re-audit on their next completion.
   * The user explicitly asked to fix a specific audit, so this re-run fires
   * regardless of the project's `autoAuditEnabled` setting and bypasses the
   * one-shot `autoAuditedJobs` dedup (the job was already audited once before
   * the fix). Cleared as soon as the re-audit is dispatched.
   */
  private pendingReauditJobs = new Set<string>();
  /**
   * PRs (projectId#prNumber) that were asked for a fresh audit while one was
   * already running. Serving it concurrently isn't possible — one audit per PR —
   * so the demand is parked here and settled once the running audit lands, but
   * ONLY if the head actually moved past what that audit reviewed. That condition
   * is what keeps this from ping-ponging: a duplicate request for the same commit
   * costs nothing, while real new commits always get reviewed.
   */
  private rerunWhenSettled = new Set<string>();
  /**
   * (projectId#prNumber) → the PTY session a CLI engine is running the review
   * in, so an in-progress audit can be watched from the badge.
   *
   * Held in MEMORY, never in the `prAudits` row, and that is deliberate: a
   * terminal session id is process-local to this server. Persisted, it would
   * survive the restart that destroyed the session and hand the UI a button
   * that opens a terminal which no longer exists — or, worse, one the id has
   * since been recycled onto. Keeping it here means a restart forgets it, which
   * is exactly what is true. Entries are dropped when the audit settles.
   */
  private terminalSessions = new Map<string, AuditTerminalSession>();
  /** jobId → the one pending {@link recheckStrandedFixLater} timer for it. */
  private strandedFixRechecks = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private deps: PrAuditServiceDeps) {}

  private toAudit(row: PrAuditRow): PrAudit {
    let issues: PrAuditIssue[] = [];
    try {
      issues = row.issues ? (JSON.parse(row.issues) as PrAuditIssue[]) : [];
    } catch { /* corrupt JSON — surface as no issues rather than crash */ }
    // Only a RUNNING audit can have a live session. Guarding on status as well
    // as on the map means a leaked entry (an engine that reported a session and
    // then threw somewhere the settle path missed) can never advertise a
    // terminal on a finished audit.
    const terminal = row.status === 'running' ? this.terminalSessions.get(`${row.projectId}#${row.prNumber}`) : undefined;
    return {
      id: row.id,
      projectId: row.projectId,
      prNumber: row.prNumber,
      status: row.status,
      verdict: row.verdict ?? null,
      summary: row.summary ?? null,
      issues,
      error: row.error ?? null,
      trigger: row.trigger,
      jobId: row.jobId ?? null,
      headRef: row.headRef ?? null,
      headSha: row.headSha ?? null,
      model: row.model ?? null,
      terminalSessionId: terminal?.sessionId ?? null,
      terminalAgentId: terminal?.agentId ?? null,
      autoFixStopped: parseAutoFixStop(row.autoFixStopped),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  listForProject(projectId: string): PrAudit[] {
    const rows = this.deps.db.select().from(prAudits)
      .where(eq(prAudits.projectId, projectId))
      .all();
    return rows.map((r) => this.toAudit(r));
  }

  get(projectId: string, prNumber: number): PrAudit | null {
    const row = this.deps.db.select().from(prAudits)
      .where(and(eq(prAudits.projectId, projectId), eq(prAudits.prNumber, prNumber)))
      .get();
    return row ? this.toAudit(row) : null;
  }

  /**
   * Is there a persisted, still-'fixing' audit that names this job? This is the
   * DURABLE counterpart to the in-memory `pendingReauditJobs` set (see
   * maybeAuditForJob) — `markFixing` writes status='fixing' + jobId, so a lost
   * set never strands the audit on "Fixing…".
   */
  private hasFixingAuditForJob(projectId: string, jobId: string): boolean {
    return !!this.findFixingAuditForJob(projectId, jobId);
  }

  /**
   * Come back to an `idle` job whose 'fixing' row was still too fresh to read as
   * finished.
   *
   * Without this the age gate would trade one stranding for another: a fix that
   * genuinely finished inside the window emits its only idle transition there,
   * and `JobActivityMonitor` says nothing more about an already-idle job, so the
   * badge would sit until the next restart. One timer per job, cleared on fire,
   * so repeated idle events can't stack them up.
   */
  private recheckStrandedFixLater(job: Job, fixing: PrAudit): void {
    if (this.strandedFixRechecks.has(job.id)) return;
    const wait = Math.max(0, STRANDED_FIX_MIN_AGE_MS - (Date.now() - fixing.updatedAt)) + 1_000;
    const timer = setTimeout(() => {
      this.strandedFixRechecks.delete(job.id);
      // Re-read rather than trust the snapshot: the round may have finished
      // properly in the meantime (row no longer 'fixing'), or a NEW fix may have
      // been dispatched since, which resets the clock and earns its own grace.
      if (!job.projectId) return;
      const still = this.findFixingAuditForJob(job.projectId, job.id);
      if (!still || Date.now() - still.updatedAt < STRANDED_FIX_MIN_AGE_MS) return;
      if (this.deps.isJobActive?.(job.id)) return;
      console.log(`[PrAudit] job ${job.id} went idle and its fix round never reported back — auditing now`);
      this.runAutoAudit(job);
    }, wait);
    timer.unref?.();
    this.strandedFixRechecks.set(job.id, timer);
  }

  private findFixingAuditForJob(projectId: string, jobId: string): PrAudit | null {
    const row = this.deps.db.select().from(prAudits)
      .where(and(eq(prAudits.projectId, projectId), eq(prAudits.jobId, jobId), eq(prAudits.status, 'fixing')))
      .get();
    return row ? this.toAudit(row) : null;
  }

  /**
   * Start an audit for a PR. Returns the 'running' audit immediately; the
   * Claude call completes in the background and the final result is emitted
   * on the event bus (and readable via listForProject/get).
   */
  async run(projectId: string, prNumber: number, opts: { trigger: 'auto' | 'manual'; jobId?: string | null }): Promise<PrAudit> {
    const key = `${projectId}#${prNumber}`;
    const existing = this.get(projectId, prNumber);
    if (this.inFlight.has(key) && existing?.status === 'running') {
      // Only one audit per PR runs at a time, so this request cannot be served
      // now — but DROPPING it is the badge-freeze bug wearing a different hat.
      // The audit in flight is reviewing an OLDER commit; its verdict will land
      // stamped with that older head, the newer commits will never be reviewed,
      // and there is no completion left to trigger a re-run. Remember the demand
      // and settle it below.
      this.rerunWhenSettled.add(key);
      return existing;
    }

    const project = this.deps.projectService.get(projectId);
    const link = project?.github;
    if (!link) throw new Error('Project is not linked to a GitHub repository');
    // Resolve the engine ONCE for this whole audit — the run row's `model` stamp
    // and the actual review below must agree, so an owner flipping the engine
    // mid-audit can't split it across two. The next audit picks up the change.
    const engine = this.deps.resolveEngine();
    // Surface a misconfigured engine to the CALLER, before any row is written —
    // a 4xx on the request beats a stored 'error' audit the user has to go read.
    engine.assertAvailable();

    const now = Date.now();
    const running: PrAudit = {
      id: existing?.id ?? ids.prAudit(),
      projectId,
      prNumber,
      status: 'running',
      verdict: null,
      summary: null,
      issues: [],
      error: null,
      trigger: opts.trigger,
      jobId: opts.jobId ?? null,
      headRef: null,
      model: engine.model,
      // A previous run's session is dead by now; the engine reports this run's
      // (if it has one) once it exists.
      terminalSessionId: null,
      terminalAgentId: null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.terminalSessions.delete(key);
    this.upsert(running);
    this.deps.emit(running);

    this.inFlight.add(key);
    void this.execute(running, engine, linkRepoRef(link))
      .catch((err) => {
        // execute() persists its own errors; this guards the persistence path itself.
        console.error(`[PrAudit] audit ${projectId}#${prNumber} failed irrecoverably:`, err);
      })
      .finally(() => {
        // Release BEFORE the re-check, or the re-run would short-circuit on its own guard.
        this.inFlight.delete(key);
        void this.rerunIfHeadMoved(key, projectId, prNumber, link, opts.jobId ?? null)
          .catch((err) => console.warn(`[PrAudit] post-audit head re-check for ${key} failed:`, err));
      });

    return running;
  }

  /**
   * Auto-audit hook — called on every job:change. When a job finishes
   * ('completed') on a branch with an open PR in an auto-audit project, run
   * the audit. The PR may be opened by the BE push handler moments after the
   * job completes, so a missing PR gets one delayed retry.
   */
  maybeAuditForJob(job: Job): void {
    // A job that is no longer 'completed' has been reopened — by the next chat
    // message, by a follow-up dispatch, by a resume. Its next completion is a
    // fresh round of work, so retire the dedup entry for the completion that
    // just ended (see `autoAuditedJobs`).
    if (job.status !== 'completed') {
      // ...with one exception, and it is the "Fixing… forever" bug. A fix round
      // does not always pass through 'completed' on its way out: an agent that
      // simply goes quiet lands on 'idle', and the stale-completed sweep in
      // server.ts rewrites `completed` → `idle` 24h later and RE-EMITS
      // `job:change`. Both arrive here as "not completed", and returning would
      // drop the one durable signal saying a re-audit is still owed — leaving
      // the badge spinning on a promise nothing will ever keep.
      //
      // Only 'idle' qualifies. 'working' / 'running' / 'queued' / 'needs_help'
      // are a round still in progress, and auditing there would review the fix
      // half-written.
      //
      // And 'idle' alone is NOT proof the round ended, which is why the age gate
      // below exists. `JobActivityMonitor` (CHECK_INTERVAL_MS = 3s) flips a job
      // straight to idle when it is 'working' with `mostRecentAt === 0` — "set to
      // working externally but no tool session ever produced output" — which is
      // precisely a fix that has been dispatched and has not started talking yet.
      // Acting on that would audit the UNCHANGED head, `settleUnchangedHead` would
      // file the old findings as final, and clearing `pendingReauditJobs` would
      // stop the real completion from ever re-auditing. A row that has sat in
      // 'fixing' past this age is stranded; one marked seconds ago is just quiet.
      const fixing = job.status === 'idle' && job.projectId
        ? this.findFixingAuditForJob(job.projectId, job.id)
        : null;
      if (fixing && Date.now() - fixing.updatedAt >= STRANDED_FIX_MIN_AGE_MS) {
        this.runAutoAudit(job);
        return;
      }
      // A fresh 'fixing' row keeps its claim: return WITHOUT retiring the dedup
      // entry, so the completion that is still coming is still owed — but come
      // BACK. `JobActivityMonitor` emits nothing further once a job is idle, so
      // simply dropping this event would strand a fix that genuinely finished
      // inside the age window until the next restart, which is the very bug
      // this whole path exists to end.
      if (fixing) {
        this.recheckStrandedFixLater(job, fixing);
        return;
      }
      this.autoAuditedJobs.delete(job.id);
      return;
    }
    this.runAutoAudit(job);
  }

  /**
   * Explicit "this work is ready for review" trigger. `ready-for-review` is the
   * AUTHORITATIVE signal that a round of work is done, so the audit runs as a
   * DIRECT consequence of that call — it does NOT re-read the job's mutable
   * `status` the way {@link maybeAuditForJob} does. That decoupling is the point:
   * a job-activity watchdog can clobber the status to `needs_help` in the gap
   * between the route setting it 'completed' and the deferred `job:change` event
   * being processed, and the status-gated event path would then silently skip
   * the audit. The ready signal cannot be second-guessed by a field another
   * subsystem can change.
   *
   * Idempotent with the `job:change` → maybeAuditForJob path (which stays, for
   * the other completion sources — the agent's job_status tool, a user marking
   * done, the reaper): both funnel through {@link runAutoAudit}, which claims the
   * per-completion `autoAuditedJobs` slot SYNCHRONOUSLY before any async work, so
   * whichever fires first runs the single audit and the other is a no-op. All the
   * existing gates — `autoAuditEnabled`, the fix-flow re-audit, the head-freshness
   * skip, the 45s PR-not-open-yet retry — are shared verbatim.
   */
  auditForReadyJob(job: Job): void {
    this.runAutoAudit(job);
  }

  /**
   * The shared body of both auto-audit triggers, past the status gate. Reads only
   * `projectId` / `gitBranch` (never `status`), so it is safe to reach directly
   * from the status-independent ready trigger as well as from the event path.
   */
  private runAutoAudit(job: Job): void {
    if (!job.projectId || !job.gitBranch) return;
    // A job reopened by "Fix issues" owes a re-audit on this completion — it
    // fires even when auto-audit is off. The in-memory set is backed by the
    // DURABLE 'fixing' audit row (markFixing persists status='fixing' + jobId):
    // if the set was lost — server restart, the frequent Fly workspace
    // stop/resume, or an event-ordering race — the persisted row still owes the
    // re-audit, so a completed fix never strands the audit on "Fixing…".
    const owesReaudit = this.pendingReauditJobs.has(job.id) || this.hasFixingAuditForJob(job.projectId, job.id);
    if (this.autoAuditedJobs.has(job.id) && !owesReaudit) return;
    const project = this.deps.projectService.get(job.projectId);
    const link = project?.github;
    if (!link) return;
    if (!link.autoAuditEnabled && !owesReaudit) return;
    this.pendingReauditJobs.delete(job.id);
    this.autoAuditedJobs.add(job.id);

    const branch = job.gitBranch;
    const projectId = job.projectId;

    const attempt = async (isRetry: boolean): Promise<void> => {
      const pulls = await this.deps.github.listPullRequests(linkRepoRef(link), 'open');
      const pr = pulls.find((p) => p.headRef === branch);
      if (pr) {
        // An audit is a function of the PR's diff, so a completion that pushed
        // nothing has nothing new to review: the stored audit already describes
        // this exact commit. Skipping is not just a saved model call — re-running
        // would hand back the identical findings, and the auto-fix loop would
        // feed them to the coder all over again.
        //
        // The head comes from GitHub's PR (the listing above), so an outside push
        // to the branch is seen as new work even though this workspace's local
        // refs never moved.
        const headSha = await this.resolveHead(projectId, pr);
        const stored = this.get(projectId, pr.number);
        if (headSha && stored?.headSha === headSha && stored.status !== 'error') {
          this.settleUnchangedHead(stored, headSha);
          return;
        }
        await this.run(projectId, pr.number, { trigger: 'auto', jobId: job.id });
        return;
      }
      if (!isRetry) {
        setTimeout(() => {
          void attempt(true).catch((err) => {
            console.warn(`[PrAudit] auto-audit retry for job ${job.id} failed:`, err);
            releaseOwedFix();
          });
        }, AUTO_RETRY_DELAY_MS);
      } else {
        console.log(`[PrAudit] job ${job.id} completed on ${branch} but no open PR found — skipping auto-audit`);
        releaseOwedFix();
      }
    };

    // Every way this can end without an audit has to hand the badge back, or the
    // 'fixing' row it was going to settle spins until the next restart. The PR
    // merging or closing DURING the fix reaches the no-open-PR branch above; a
    // GitHub outage reaches the catch below. Both used to only log.
    const releaseOwedFix = (): void => {
      if (!owesReaudit) return;
      const stranded = this.findFixingAuditForJob(projectId, job.id);
      if (!stranded) return;
      console.log(`[PrAudit] no audit could be run for ${projectId}#${stranded.prNumber} — restoring the findings its fix round never resolved`);
      this.finish({ ...stranded, status: 'completed' });
    };

    void attempt(false).catch((err) => {
      console.warn(`[PrAudit] auto-audit for job ${job.id} failed:`, err);
      releaseOwedFix();
    });
  }

  /**
   * An audit finished while another had been asked for. Review the new head if —
   * and only if — the branch has actually moved past the commit we just reviewed.
   *
   * Without this, a push that lands mid-audit is lost for good: the audit in
   * flight is reviewing the OLD commit, the completion for the new one is turned
   * away by the one-audit-per-PR guard, and no further completion is coming, so
   * the badge sits on a verdict for code the branch no longer has.
   */
  private async rerunIfHeadMoved(
    key: string,
    projectId: string,
    prNumber: number,
    link: { installationId?: number | null; repoOwner: string; repoName: string },
    jobId: string | null,
    isRetry = false,
  ): Promise<void> {
    if (!this.rerunWhenSettled.has(key)) return;
    const stored = this.get(projectId, prNumber);
    // A newer audit is already in flight (a retry can land after one started): its
    // own settle will re-check the head, so leave the demand for it rather than
    // consuming it here.
    if (stored?.status === 'running') return;
    // 'error' is already retryable; 'fixing' owes its re-audit to the fix job's
    // completion. Only a settled verdict can be out of date.
    if (stored?.status !== 'completed') { this.rerunWhenSettled.delete(key); return; }

    // Hold the demand across BOTH fallible steps — listing the PR and resolving its
    // head (which, against an older cloud API with no `headSha`, falls back to local
    // git and can come back null). Dropping it after either is precisely how the
    // badge freezes: the audit that just landed reviewed the OLD commit, and this is
    // the last thing that knows the branch has moved on. Retry once, then give up
    // loudly rather than silently.
    let pr: RepoPullRequest | undefined;
    let current: string | null = null;
    try {
      // The one PR by number — a single GitHub read, not a listing of the repo's PRs.
      const found = await this.findPullRequest(linkRepoRef(link), prNumber);
      // No such PR, or no longer open (merged / closed) → there is nothing left to
      // re-audit. That is a settled answer, not a failure: drop the demand.
      if (!found || found.state !== 'open') { this.rerunWhenSettled.delete(key); return; }
      pr = found;
      current = await this.resolveHead(projectId, pr);
      if (!current) throw new Error(`could not resolve the head of ${pr.headRef}`);
    } catch (err) {
      if (!isRetry) {
        console.warn(`[PrAudit] head re-check for ${key} failed; retrying in ${AUTO_RETRY_DELAY_MS}ms:`, err);
        setTimeout(() => {
          void this.rerunIfHeadMoved(key, projectId, prNumber, link, jobId, true)
            .catch((e) => console.warn(`[PrAudit] head re-check retry for ${key} failed:`, e));
        }, AUTO_RETRY_DELAY_MS);
        return;
      }
      this.rerunWhenSettled.delete(key);
      console.warn(`[PrAudit] head re-check for ${key} failed twice — the stored audit may describe an older commit:`, err);
      return;
    }

    if (current === stored.headSha) {
      this.rerunWhenSettled.delete(key); // same commit → nothing new to review; settled
      return;
    }

    console.log(`[PrAudit] ${key} advanced to ${current.slice(0, 7)} while its audit was running — reviewing the new head`);
    // Consume the demand, then re-arm it if the re-audit never got going. `run()`
    // can throw (project unlinked, no API endpoint), and losing the demand there
    // would leave the badge describing the older commit with nothing left to correct
    // it. (If `run()` instead finds an audit already in flight it re-arms the demand
    // itself, so that newer audit's own settle picks the head check up.)
    this.rerunWhenSettled.delete(key);
    try {
      await this.run(projectId, prNumber, { trigger: 'auto', jobId });
    } catch (err) {
      this.rerunWhenSettled.add(key);
      throw err;
    }
  }

  /**
   * Settle every audit this process finds already non-terminal, because nothing
   * else can.
   *
   * `running` and `fixing` are both PROMISES kept in memory: `running` by the
   * in-flight review, `fixing` by the fix job's completion event. A process that
   * exits — a restart, the frequent Fly workspace stop/resume, a crash — takes
   * both with it, but the ROW survives, and the badge goes on spinning against a
   * promise no one is left to keep. That is why restarting the workspace never
   * cleared the reported "Fixing…" chip: restarting is what strands them, not
   * what recovers them. Startup is therefore the one moment that can tell a live
   * promise from an abandoned one, because at startup none are live.
   *
   * Each state settles into the terminal state that gives the user the right
   * next move:
   * - `running` → `error`, the retryable one, so the PR offers a re-audit button
   *   instead of a spinner. The review died mid-flight and was never recorded.
   * - `fixing` → `completed`, carrying the findings it has held all along. This
   *   is exactly {@link settleUnchangedHead}'s reasoning: nothing is going to
   *   arrive to re-review this, and the findings demonstrably still apply, so
   *   show them rather than a promise of a fix that already fell through.
   *
   * A fix round whose job is still working is left alone — its completion is
   * still coming and will settle the audit itself.
   *
   * It repairs the rows SILENTLY — `settleRow`, not `finish`. This is the whole
   * difference between a repair and a verdict, and it is load-bearing:
   * `AutoGithubFollowupService.onAuditChange` dispatches the coder at every
   * `pr-audit:change` carrying completed + fail + issues, and its loop guards
   * (`fixedHeads`, `fixRounds`, `fixStopNotified`) are in-memory Maps that the
   * restart stranding this row has just wiped. Announcing a settled 'fixing' row
   * would therefore re-dispatch a fix with the round cap reading 0 and the
   * same-head guard empty — on every single boot. Its own docs name the 'fixing'
   * status as the thing that stops onAuditChange re-firing; undoing that status
   * out loud undoes the guard.
   *
   * Nothing is lost by staying quiet. This runs at STARTUP, before any client is
   * connected to receive a push, and the job list re-fetches audits per project
   * on focus/visibility — so the badge clears the moment the user next looks.
   * Startup-only for that reason: called later, a live client would go stale.
   */
  async reconcileStrandedAudits(): Promise<void> {
    const rows = this.deps.db.select().from(prAudits).all();
    for (const row of rows) {
      const audit = this.toAudit(row);
      if (audit.status !== 'running' && audit.status !== 'fixing') continue;
      // This process owns it — it is a live promise, not an abandoned one. Never
      // true at startup; it makes the sweep safe to call at any other time too.
      if (this.inFlight.has(`${audit.projectId}#${audit.prNumber}`)) continue;

      if (audit.status === 'fixing') {
        if (audit.jobId && this.deps.isJobActive?.(audit.jobId)) continue;
        // Did that fix round actually push? The answer decides which settle is
        // honest, and getting it wrong is its own bug: a fix that DID land leaves
        // findings describing code that no longer exists, and filing those as a
        // completed 'fail' tells the user their fixed branch is still broken —
        // with no re-audit coming to correct it (auto-audit may well be off).
        const current = audit.headRef && audit.headSha
          ? (await this.deps.resolveBranchHeadSha(audit.projectId, audit.headRef).catch(() => null))
          : null;
        // Restoring the findings requires POSITIVE proof they still describe the
        // branch. "Unknowable" is not "unchanged": a null head (never stamped, a
        // branch deleted after merge, git momentarily unreadable) means we cannot
        // tell whether that fix landed, and guessing "it didn't" files findings
        // about a commit that may no longer exist as the current verdict — with
        // no re-audit coming to correct it. Only a head we can read AND that
        // matches earns the findings back; everything else gets the retryable
        // state, which asks rather than asserts.
        if (current && current === audit.headSha) {
          console.log(`[PrAudit] ${audit.projectId}#${audit.prNumber} was left mid-fix and pushed nothing — restoring the findings it never resolved`);
          this.settleRow({ ...audit, status: 'completed' });
          continue;
        }
        console.log(`[PrAudit] ${audit.projectId}#${audit.prNumber} was left mid-fix at an unconfirmed head (stored ${audit.headSha?.slice(0, 7) ?? 'none'}, now ${current?.slice(0, 7) ?? 'unknown'}) — marking it retryable rather than filing findings that may describe an older commit`);
        this.settleRow({
          ...audit,
          status: 'error',
          error: 'A fix was in flight when the workspace restarted, and where the branch ended up could not be confirmed. Re-run the review to see where it stands.',
        });
        continue;
      }
      console.log(`[PrAudit] ${audit.projectId}#${audit.prNumber} was left mid-review by a previous process — marking it retryable`);
      this.settleRow({
        ...audit,
        status: 'error',
        error: 'The review was interrupted before it finished (the workspace restarted). Run it again.',
      });
    }
  }

  /**
   * The completion produced no new commits, so the stored audit still stands.
   * The only thing that must change is a 'fixing' badge: that fix round pushed
   * nothing, so nothing will ever arrive to re-audit it, and leaving it there
   * strands the chip on "Fixing…" forever. Settle it back onto the findings it
   * has been carrying all along — they demonstrably still apply.
   */
  private settleUnchangedHead(stored: PrAudit, headSha: string): void {
    if (stored.status !== 'fixing') return;
    console.log(`[PrAudit] fix round for ${stored.projectId}#${stored.prNumber} pushed nothing (head still ${headSha.slice(0, 7)}) — restoring the findings it left unresolved`);
    this.finish({ ...stored, status: 'completed' });
  }

  /**
   * The commit an audit of `pr` reviews.
   *
   * GitHub's own `head.sha` is AUTHORITATIVE and always preferred: it is the only
   * answer that stays correct when a commit reaches the PR branch from outside
   * this workspace (a GitHub web edit, another machine, a second workspace on the
   * same repo). The workspace's `origin/<branch>` only moves when THIS workspace
   * pushes or fetches, so trusting it would let an outside push go unaudited
   * behind the "unchanged head" skip.
   *
   * Local git is the fallback for one reason only: version skew. A workspace can
   * run against a cloud API older than `RepoPullRequest.headSha`, and there an
   * approximate head beats no head (which would disable the freshness guard and
   * re-review every completion).
   */
  private async resolveHead(projectId: string, pr: RepoPullRequest): Promise<string | null> {
    if (pr.headSha) return pr.headSha;
    return this.headShaOf(projectId, pr.headRef);
  }

  /** Best-effort branch head; a git failure must never take an audit down with it. */
  private async headShaOf(projectId: string, branch: string): Promise<string | null> {
    try {
      return await this.deps.resolveBranchHeadSha(projectId, branch);
    } catch (err) {
      console.warn(`[PrAudit] could not resolve the head of ${branch}:`, err);
      return null;
    }
  }

  /**
   * Mark a failing audit as being fixed. Called by the "Fix issues" route once
   * it has reopened `jobId` and dispatched the coder: the badge flips to
   * "Fixing…" immediately (the verdict / summary / issues are kept so the
   * report still shows what is being worked), and the job is queued for a
   * re-audit on its next completion (see maybeAuditForJob → pendingReauditJobs).
   *
   * No-op unless the current audit is a completed, failing one — we never
   * downgrade a running/passed/errored audit into 'fixing'.
   */
  /**
   * Auto-fix gave up on the PR's failing verdict (round cap, or a round that
   * pushed nothing): record it on the audit and tell viewers. No-op unless the
   * current audit is that completed, failing one.
   */
  markAutoFixStopped(projectId: string, prNumber: number, stop: PrAuditAutoFixStop): PrAudit | null {
    const existing = this.get(projectId, prNumber);
    if (!existing || existing.status !== 'completed' || existing.verdict !== 'fail') return null;
    const stopped: PrAudit = { ...existing, autoFixStopped: stop, updatedAt: Date.now() };
    this.upsert(stopped);
    this.deps.emit(stopped);
    return stopped;
  }

  markFixing(projectId: string, prNumber: number, jobId: string): PrAudit | null {
    const existing = this.get(projectId, prNumber);
    if (!existing || existing.status !== 'completed' || existing.verdict !== 'fail') return null;
    this.pendingReauditJobs.add(jobId);
    const fixing: PrAudit = { ...existing, status: 'fixing', jobId, updatedAt: Date.now() };
    this.upsert(fixing);
    this.deps.emit(fixing);
    return fixing;
  }

  /**
   * A job was deleted — clear it from every audit that names it. Left in place,
   * the dangling id outlives the job everywhere the audit travels (the cloud
   * mirror, the Home cockpit's "View job" link) and points at a session that no
   * longer exists, while "Fix issues" simultaneously reports that no job is
   * linked. Each cleared audit is emitted so the WS badge and the cloud mirror
   * follow. An audit mid-'fixing' on the deleted job settles back to
   * 'completed' with its findings intact: the completion that would have
   * re-audited it is never coming, and stranding the chip on "Fixing…" forever
   * is the same failure settleUnchangedHead exists to prevent.
   */
  detachJob(jobId: string): PrAudit[] {
    this.pendingReauditJobs.delete(jobId);
    this.autoAuditedJobs.delete(jobId);
    const rows = this.deps.db.select().from(prAudits)
      .where(eq(prAudits.jobId, jobId))
      .all();
    return rows.map((row) => {
      const audit = this.toAudit(row);
      const detached: PrAudit = {
        ...audit,
        jobId: null,
        status: audit.status === 'fixing' ? 'completed' : audit.status,
        updatedAt: Date.now(),
      };
      this.upsert(detached);
      this.deps.emit(detached);
      return detached;
    });
  }

  // ── internals ───────────────────────────────────────────────────────────────

  private upsert(audit: PrAudit): void {
    const values = {
      id: audit.id,
      projectId: audit.projectId,
      prNumber: audit.prNumber,
      status: audit.status,
      verdict: audit.verdict,
      summary: audit.summary,
      issues: JSON.stringify(audit.issues),
      error: audit.error,
      trigger: audit.trigger,
      jobId: audit.jobId,
      headRef: audit.headRef,
      headSha: audit.headSha ?? null,
      model: audit.model,
      // Only a failing verdict can carry it: a re-run, a fix round, a pass or
      // an error all start clean.
      autoFixStopped: audit.status === 'completed' && audit.verdict === 'fail' && audit.autoFixStopped
        ? JSON.stringify(audit.autoFixStopped)
        : null,
      createdAt: audit.createdAt,
      updatedAt: audit.updatedAt,
    };
    this.deps.db.insert(prAudits).values(values)
      .onConflictDoUpdate({ target: [prAudits.projectId, prAudits.prNumber], set: values })
      .run();
  }

  /** The PR numbered `prNumber`, or null when the repo has none (GitHub's 404); every other failure throws. */
  private async findPullRequest(repo: RepoRef, prNumber: number): Promise<RepoPullRequest | null> {
    try {
      return await this.deps.github.getPullRequest(repo, prNumber);
    } catch (err) {
      if ((err as { status?: number })?.status === 404) return null;
      throw err;
    }
  }

  private async execute(audit: PrAudit, engine: AuditEngine, repo: RepoRef): Promise<void> {
    try {
      // Fetched by number in any state, so a just-merged/closed PR can still be
      // audited on demand — one GitHub read, not a listing of the repo's PRs.
      const pr = await this.findPullRequest(repo, audit.prNumber);
      if (!pr) throw new Error(`Pull request #${audit.prNumber} not found`);

      // Pin the head BEFORE the diff fetch and the (up to 2-minute) model call.
      // Resolving it afterwards would let a push that lands mid-review stamp the
      // findings with a commit they never looked at — and the next completion,
      // seeing that head already "audited", would skip and freeze the badge on a
      // verdict for code nobody reviewed. Recording a slightly OLD head is safe
      // in a way recording a NEW one is not: it fails toward re-auditing.
      const headSha = await this.resolveHead(audit.projectId, pr);

      const diff = await this.deps.github.getPullRequestDiff(repo, audit.prNumber);
      const result = await engine.run({
        projectId: audit.projectId,
        pr,
        patch: diff.patch ?? '',
        onTerminalSession: (session) => this.attachTerminalSession(audit.projectId, audit.prNumber, session),
        confined: this.deps.confinesPr?.(audit.projectId, { jobId: audit.jobId, headRef: pr.headRef }) ?? false,
      });

      this.finish({
        ...audit,
        status: 'completed',
        verdict: result.verdict,
        summary: result.summary,
        issues: result.issues,
        error: null,
        headRef: pr.headRef,
        headSha,
      });
    } catch (err) {
      this.finish({
        ...audit,
        status: 'error',
        verdict: null,
        error: err instanceof Error ? err.message : 'Audit failed',
      });
    }
  }

  /**
   * The engine has a terminal running this review. Remember it and re-emit the
   * running audit so the badge — which is already on screen showing "Auditing…"
   * — turns into a link into that terminal without waiting for the verdict.
   *
   * Nothing is written to the database: see `terminalSessions`.
   */
  private attachTerminalSession(projectId: string, prNumber: number, session: AuditTerminalSession): void {
    this.terminalSessions.set(`${projectId}#${prNumber}`, session);
    // Read the audit back rather than patching the caller's object, so a run
    // that has already been superseded (a newer audit replaced the row) emits
    // the CURRENT state and `toAudit`'s running-only guard decides whether the
    // session is advertised at all.
    const current = this.get(projectId, prNumber);
    if (current) this.deps.emit(current);
  }

  /**
   * Write a settled audit, without announcing it.
   *
   * Split from {@link finish} for {@link reconcileStrandedAudits}, which must
   * repair a row WITHOUT the announcement — see the reasoning there.
   */
  private settleRow(audit: PrAudit): PrAudit {
    // The run is over, so its terminal is either gone or about to be. Dropping
    // the handle here — on the one path every settled audit goes through — is
    // what keeps a finished audit from ever offering a dead session to open.
    this.terminalSessions.delete(`${audit.projectId}#${audit.prNumber}`);
    const final = { ...audit, terminalSessionId: null, terminalAgentId: null, updatedAt: Date.now() };
    this.upsert(final);
    return final;
  }

  private finish(audit: PrAudit): void {
    this.deps.emit(this.settleRow(audit));
  }
}
