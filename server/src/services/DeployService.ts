/**
 * DeployService — owns the Deploy tab's run lifecycle.
 *
 * A deploy runs a project's configured shell command for an environment as a
 * one-shot PTY session (reusing TerminalSessionManager so output streams to the
 * client over the existing `terminal:output`/`terminal:exit` WebSocket bridge),
 * records the run in the project's deploy history, and — when the environment
 * opts in — transitions tasks linked to merged tickets included in the deploy to
 * a configured target status.
 *
 * The branch is NOT checked out: the command runs against the working tree as-is
 * (so it never clobbers uncommitted work). The configured branch is used to
 * resolve the deployed commit (`git rev-parse <branch>`) and to scan the
 * merged-ticket range for the auto-update.
 */
import * as fs from 'fs';
import { ids } from '@runhq/server-shared';
import type {
  AutomaticDeployInfo,
  DeployAudit,
  DeployAuditRun,
  DeployConfig,
  DeployEnvironment,
  DeployInputWait,
  DeployPendingPreview,
  DeployRecord,
  DeployTicketKind,
  Job,
  JobArchiveReason,
  Project,
  QueuedDeploy,
  RepoBranchStatus,
  Todo,
} from '@runhq/server-protocol';
import { closeOutDeployAudits, deployAuditAnswerOutcome, deployProjectAuditReview, deployAuditSkipToggleable, deployWaitsForAuditJob, isJobDeployAudit, sanitizeDeployAuditResult, defaultDeployAuditIds, lastDeployAuditPass, deployAuditOutcomeBlocks, deployAuditsForEnvironment, isDeployTicketKind, closesFinishedJobs, deployEnvironmentBranch, isDeployedStatus, isJobKeptFromAutomaticArchive, isStagedForDeploy, makeDeployedStatus, promotesTasks, todoStatusRank, withQueuedDeploy, withoutQueuedDeploy } from '@runhq/server-protocol';
import { runGit, runGitSync, GitError } from './git/gitExec.js';
import type { ProjectService } from './TankService.js';
import type { TerminalInputWait, TerminalSessionManager } from './TerminalSessionManager.js';
import type { JobService } from './JobService.js';
import type { CanonicalTaskExecutionStateService } from './CanonicalTaskExecutionStateService.js';
import type { WorkspaceTaskReadService } from './WorkspaceTaskReadService.js';
import type { TaskStore } from '../edition/contracts.js';
import type { ProjectSecretsService } from './secrets/ProjectSecretsService.js';
import type { ProjectRepoService } from './repo/ProjectRepoService.js';
import type { JobCoderMidTurn } from './jobCoderTurn.js';
import type { TestResultParser } from './TestResultParser.js';
import type { DeployFailureSummarizer } from './DeployFailureSummarizer.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';
import { toActivityLogEntry } from './activityLogEntry.js';
import { DeployAuditRunError, inlineIncompleteWhy, type DeployAuditRunner } from './deployAudits/DeployAuditRunner.js';
import type { DeployAuditJobs } from './deployAudits/DeployAuditJobs.js';
import type { DeployAuditJobReview } from './deployAudits/deployAuditJobBrief.js';
import type { DeployAuditReviewBase } from './deployAudits/deployAuditPrompt.js';

/** Trailing bytes of deploy output captured into history for later review. */
const LOG_TAIL_BYTES = 16 * 1024;
/** How far back to scan for merged tickets when there's no prior deploy anchor. */
const FIRST_DEPLOY_SCAN_LIMIT = 50;
/**
 * Grace period after an interrupt's SIGINT (Ctrl+C) before the deploy PTY is
 * hard-killed. Gives the command's own trap/cleanup handlers a chance to run;
 * a process that ignores SIGINT is force-terminated once this elapses.
 */
const CANCEL_ESCALATE_MS = 5_000;
/**
 * Signal number for SIGINT. A deploy PTY that dies from SIGINT was interrupted
 * by a human, so the run is a halt — never a failure and emphatically never a
 * success. This is the backstop arm of the halt check: the authoritative signals
 * are the Stop button's `cancelling` entry and the PTY's own record of a typed
 * Ctrl+C, both captured BEFORE the process exits — a command that traps SIGINT
 * leaves nothing in its exit status to detect.
 */
const SIGINT = 2;
/** Longest question carried on a run's `waitingForInput` — one line, not a screen. */
const DEPLOY_PROMPT_MAX = 240;
/** The log line of a run the server's own shutdown cut off with no output of its own to keep. */
const SHUTDOWN_NOTE = '[deploy interrupted — the workspace server shut down]';
/**
 * How long a deploy waits for a gating audit's job to report. A whole-project
 * review takes as long as it takes, but an environment cannot be held forever
 * by a job nobody is watching (stuck on a question at night). Past this the
 * deploy stops waiting and fails; the job goes on, and its report still lands
 * on the run — a pass then counts for the audit's cooldown like any other.
 */
export const DEFAULT_DEPLOY_AUDIT_JOB_WAIT_MS = 4 * 60 * 60_000;

/** Why a `runhq audit report` was refused — the CLI prints the message to the coder. */
export class DeployAuditReportError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
    this.name = 'DeployAuditReportError';
  }
}

/** What a deploy's wait on an audit job ended with. */
type AuditJobWait = 'reported' | 'ended' | 'timeout' | 'cancelled' | 'shutdown';

/**
 * Replace any occurrence of a project secret value in captured deploy output
 * with `[redacted]` before it is persisted to the project row. The deploy log
 * is otherwise stored verbatim, so a command that echoes a token (or a tool
 * that prints it) would leak it into a durable, exportable record.
 */
function redactSecrets(text: string, secretValues: string[]): string {
  let out = text;
  for (const value of secretValues) {
    if (!value) continue;
    out = out.split(value).join('[redacted]');
  }
  return out;
}

/**
 * The slice of a deploy record its ticket promotions are attributed to: which
 * run made the change, and who started that run. `triggeredByUserId` is null
 * for a run with no acting user (a token without one), which keeps the
 * promotion a system action rather than pinning it on nobody.
 */
export type DeployAttribution = Pick<DeployRecord, 'id' | 'triggeredByUserId' | 'triggeredByUserName'>;

/** What a `changes` audit reviews from: the commit it last passed on, else the environment's last deploy. */
function auditReviewBase(lastPassedSha: string | null, lastDeployedSha: string | null): DeployAuditReviewBase | null {
  if (lastPassedSha) return { sha: lastPassedSha, since: 'audit' };
  return lastDeployedSha ? { sha: lastDeployedSha, since: 'deploy' } : null;
}

/**
 * The environment as it deploys: its branch resolved through
 * {@link deployEnvironmentBranch}, so a blank Branch reads as the project's
 * base everywhere this service uses it — the run's DEPLOY_BRANCH and record,
 * the commit it shipped, the merged-branch scan range and the landed check.
 */
function configuredEnvironment(
  project: { baseBranch?: string | null; deployConfig?: { environments?: DeployEnvironment[] } | null },
  environmentId: string,
): DeployEnvironment | null {
  const env = project.deployConfig?.environments?.find((e) => e.id === environmentId);
  if (!env) return null;
  return { ...env, branch: deployEnvironmentBranch(env, project) ?? '' };
}

/** The key of an environment's queued deploy in {@link DeployService}'s bookkeeping. */
function queueKey(projectId: string, environmentId: string): string {
  return `${projectId}\0${environmentId}`;
}

/** Raised for caller-facing failures (bad config, missing folder) → mapped to 4xx. */
export class DeployError extends Error {
  constructor(
    message: string,
    readonly status: number = 400,
  ) {
    super(message);
    this.name = 'DeployError';
  }
}

export interface DeployServiceDeps {
  serverId: string;
  projectService: ProjectService;
  terminalManager: TerminalSessionManager;
  eventBus: ServerEventBus;
  /** Optional — auto task-status update is skipped when absent. */
  jobService?: JobService;
  taskReadService?: WorkspaceTaskReadService;
  /** Optional — stamps the deploy anchor (`deployed_at`) as tasks are promoted. */
  executionStateService?: CanonicalTaskExecutionStateService;
  canonicalTaskApi?: TaskStore;
  projectSecretsService?: ProjectSecretsService;
  /**
   * Optional — the two decisions that need a branch's own merge signal are
   * skipped when absent: the auto-close of fully-merged jobs, and the merged-
   * branch safety net's `merged` write (see {@link DeployService.landedBranches}).
   */
  repoService?: ProjectRepoService;
  /**
   * Optional — why a job's coder is mid-turn right now, or null. The auto-close
   * of fully-merged jobs asks it before every archive: a job's status can read
   * `completed` while its coder is still working (see jobCoderTurn.ts).
   */
  coderMidTurn?: JobCoderMidTurn;
  /**
   * Optional — the lease that keeps the workspace's base sync from moving the
   * checkout while a run tests and deploys it (see `DeployCheckoutGuard`).
   * Without it a merge landing mid-run fast-forwards the files under the run.
   */
  checkoutGuard?: DeployCheckoutLease;
  /**
   * Optional — runs the audit phase (see deployAudits.ts). Without it a run
   * asked for audits is refused rather than deployed unaudited.
   */
  auditRunner?: Pick<DeployAuditRunner, 'plan' | 'run'>;
  /**
   * Optional — runs whole-project audits as jobs (DeployAuditJobs). Without it
   * such an audit records an error rather than falling back to a skim.
   * Set post-construction (setAuditJobs): the job machinery is wired after this.
   */
  auditJobs?: Pick<DeployAuditJobs, 'start' | 'stop' | 'finish'>;
  /** The job behind an id (the audit jobs' lifecycle); optional for tests that run no audit jobs. */
  getJob?: (jobId: string) => Pick<Job, 'id' | 'projectId' | 'endedAt' | 'archivedAt'> | null | undefined;
  /** Bound on a deploy's wait for an audit job's report; default {@link DEFAULT_DEPLOY_AUDIT_JOB_WAIT_MS}. */
  auditJobWaitMs?: number;
}

/** Everything the phases after the first need to carry on the run. */
interface RunContext {
  projectId: string;
  recordId: string;
  env: DeployEnvironment;
  folder: string;
  env_: Record<string, string>;
  secretValues: string[];
  agentId: string;
  userId?: string | null;
  /** The audits this run runs, in order (snapshots of the config at trigger). */
  audits: DeployAudit[];
}

/** What a deploy run needs of `DeployCheckoutGuard`. */
export interface DeployCheckoutLease {
  acquire(runId: string, folder: string): void;
  release(runId: string): void;
  isMoving(folder: string): boolean;
  whenNotMoving(folder: string): Promise<void>;
}

/** An audit job whose report is recorded (DeployService.reportedAuditJobs). */
export interface ReportedAuditJob {
  jobId: string;
  projectId: string;
  reportedAt: number;
  auditName: string;
  /** The latest deploy its report is recorded on. */
  deployId: string;
  deployStartedAt: number;
  environmentName: string;
}

export class DeployService {
  constructor(private deps: DeployServiceDeps) {}

  /**
   * Deploy sessions with a halt in flight, keyed by terminal (session) id →
   * escalation timer. Presence means "cancel requested": the `onExit` handler
   * finalizes such a session as `cancelled` regardless of its exit code, and the
   * timer hard-kills the PTY if it ignores the SIGINT.
   */
  private cancelling = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * Did a human ask this deploy PTY to stop by typing Ctrl+C into it, rather
   * than clicking Stop?
   *
   * This is PROVENANCE the PTY recorded when the keystroke arrived, NOT an
   * inference from the exit: a command that traps SIGINT and exits 0 dies with
   * `{exitCode: 0, signal: 0}` — byte-for-byte identical to a genuinely
   * successful deploy — so after the fact the halt is simply not recoverable.
   * The Stop button has always had such provenance (its escalation timer in
   * `cancelling` is set before the process exits); a typed Ctrl+C had none,
   * which is how an interrupted deploy could be recorded as a successful
   * release. Safe to read from an exit handler — the session outlives the
   * event, exactly as `getCleanLog` requires there.
   */
  private wasInterruptedByUser(terminalId: string): boolean {
    return this.deps.terminalManager.wasInterrupted(terminalId);
  }

  /**
   * Set once the server starts shutting down. From then on a deploy PTY's exit
   * is the shutdown's doing — `closeAll()` hangs up every PTY (exit 129), and a
   * stopping VM SIGTERMs everything — so it is never a verdict on the tests or
   * the deploy command.
   */
  private shuttingDown = false;

  /**
   * Each live run's shutdown finalizer, keyed by the PTY its watcher waits on.
   * The watcher holds what finalizing needs (the run's secrets to redact its
   * output); {@link prepareShutdown} calls it while the PTY still exists.
   */
  private liveRuns = new Map<string, () => void>();

  /**
   * Runs in their audit phase, by record id. An audit has stretches with no
   * terminal of its own — fetching its skill, between two audits — so the
   * orphan reaper reads membership here as "alive" (the phase dies with this
   * process, exactly like a PTY). `cancelRequested` is how Stop reaches such
   * a stretch.
   */
  private auditPhases = new Map<string, { cancelRequested: boolean; wake?: () => void }>();

  /**
   * Deploys waiting on an audit job's report, by job id. Several can wait on
   * one job: a deploy whose audit is already being done by a job in flight
   * (another environment's, a report-only run's) waits on that job rather than
   * starting a second review of the same project.
   */
  private auditJobWaiters = new Map<string, Set<(result: AuditJobWait) => void>>();

  /**
   * Audit jobs whose report is still awaited, job id → project id — so a job's
   * every status change is answered from memory, not by reading deploy history.
   * Filled as jobs start and at boot ({@link reconcileOrphanedRuns}).
   */
  private openAuditJobs = new Map<string, string>();

  setAuditJobs(auditJobs: NonNullable<DeployServiceDeps['auditJobs']>): void {
    this.deps.auditJobs = auditJobs;
  }

  /**
   * The server is going down: finalize every live run as `interrupted` now,
   * capturing its output while the PTY still exists. Must run before anything
   * tears the terminals down — `TerminalSessionManager.close()` drops a session
   * before its exit event lands, so by then the log is gone and the exit (129)
   * reads exactly like a failing command. A run already being stopped is left
   * to its own exit, which finalizes it `cancelled` as asked.
   */
  prepareShutdown(): void {
    this.shuttingDown = true;
    for (const [terminalId, interruptRun] of this.liveRuns) {
      if (!this.cancelling.has(terminalId)) interruptRun();
    }
    this.liveRuns.clear();
  }

  /**
   * Finalize a run nobody saw finish: a restart orphaned it, or the server's own
   * shutdown cut it off. Neither phase reached a verdict, so `testOutcome` is
   * left as it was — never `failed`, and no test report is parsed.
   */
  private finalizeInterrupted(projectId: string, recordId: string, patch: Partial<DeployRecord>): void {
    this.releaseCheckout(recordId);
    this.auditPhases.delete(recordId);
    const finishedAt = Date.now();
    const finalized = this.deps.projectService.updateDeployRecord(projectId, recordId, {
      outcome: 'failure', exitCode: null, finishedAt, terminalId: null,
      interrupted: true, waitingForInput: null,
      ...this.closeOutAuditsPatch(projectId, recordId, finishedAt),
      ...patch,
    });
    if (finalized) {
      this.emit(projectId, finalized);
      void this.syncDeployToCloud(finalized);
    }
  }

  /**
   * Optional — set post-construction (wiring order: DeployService is built before
   * the cloud API endpoint / auth-token source exist in server.ts). Absence means
   * a test failure is recorded with the raw log but no structured parse.
   */
  private testResultParser?: TestResultParser;
  setTestResultParser(parser: TestResultParser): void {
    this.testResultParser = parser;
  }
  private deployFailureSummarizer?: DeployFailureSummarizer;
  setDeployFailureSummarizer(summarizer: DeployFailureSummarizer): void {
    this.deployFailureSummarizer = summarizer;
  }

  getConfig(projectId: string): DeployConfig {
    const project = this.deps.projectService.get(projectId);
    return project?.deployConfig ?? { environments: [] };
  }

  listHistory(projectId: string): DeployRecord[] {
    // Self-heal before returning: reap any `running` record whose terminal
    // session is gone — an orphan left by a server restart mid-deploy or a lost
    // PTY. Without this, such a record is finalized only on the next server boot
    // (reconcileOrphanedRuns) or the next deploy trigger (reapOrphans), so a user
    // who merely *opens* the Deploy tab would keep seeing a permanently "Running"
    // deploy whose backing terminal reports "session not found" — with no
    // non-destructive way to clear it. Reaping on read finalizes it as a failure
    // the moment the tab is loaded. It never touches a genuinely live deploy
    // (session present with the matching deploy agentId) and is a no-op once the
    // record has already been finalized.
    this.reapOrphans(projectId);
    return this.deps.projectService.getDeployHistory(projectId);
  }

  /**
   * Is a deploy to this environment running right now — or about to, because
   * a person queued one behind the run in flight? Reaps orphans first, so a
   * record a restart left `running` does not count.
   *
   * A queued deploy counts: it is the next run of that environment, and it
   * starts the moment the current one ends. The automations that wait on this
   * (a scheduled deploy, Deploy until it works) then wait for it rather than
   * race it for the environment as the running one ends — and a person's run
   * carries everything they were waiting to ship.
   */
  isRunning(projectId: string, environmentId: string): boolean {
    if (this.reapOrphans(projectId).some((r) => r.environmentId === environmentId)) return true;
    if (this.startingQueued.has(queueKey(projectId, environmentId))) return true;
    return !this.shuttingDown && !!this.deps.projectService.get(projectId)?.queuedDeploys?.some((q) => q.environmentId === environmentId);
  }

  /**
   * Environments whose queued deploy is being started right now
   * (`projectId\0environmentId`): claimed from the project, not yet a
   * `running` record (its trigger may be waiting for a base sync to finish
   * moving the checkout). Nothing else may take the environment meanwhile.
   */
  private startingQueued = new Set<string>();

  /**
   * Queue a deploy of an environment behind the run in flight there: it starts,
   * as `userId`, running exactly the steps given, the moment that run ends —
   * however it ends. One per environment: queueing again replaces it. With
   * nothing running any more (it ended as the person clicked), it starts now.
   * Returns the project, carrying its queued deploys.
   */
  queue(opts: {
    projectId: string;
    environmentId: string;
    userId: string;
    userName: string;
    skipTests: boolean;
    auditIds: string[];
  }): Project {
    const { projectId, environmentId } = opts;
    const project = this.deps.projectService.get(projectId);
    if (!project) throw new DeployError('Project not found', 404);
    const env = configuredEnvironment(project, environmentId);
    if (!env) throw new DeployError('Deploy environment not configured', 404);
    if (!env.command.trim()) throw new DeployError('Deploy environment has no command configured', 400);
    const envAudits = deployAuditsForEnvironment(project.deployConfig?.audits, env.id);
    const unknownAudit = opts.auditIds.find((id) => !envAudits.some((a) => a.id === id));
    if (unknownAudit) throw new DeployError(`Audit ${unknownAudit} is not configured for ${env.name}`, 400);

    const queued: QueuedDeploy = {
      environmentId,
      queuedAt: Date.now(),
      queuedBy: { userId: opts.userId, userName: opts.userName },
      skipTests: opts.skipTests,
      auditIds: envAudits.filter((a) => opts.auditIds.includes(a.id)).map((a) => a.id),
    };
    this.setQueuedDeploys(projectId, withQueuedDeploy(project.queuedDeploys, queued));
    console.log(`[DeployService] ${opts.userName} queued a deploy of ${env.name} in ${projectId}`);
    // Reaped first: a run a restart orphaned must not hold the queue forever.
    if (!this.reapOrphans(projectId).some((r) => r.environmentId === environmentId)) this.startQueued(projectId, environmentId);
    return this.deps.projectService.get(projectId)!;
  }

  /** Drop an environment's queued deploy. Returns the project, or null when there was nothing queued. */
  cancelQueued(projectId: string, environmentId: string): Project | null {
    const project = this.deps.projectService.get(projectId);
    if (!project) throw new DeployError('Project not found', 404);
    if (!project.queuedDeploys?.some((q) => q.environmentId === environmentId)) return null;
    this.setQueuedDeploys(projectId, withoutQueuedDeploy(project.queuedDeploys, environmentId));
    console.log(`[DeployService] queued deploy of ${environmentId} in ${projectId} cancelled`);
    return this.deps.projectService.get(projectId)!;
  }

  /**
   * Start an environment's queued deploy, if it has one and nothing is running
   * there. Called whenever a run of that environment ends (see {@link emit}),
   * when one is queued, and at boot. The entry is claimed (removed) before the
   * trigger, so it starts once whoever calls.
   */
  private startQueued(projectId: string, environmentId: string): void {
    if (this.shuttingDown) return;
    const key = queueKey(projectId, environmentId);
    if (this.startingQueued.has(key)) return;
    const project = this.deps.projectService.get(projectId);
    const queued = project?.queuedDeploys?.find((q) => q.environmentId === environmentId);
    if (!project || !queued) return;
    // A plain read, not a reap: this runs inside a finalize's announcement,
    // and a stale record is reaped (and announced, calling this again) by
    // whatever reads deploy state next.
    if (this.deps.projectService.getDeployHistory(projectId).some((r) => r.outcome === 'running' && r.environmentId === environmentId)) return;

    this.startingQueued.add(key);
    this.setQueuedDeploys(projectId, withoutQueuedDeploy(project.queuedDeploys, environmentId));
    // An audit removed since it was queued is not run, rather than failing the run.
    const envAudits = deployAuditsForEnvironment(project.deployConfig?.audits, environmentId);
    const auditIds = queued.auditIds.filter((id) => envAudits.some((a) => a.id === id));
    console.log(`[DeployService] starting the deploy of ${environmentId} in ${projectId} ${queued.queuedBy.userName} queued`);
    void this.trigger({
      projectId,
      environmentId,
      userId: queued.queuedBy.userId,
      userName: queued.queuedBy.userName,
      skipTests: queued.skipTests,
      auditIds,
      queuedAt: queued.queuedAt,
    })
      .catch((err) => {
        // A configuration problem (folder gone, environment removed): the same
        // refusal pressing Deploy now would get.
        console.warn(`[DeployService] the queued deploy of ${environmentId} in ${projectId} could not start: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => this.startingQueued.delete(key));
  }

  /** Store the queued deploys and tell every viewer (the Deploy tab shows them). */
  private setQueuedDeploys(projectId: string, queued: QueuedDeploy[]): void {
    this.deps.projectService.setQueuedDeploys(projectId, queued);
    const project = this.deps.projectService.get(projectId);
    if (project) this.deps.eventBus.emit('project:change', project, 'updated');
  }

  /**
   * Trigger a deploy for an environment. Spawns the streamed command session,
   * records a `running` history entry, and finalizes it (and any task updates)
   * when the session exits. Returns the freshly-created `running` record so the
   * caller can hand the client a `terminalId` to attach to.
   */
  async trigger(opts: {
    projectId: string;
    environmentId: string;
    userId?: string | null;
    userName?: string | null;
    skipTests?: boolean;
    /**
     * Which of the environment's audits to run, by id. Absent = the ones
     * ticked by default (`enabled`); empty = none.
     */
    auditIds?: string[] | null;
    /** Set when no person started this run: the project deployed itself after work landed. */
    automatic?: AutomaticDeployInfo;
    /** Set when this run is a queued deploy starting: when it was queued (see {@link queue}). */
    queuedAt?: number;
  }): Promise<DeployRecord> {
    const { projectId, environmentId } = opts;
    // A base sync moving this checkout right now finishes first: a run must
    // never start on a half-updated tree. The ONLY await before the run holds
    // its lease — re-checked after every wait, so from the last check on the
    // rest is synchronous and no move can begin before the lease refuses it.
    for (let moving = this.movingFolder(projectId); moving; moving = this.movingFolder(projectId)) {
      await this.deps.checkoutGuard!.whenNotMoving(moving);
    }
    const project = this.deps.projectService.get(projectId);
    if (!project) throw new DeployError('Project not found', 404);

    // Validate the target environment BEFORE the serialize check so an unknown /
    // removed env reports 404 rather than a misleading "already running" 409.
    const env = configuredEnvironment(project, environmentId);
    if (!env) throw new DeployError('Deploy environment not configured', 404);

    if (!env.command.trim()) throw new DeployError('Deploy environment has no command configured', 400);

    // The audits this run runs: those asked for, else the environment's
    // defaults less any cooling down — in configured order either way, so a
    // run reads the same whatever order a client listed them in.
    const envAudits = deployAuditsForEnvironment(project.deployConfig?.audits, env.id);
    const wantedAuditIds = opts.auditIds ?? defaultDeployAuditIds(project.deployConfig?.audits, env.id, {
      history: this.deps.projectService.getDeployHistory(projectId),
      now: Date.now(),
    });
    const unknownAudit = wantedAuditIds.find((id) => !envAudits.some((a) => a.id === id));
    if (unknownAudit) throw new DeployError(`Audit ${unknownAudit} is not configured for ${env.name}`, 400);
    const audits = envAudits.filter((a) => wantedAuditIds.includes(a.id));
    if (audits.length && !this.deps.auditRunner) {
      throw new DeployError('This workspace cannot run deploy audits — untick them to deploy without', 409);
    }

    const folder = project.startingFolder;
    if (!folder) throw new DeployError('Project has no folder — set a project folder before deploying', 409);
    if (!fs.existsSync(folder)) throw new DeployError('Project folder does not exist on disk', 409);

    // Reap any `running` record whose terminal session no longer exists (an
    // orphan left behind by a server restart or a lost PTY) before deciding
    // whether a deploy is already in flight — otherwise a single dead record
    // would permanently wedge this project's Deploy tab. This check must remain
    // immediately before record creation with no await between them: the running
    // record is the per-environment serialization lock.
    const stillRunning = this.reapOrphans(projectId);

    // Deploys are serialized PER ENVIRONMENT: a run to this environment blocks a
    // second one to the same env, but deploying (say) staging while production is
    // mid-deploy is allowed — different environments run concurrently.
    if (stillRunning.some((r) => r.environmentId === environmentId)) {
      throw new DeployError('A deploy to this environment is already running — stop it first, or queue this one', 409);
    }
    // The environment's queued deploy is starting (waiting for the checkout):
    // it is that environment's next run, so nothing else takes it meanwhile.
    if (opts.queuedAt === undefined && this.startingQueued.has(queueKey(projectId, environmentId))) {
      throw new DeployError('A queued deploy to this environment is starting', 409);
    }

    const recordId = ids.deployRun();
    const agentId = `deploy-${projectId}`;

    // Resolve project Secret Variables so the deploy command can use them (deploy
    // tokens etc.), plus DEPLOY_* context. Best-effort: a project without a
    // folder-backed .env simply gets no secrets.
    const env_: Record<string, string> = {
      DEPLOY_ENVIRONMENT: env.name,
      DEPLOY_BRANCH: env.branch,
    };
    if (opts.skipTests) env_.DEPLOY_SKIP_TESTS = '1';
    // Secret values injected into the deploy env, retained so we can scrub any
    // that leak into the captured log before it is persisted to the project row.
    const secretValues: string[] = [];
    try {
      for (const secret of this.deps.projectSecretsService?.read(projectId) ?? []) {
        env_[secret.name] = secret.value;
        if (secret.value && secret.value.length >= 4) secretValues.push(secret.value);
      }
    } catch {
      // No folder / unreadable .env — proceed without project secrets.
    }

    // Two phases: an optional test command runs FIRST and hard-gates the deploy.
    // With no test command, the run is a single deploy phase (unchanged behavior).
    // `skipTests` (force deploy) bypasses the gate entirely, same as having no
    // test command configured — it starts at the deploy phase and records the
    // test outcome as skipped.
    const testCommand = !opts.skipTests && env.testCommand?.trim() ? env.testCommand : null;
    const firstPhase: NonNullable<DeployRecord['phase']> = testCommand ? 'testing' : audits.length ? 'auditing' : 'deploying';

    // The audit phase opens its own terminals (one per audit) when it gets
    // there; the other two phases start on a PTY made here.
    const terminalId = firstPhase === 'auditing' ? null : this.deps.terminalManager.createSession(agentId, {
      cwd: folder,
      command: testCommand ?? env.command,
      label: `Deploy: ${env.name}${testCommand ? ' (tests)' : ''}`,
      source: 'deploy',
      userId: opts.userId ?? undefined,
      env: env_,
      watchForInput: true,
      // Someone is waiting on this run, and its test gate has wall-clock
      // timeouts: it must not share the CPU as an equal with every job's builds.
      priority: 'deploy',
    });

    // One clock read for the whole start-of-run stamp: with no test phase the
    // deploy phase begins exactly when the run does, and reading `Date.now()`
    // twice would make its span look a hair shorter than the run's for no
    // reason.
    const startedAt = Date.now();

    const record: DeployRecord = {
      id: recordId,
      projectId,
      environmentId,
      environmentName: env.name,
      branch: env.branch,
      command: env.command,
      testCommand,
      triggeredByUserId: opts.userId ?? null,
      triggeredByUserName: opts.userName ?? null,
      ...(opts.automatic ? { automatic: opts.automatic } : {}),
      ...(opts.queuedAt !== undefined ? { queuedAt: opts.queuedAt } : {}),
      startedAt,
      finishedAt: null,
      // A test phase starts at `startedAt`; the deploy phase only starts here
      // when there is no test phase to gate it (it starts on a passing gate
      // otherwise, and never at all on a failing one).
      testFinishedAt: null,
      deployStartedAt: firstPhase === 'deploying' ? startedAt : null,
      outcome: 'running',
      exitCode: null,
      commitSha: this.resolveBranchSha(folder, env.branch),
      terminalId,
      terminalAgentId: agentId,
      logTail: null,
      updatedTaskIds: [],
      phase: firstPhase,
      // Absent test command → the run skips the gate; record it as such up front.
      testOutcome: testCommand ? undefined : 'skipped',
      ...(audits.length ? { audits: audits.map((a): DeployAuditRun => ({
        auditId: a.id, name: a.name, kind: a.kind, blockAt: a.blockAt, scope: a.scope,
        skillUrl: a.skillUrl ?? null, outcome: 'queued',
      })) } : {}),
    };
    this.deps.projectService.addDeployRecord(projectId, record);
    // From here until the run ends, base syncs leave this checkout alone.
    this.deps.checkoutGuard?.acquire(recordId, folder);
    this.emit(projectId, record);
    // Start-of-run mirror: the Home cockpit's "Deploying to …" strip reads the
    // cloud `deploys` table, so the run must exist there (outcome `running`)
    // from the moment it starts. Best-effort; the terminal sync upserts over it.
    void this.syncDeployToCloud(record);

    const ctx: RunContext = { projectId, recordId, env, folder, env_, secretValues, agentId, userId: opts.userId ?? undefined, audits };
    if (firstPhase === 'testing') {
      this.watchTestPhase({ ...ctx, testTerminalId: terminalId! });
    } else if (firstPhase === 'auditing') {
      this.auditPhases.set(recordId, { cancelRequested: false });
      void this.runAuditPhase(ctx);
    } else {
      this.watchDeployPhase({ projectId, recordId, env, folder, secretValues, deployTerminalId: terminalId! });
    }

    return record;
  }

  /**
   * Reap deploy records left `running` whose terminal session no longer exists
   * (orphaned by a server restart or a lost PTY): finalize them as `failure` so
   * they stop masquerading as live. Returns the records still genuinely running
   * (session alive) after the sweep.
   *
   * Session ids are NOT durable across restarts — `TerminalSessionManager`
   * resets its counter to 1 on every boot and mints `terminal-<n>`, so a
   * persisted deploy record's `terminalId` can collide with an unrelated
   * non-deploy session (agent bash tool, interactive terminal, scrollback
   * restore) created after a `pm2 restart`. A bare `getSession(id)` truthiness
   * check would then misclassify a true orphan as "alive" and wedge the Deploy
   * tab with a permanent 409. So we additionally require the resolved session to
   * actually BE this deploy's session: deploy PTYs are created under
   * `agentId = deploy-<projectId>` (stored on the record as `terminalAgentId`)
   * and die with the server, so no live session can legitimately carry both this
   * record's `terminalId` and its deploy `agentId` after a restart.
   */
  /**
   * Startup sweep: any deploy record left `running` whose terminal session is
   * gone (the process died with the previous server instance) is finalized as
   * `failure`. Reuses the per-project reap. Best-effort; never throws — a
   * failure here must not block server boot.
   */
  reconcileOrphanedRuns(): void {
    try {
      for (const project of this.deps.projectService.list(this.deps.serverId)) {
        this.reapOrphans(project.id);
        this.settleAbandonedAnalyses(project.id);
        this.reconcileAuditJobs(project.id);
        // Queued behind a run that died with the previous instance (or whose
        // end that instance never got to act on): nothing is running now.
        for (const queued of project.queuedDeploys ?? []) this.startQueued(project.id, queued.environmentId);
      }
    } catch (err) {
      console.warn('[DeployService] reconcileOrphanedRuns failed:', err);
    }
  }

  /**
   * A failed run's test parse or deploy summary that a previous server instance
   * was still waiting on will never resolve: clear its pending flag, so the
   * panel shows the log instead of analyzing forever (and the fix loops, which
   * wait on the test parse, move on). Startup only — nothing is in flight then.
   */
  private settleAbandonedAnalyses(projectId: string): void {
    for (const rec of this.deps.projectService.getDeployHistory(projectId)) {
      if (rec.outcome === 'running' || (!rec.testReportPending && !rec.deployFailureSummaryPending)) continue;
      const settled = this.deps.projectService.updateDeployRecord(projectId, rec.id, {
        ...(rec.testReportPending ? { testReportPending: false } : {}),
        ...(rec.deployFailureSummaryPending ? { deployFailureSummaryPending: false } : {}),
      });
      if (settled) this.emit(projectId, settled);
    }
  }

  private reapOrphans(projectId: string): DeployRecord[] {
    const alive: DeployRecord[] = [];
    for (const rec of this.deps.projectService.getDeployHistory(projectId)) {
      if (rec.outcome !== 'running') continue;
      if (this.auditPhases.has(rec.id)) {
        alive.push(rec);
        continue;
      }
      const session = rec.terminalId ? this.deps.terminalManager.getSession(rec.terminalId) : undefined;
      if (session && session.agentId === rec.terminalAgentId) {
        alive.push(rec);
        continue;
      }
      // `finishedAt` here is when we *noticed*, not when the deploy stopped —
      // `interrupted` flags it so consumers don't read the span as a real duration.
      this.finalizeInterrupted(projectId, rec.id, {
        logTail: rec.logTail ?? '[deploy interrupted — server session ended]',
      });
    }
    return alive;
  }

  /**
   * Watch the test-phase PTY. On a non-zero exit, HARD-GATE the deploy: finalize
   * the record as a failure and kick the best-effort inference parse — the deploy
   * command never runs. On a clean exit, capture the test log and start the
   * deploy phase (re-pointing the record's live terminal). On cancel, finalize
   * `cancelled` (never `failure`), like a single-phase halt.
   */
  private watchTestPhase(ctx: RunContext & { testTerminalId: string }): void {
    const { projectId, recordId, env, folder, secretValues, testTerminalId } = ctx;
    const captureTestLog = () => redactSecrets(
      (this.deps.terminalManager.getCleanLog(testTerminalId) ?? '').slice(-LOG_TAIL_BYTES),
      secretValues,
    );
    const countTestLines = () => this.deps.terminalManager.getCleanLineCount(testTerminalId);
    this.liveRuns.set(testTerminalId, () => this.finalizeInterrupted(projectId, recordId, {
      testLogTail: captureTestLog() || null,
      testOutputLines: countTestLines(),
      logTail: SHUTDOWN_NOTE,
    }));
    const stopWatchingInput = this.watchInputWait(projectId, recordId, testTerminalId, secretValues);
    const onExit = (sessionId: string, code: number, signal = 0) => {
      if (sessionId !== testTerminalId) return;
      this.deps.terminalManager.off('exit', onExit);
      stopWatchingInput();
      this.liveRuns.delete(testTerminalId);
      const escalateTimer = this.cancelling.get(testTerminalId);
      // A halt is the Stop button (escalation timer pending) OR a Ctrl+C typed
      // straight into the test terminal. Either way the run must NOT read as
      // "tests passed", which would start the deploy command — the exact opposite
      // of what the person hitting Ctrl+C asked for.
      const wasCancelled = escalateTimer !== undefined || this.wasInterruptedByUser(testTerminalId) || signal === SIGINT;
      if (escalateTimer) {
        clearTimeout(escalateTimer);
        this.cancelling.delete(testTerminalId);
      }
      // The shutdown killed it and `prepareShutdown` already recorded that.
      if (this.shuttingDown && !wasCancelled) return;
      const testLogTail = captureTestLog();
      const testOutputLines = countTestLines();

      // The test PTY's exit — observed, so it dates the test phase precisely
      // whatever the run does next (pass through to the deploy, or stop here).
      const testFinishedAt = Date.now();

      if (wasCancelled) {
        this.releaseCheckout(recordId);
        const rec = this.deps.projectService.updateDeployRecord(projectId, recordId, {
          outcome: 'cancelled', exitCode: code, finishedAt: testFinishedAt, terminalId: null, waitingForInput: null,
          testFinishedAt, testLogTail: testLogTail || null, testOutputLines,
          // Stopped is not failed: whether anything had failed by then is read
          // from the output, and only then does the panel offer a fix job.
          ...(testLogTail ? { testReportPending: true } : {}),
          ...this.closeOutAuditsPatch(projectId, recordId, testFinishedAt),
        });
        if (rec) { this.emit(projectId, rec); void this.syncDeployToCloud(rec); }
        if (testLogTail) void this.runTestFailureParse(projectId, recordId, env, testLogTail, { stopped: true });
        return;
      }

      if (code !== 0) {
        // Hard gate: tests failed → the deploy command does not run.
        this.releaseCheckout(recordId);
        const rec = this.deps.projectService.updateDeployRecord(projectId, recordId, {
          outcome: 'failure', exitCode: code, finishedAt: testFinishedAt, terminalId: null, waitingForInput: null,
          testFinishedAt,
          testOutcome: 'failed', testLogTail: testLogTail || null, testOutputLines, testReportPending: true,
          ...this.closeOutAuditsPatch(projectId, recordId, testFinishedAt),
        });
        if (rec) { this.emit(projectId, rec); void this.syncDeployToCloud(rec); }
        void this.runTestFailureParse(projectId, recordId, env, testLogTail);
        return;
      }

      // Tests passed → audit, or straight on to the deploy phase.
      this.deps.projectService.updateDeployRecord(projectId, recordId, {
        testOutcome: 'passed', testFinishedAt, testLogTail: testLogTail || null, testOutputLines, waitingForInput: null,
      });
      // Audits unticked while the tests ran are not run; none left → no audit phase.
      const passed = this.deps.projectService.getDeployHistory(projectId).find((r) => r.id === recordId);
      if (passed?.audits?.some((a) => a.outcome === 'queued')) {
        this.auditPhases.set(recordId, { cancelRequested: false });
        const rec = this.deps.projectService.updateDeployRecord(projectId, recordId, { phase: 'auditing', terminalId: null });
        if (rec) this.emit(projectId, rec);
        void this.runAuditPhase(ctx);
        return;
      }
      this.startDeployPhase(ctx);
    };
    this.deps.terminalManager.on('exit', onExit);
  }

  /** Start the deploy command — the last phase — re-pointing the run's live terminal at it. */
  private startDeployPhase(ctx: RunContext): void {
    const { projectId, recordId, env, folder, secretValues } = ctx;
    const deployTerminalId = this.deps.terminalManager.createSession(ctx.agentId, {
      cwd: folder, command: env.command, label: `Deploy: ${env.name}`, source: 'deploy', env: ctx.env_,
      userId: ctx.userId ?? undefined, watchForInput: true, priority: 'deploy',
    });
    const rec = this.deps.projectService.updateDeployRecord(projectId, recordId, {
      // The deploy phase starts when its PTY exists — the gap since the
      // previous phase ended (log capture, spawn) belongs to neither phase, so
      // neither phase's span is allowed to absorb it.
      phase: 'deploying', terminalId: deployTerminalId, deployStartedAt: Date.now(),
    });
    if (rec) this.emit(projectId, rec);
    this.watchDeployPhase({ projectId, recordId, env, folder, secretValues, deployTerminalId });
  }

  /** The audits patch that closes out a run ending now: unreached audits skipped, a running one cancelled. */
  private closeOutAuditsPatch(projectId: string, recordId: string, finishedAt: number): Partial<DeployRecord> {
    const current = this.deps.projectService.getDeployHistory(projectId).find((r) => r.id === recordId);
    const audits = closeOutDeployAudits(current?.audits, finishedAt);
    return audits ? { audits } : {};
  }

  /** Replace one audit's entry on the run, and announce the run. */
  private patchAudit(projectId: string, recordId: string, index: number, patch: Partial<DeployAuditRun>, recordPatch: Partial<DeployRecord> = {}): DeployRecord | null {
    const current = this.deps.projectService.getDeployHistory(projectId).find((r) => r.id === recordId);
    if (!current?.audits?.[index]) return null;
    const audits = current.audits.map((a, i) => (i === index ? { ...a, ...patch } : a));
    const rec = this.deps.projectService.updateDeployRecord(projectId, recordId, { audits, ...recordPatch });
    if (rec) this.emit(projectId, rec);
    return rec;
  }

  /**
   * The audit phase: each audit in turn, in its own visible terminal. An
   * audit that blocks (see {@link deployAuditOutcomeBlocks}) ends the run as
   * a failure — the deploy command never runs, like a failing test — and the
   * audits after it are skipped. A Stop ends it `cancelled`. All pass → the
   * deploy phase starts.
   */
  private async runAuditPhase(ctx: RunContext): Promise<void> {
    const { projectId, recordId, env, folder, secretValues } = ctx;
    const phase = this.auditPhases.get(recordId)!;
    const runner = this.deps.auditRunner!;
    const record = () => this.deps.projectService.getDeployHistory(projectId).find((r) => r.id === recordId);
    const history = this.deps.projectService.getDeployHistory(projectId).filter((r) => r.id !== recordId);
    // The environment's last successful deploy: what a "changes" audit that
    // has never passed reviews from.
    const lastDeployedSha = history
      .find((r) => r.environmentId === env.id && r.outcome === 'success' && r.commitSha)?.commitSha ?? null;

    const end = (outcome: 'failure' | 'cancelled'): void => {
      this.auditPhases.delete(recordId);
      this.releaseCheckout(recordId);
      const finishedAt = Date.now();
      const rec = this.deps.projectService.updateDeployRecord(projectId, recordId, {
        outcome, exitCode: null, finishedAt, terminalId: null, waitingForInput: null,
        ...this.closeOutAuditsPatch(projectId, recordId, finishedAt),
      });
      if (rec) { this.emit(projectId, rec); void this.syncDeployToCloud(rec); }
    };

    for (let i = 0; i < ctx.audits.length; i++) {
      const audit = ctx.audits[i]!;
      // The run may have ended under us: the server's shutdown finalized it, or
      // it was reaped. Nothing more is written then.
      if (this.shuttingDown || record()?.outcome !== 'running') { this.auditPhases.delete(recordId); return; }
      if (phase.cancelRequested) return end('cancelled');
      // Unticked by a person while the run had not reached it (setAuditSkipped).
      // From the start of the next audit on, it is behind the phase and stays skipped.
      if (record()?.audits?.[i]?.outcome === 'skipped') continue;

      this.patchAudit(projectId, recordId, i, { outcome: 'running', startedAt: Date.now() }, { phase: 'auditing', terminalId: null });

      const commitSha = record()?.commitSha ?? null;
      // A "changes" audit reviews what shipped since it last passed — so a
      // deploy that skipped it (cooling down, unticked) still gets reviewed
      // by its next run — else since the environment's last deploy.
      const reviewFrom = auditReviewBase(lastDeployAuditPass(history, audit.id)?.commitSha ?? null, lastDeployedSha);
      // A whole-project audit reviews the whole project once per cooldown; in
      // between, what changed since its latest review, re-checking what that left open.
      const projectReview = audit.scope === 'project' ? deployProjectAuditReview(audit, history, commitSha, Date.now()) : undefined;
      const plan = await runner.plan({ audit, folder, commitSha, reviewFrom, projectReview });

      // A review past one quick pass is a job (DeployAuditJobs), never an inline skim.
      const viaJob = async (review: DeployAuditJobReview): Promise<'next' | 'stop'> => {
        const outcome = await this.runAuditJob(ctx, i, audit, review, commitSha);
        if (outcome === 'gone') { this.auditPhases.delete(recordId); return 'stop'; }
        if (outcome === 'cancelled') { end('cancelled'); return 'stop'; }
        const finished = record()?.audits?.[i];
        if (finished && deployAuditOutcomeBlocks(finished)) { end('failure'); return 'stop'; }
        return 'next';
      };
      if (plan.review === 'job') {
        if ((await viaJob(plan.job)) === 'stop') return;
        continue;
      }

      // What the auditor's terminal said when it exited, read at its exit
      // (the session is gone right after), and whether a person stopped it.
      let terminalId: string | null = null;
      let logTail: string | null = null;
      let stoppedByUser = false;
      let detach: (() => void) | null = null;
      const onSession = (tid: string): void => {
        terminalId = tid;
        this.patchAudit(projectId, recordId, i, { terminalId: tid }, { terminalId: tid });
        this.liveRuns.set(tid, () => this.finalizeInterrupted(projectId, recordId, { logTail: SHUTDOWN_NOTE }));
        const onExit = (sessionId: string, _code: number, signal = 0): void => {
          if (sessionId !== tid) return;
          this.deps.terminalManager.off('exit', onExit);
          this.liveRuns.delete(tid);
          const escalate = this.cancelling.get(tid);
          if (escalate) { clearTimeout(escalate); this.cancelling.delete(tid); }
          stoppedByUser = escalate !== undefined || this.wasInterruptedByUser(tid) || signal === SIGINT;
          logTail = redactSecrets((this.deps.terminalManager.getCleanLog(tid) ?? '').slice(-LOG_TAIL_BYTES), secretValues) || null;
        };
        this.deps.terminalManager.on('exit', onExit);
        detach = () => { this.deps.terminalManager.off('exit', onExit); this.liveRuns.delete(tid); };
        // Stop was pressed before this terminal existed (the skill was still
        // being fetched): the auditor must not run on for its whole review.
        if (phase.cancelRequested) this.deps.terminalManager.close(tid);
      };

      let patch: Partial<DeployAuditRun>;
      try {
        const answer = await runner.run({
          audit, folder, environmentName: env.name, branch: env.branch, commitSha,
          changes: plan.changes,
          agentId: ctx.agentId, onSession,
        });
        patch = {
          outcome: deployAuditAnswerOutcome(audit.blockAt, answer),
          summary: answer.summary, findings: answer.findings, coverage: answer.coverage, error: null, signInNeeded: null,
        };
      } catch (err) {
        patch = {
          outcome: 'error',
          error: err instanceof Error ? err.message : String(err),
          signInNeeded: err instanceof DeployAuditRunError ? err.signInNeeded : null,
        };
      }
      (detach as (() => void) | null)?.();
      if (this.shuttingDown) { this.auditPhases.delete(recordId); return; }
      if (phase.cancelRequested || stoppedByUser) {
        this.patchAudit(projectId, recordId, i, { outcome: 'cancelled', finishedAt: Date.now(), terminalId: null, logTail, error: null });
        return end('cancelled');
      }
      const finished = { ...patch, finishedAt: Date.now(), terminalId: null, logTail };
      console.log(`[DeployService] audit "${audit.name}" on deploy ${recordId} (${env.name}): ${finished.outcome}${terminalId ? ` in ${terminalId}` : ''}${patch.error ? ` — ${patch.error}` : ''}`);
      // The inline pass read what it could and found nothing that blocks, but
      // did not cover the changes — read-only, offline and bounded, it often
      // cannot (dependency advisories need the network). Stopping the deploy
      // there leaves nothing to act on, and it would stop the same way every
      // time: an incomplete audit never moves its review base. The changes go
      // to a job, whose report decides — as a gating audit's job always does.
      if (finished.outcome === 'incomplete' && deployAuditOutcomeBlocks({ outcome: 'incomplete', blockAt: audit.blockAt })) {
        this.patchAudit(projectId, recordId, i, { logTail, terminalId: null }, { terminalId: null });
        const { changes } = plan;
        const handOff = await viaJob({
          kind: 'changes', fromSha: changes.fromSha, toSha: changes.toSha, since: changes.since, fileCount: changes.fileCount,
          why: inlineIncompleteWhy(patch.coverage?.notReviewed ?? null),
        });
        if (handOff === 'stop') return;
        continue;
      }
      this.patchAudit(projectId, recordId, i, finished, { terminalId: null });
      if (deployAuditOutcomeBlocks({ outcome: finished.outcome!, blockAt: audit.blockAt })) return end('failure');
    }

    this.auditPhases.delete(recordId);
    if (this.shuttingDown || record()?.outcome !== 'running') return;
    this.startDeployPhase(ctx);
  }

  /**
   * One audit of the run, as a job — the whole project, or the deploy's
   * changes. Starts the job — or, when a job is already doing this audit for
   * this project and its review covers this one's (a whole-project job, or one
   * on the same commits — another environment's deploy, a report-only run's),
   * joins it: one review answers both, as one pass covers that code wherever
   * it ships (lastDeployAuditPass). A gating audit's deploy waits for the
   * report; a report-only one's does not.
   *
   * Returns what the phase does next: `next` (the audit's entry holds its
   * outcome — or it is still running, for a deploy that does not wait),
   * `cancelled` (Stop: the job is ended), `gone` (the server is shutting down,
   * or the run ended under us; nothing more is written).
   */
  private async runAuditJob(
    ctx: RunContext,
    index: number,
    audit: DeployAudit,
    review: DeployAuditJobReview,
    commitSha: string | null,
  ): Promise<'next' | 'cancelled' | 'gone'> {
    const { projectId, recordId, env, folder } = ctx;
    const phase = this.auditPhases.get(recordId)!;
    const deployWaits = audit.blockAt !== null;
    const fail = (error: string, signInNeeded: DeployAuditRun['signInNeeded'] = null): 'next' => {
      this.patchAudit(projectId, recordId, index, { outcome: 'error', error, signInNeeded, finishedAt: Date.now() });
      console.log(`[DeployService] audit "${audit.name}" on deploy ${recordId} (${env.name}): error — ${error}`);
      return 'next';
    };

    const jobChanges = review.kind === 'changes' ? { fromSha: review.fromSha, toSha: review.toSha } : null;
    let jobId = this.inFlightAuditJob(projectId, audit.id, recordId, jobChanges);
    const joined = jobId !== null;
    if (!jobId) {
      const auditJobs = this.deps.auditJobs;
      if (!auditJobs) return fail('This workspace cannot run audit jobs: its job service is not available');
      try {
        jobId = (await auditJobs.start({
          audit, projectId, projectName: this.deps.projectService.get(projectId)?.name ?? projectId,
          folder, environmentName: env.name, branch: env.branch, commitSha, review, deployWaits,
        })).jobId;
      } catch (err) {
        if (this.shuttingDown || this.deps.projectService.getDeployHistory(projectId).find((r) => r.id === recordId)?.outcome !== 'running') return 'gone';
        return fail(err instanceof Error ? err.message : String(err), err instanceof DeployAuditRunError ? err.signInNeeded : null);
      }
      console.log(`[DeployService] audit "${audit.name}" on deploy ${recordId} (${env.name}): ${jobChanges ? `changes ${jobChanges.fromSha.slice(0, 12)}...${jobChanges.toSha.slice(0, 12)}` : 'whole project'} — job ${jobId}`);
    } else {
      console.log(`[DeployService] audit "${audit.name}" on deploy ${recordId} (${env.name}): joins job ${jobId}, already on it`);
    }
    this.openAuditJobs.set(jobId, projectId);
    // `running` again: a hand-off from an inline pass that did not cover the
    // changes ran this entry once already; what it said is the job's to replace.
    this.patchAudit(projectId, recordId, index, {
      outcome: 'running', jobId, jobChanges: joined ? this.auditJobChanges(projectId, jobId) : jobChanges, terminalId: null,
      summary: null, findings: [], coverage: null, error: null, signInNeeded: null, finishedAt: null,
    });
    // A Stop pressed while the job was being set up ends it at once.
    if (phase.cancelRequested) {
      await this.cancelAuditJob(projectId, recordId, index, jobId);
      return 'cancelled';
    }
    if (!deployWaits) return 'next';

    const result = await this.waitForAuditJob(recordId, jobId);
    switch (result) {
      case 'shutdown': return 'gone';
      case 'cancelled':
        await this.cancelAuditJob(projectId, recordId, index, jobId);
        return 'cancelled';
      case 'timeout': {
        const hours = Math.round((this.deps.auditJobWaitMs ?? DEFAULT_DEPLOY_AUDIT_JOB_WAIT_MS) / 3_600_000 * 10) / 10;
        // The job goes on: its report still lands on this run (receiveAuditJobReport).
        if (this.auditEntry(projectId, recordId, index)?.outcome === 'running') {
          fail(`The audit job had not reported after ${hours} hours, so this deploy stopped waiting for it. It is still running; its report is recorded here when it sends it.`);
        }
        return 'next';
      }
      // `reported` / `ended`: the entry already holds the outcome (receiveAuditJobReport / onAuditJobChange).
      default: return 'next';
    }
  }

  /** Wait for an audit job's report, a Stop, the job ending, the bound, or shutdown — whichever comes first. */
  private waitForAuditJob(recordId: string, jobId: string): Promise<AuditJobWait> {
    const phase = this.auditPhases.get(recordId);
    return new Promise<AuditJobWait>((resolve) => {
      let settled = false;
      const waiters = this.auditJobWaiters.get(jobId) ?? new Set();
      this.auditJobWaiters.set(jobId, waiters);
      const settle = (result: AuditJobWait): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        waiters.delete(settle);
        if (!waiters.size && this.auditJobWaiters.get(jobId) === waiters) this.auditJobWaiters.delete(jobId);
        if (phase && phase.wake === wake) phase.wake = undefined;
        resolve(result);
      };
      const wake = (): void => settle(this.shuttingDown ? 'shutdown' : 'cancelled');
      const timer = setTimeout(() => settle('timeout'), this.deps.auditJobWaitMs ?? DEFAULT_DEPLOY_AUDIT_JOB_WAIT_MS);
      if (typeof (timer as { unref?: () => void }).unref === 'function') (timer as { unref: () => void }).unref();
      waiters.add(settle);
      if (phase) phase.wake = wake;
      if (this.shuttingDown) settle('shutdown');
      else if (phase?.cancelRequested) settle('cancelled');
    });
  }

  /**
   * The deploy was stopped while its audit job worked: end the job (unless
   * another deploy still waits on it) and record the audit as stopped.
   */
  private async cancelAuditJob(projectId: string, recordId: string, index: number, jobId: string): Promise<void> {
    const othersWait = this.auditJobWaiters.get(jobId)?.size ?? 0;
    this.patchAudit(projectId, recordId, index, { outcome: 'cancelled', finishedAt: Date.now(), terminalId: null, error: null });
    // Another run still wants this job's report (a deploy waiting on it, a report-only run, one that stopped waiting): it goes on.
    if (othersWait > 0 || this.auditJobRuns(projectId, jobId).some((r) => r.recordId !== recordId && DeployService.awaitsReport(r.audit))) return;
    this.openAuditJobs.delete(jobId);
    await this.deps.auditJobs?.stop(jobId);
  }

  /**
   * This audit's job still awaiting its report for the project, if one is and
   * its review covers `changes` (null: the whole project) — any environment,
   * any run but `exceptRecordId`. A whole-project job covers any review; a
   * changes job only the same commits.
   */
  private inFlightAuditJob(
    projectId: string,
    auditId: string,
    exceptRecordId: string,
    changes: { fromSha: string; toSha: string } | null,
  ): string | null {
    const covers = (run: DeployAuditRun): boolean =>
      !run.jobChanges || (!!changes && run.jobChanges.fromSha === changes.fromSha && run.jobChanges.toSha === changes.toSha);
    for (const rec of this.deps.projectService.getDeployHistory(projectId)) {
      if (rec.id === exceptRecordId) continue;
      const run = rec.audits?.find((a) => a.auditId === auditId && isJobDeployAudit(a) && a.outcome === 'running' && !a.reportedAt && covers(a));
      if (!run?.jobId) continue;
      const job = this.deps.getJob?.(run.jobId);
      if (job && !job.endedAt && !job.archivedAt) return run.jobId;
    }
    return null;
  }

  /** What a job reviews, from a run it already answers: its commits, or null (the whole project). */
  private auditJobChanges(projectId: string, jobId: string): DeployAuditRun['jobChanges'] {
    return this.auditJobRuns(projectId, jobId)[0]?.audit.jobChanges ?? null;
  }

  /** The audit entries a job answers: every run's, with its record. */
  private auditJobRuns(projectId: string, jobId: string): Array<{ recordId: string; index: number; audit: DeployAuditRun; record: DeployRecord }> {
    const out: Array<{ recordId: string; index: number; audit: DeployAuditRun; record: DeployRecord }> = [];
    for (const record of this.deps.projectService.getDeployHistory(projectId)) {
      record.audits?.forEach((audit, index) => {
        if (audit.jobId === jobId) out.push({ recordId: record.id, index, audit, record });
      });
    }
    return out;
  }

  private auditEntry(projectId: string, recordId: string, index: number): DeployAuditRun | undefined {
    return this.deps.projectService.getDeployHistory(projectId).find((r) => r.id === recordId)?.audits?.[index];
  }

  /** An entry a job's report may still be written to: its job's, not reported yet, not stopped. */
  private static awaitsReport(audit: DeployAuditRun): boolean {
    return !audit.reportedAt && (audit.outcome === 'running' || audit.outcome === 'error');
  }

  /**
   * Every audit job whose report is in, once each, with the latest deploy its
   * report is recorded on — what DeployAuditJobReaper clears away once quiet.
   */
  reportedAuditJobs(): ReportedAuditJob[] {
    const byJob = new Map<string, ReportedAuditJob>();
    for (const project of this.deps.projectService.list(this.deps.serverId)) {
      for (const record of this.deps.projectService.getDeployHistory(project.id)) {
        for (const audit of record.audits ?? []) {
          if (!audit.jobId || !audit.reportedAt) continue;
          const seen = byJob.get(audit.jobId);
          if (seen && seen.deployStartedAt >= record.startedAt) continue;
          byJob.set(audit.jobId, {
            jobId: audit.jobId, projectId: project.id, reportedAt: audit.reportedAt, auditName: audit.name,
            deployId: record.id, deployStartedAt: record.startedAt, environmentName: record.environmentName,
          });
        }
      }
    }
    return [...byJob.values()];
  }

  /**
   * Is `jobId` an audit job whose report has not come in? What `runhq
   * ready-for-review` asks before it lets such a job call itself done.
   */
  auditJobAwaitingReport(job: Pick<Job, 'id' | 'projectId'>): boolean {
    if (!job.projectId) return false;
    return this.auditJobRuns(job.projectId, job.id).some(({ audit }) => DeployService.awaitsReport(audit));
  }

  /**
   * `runhq audit report`: an audit job's answer. Checked against the answer
   * contract (sanitizeDeployAuditResult); the verdict is RunHQ's
   * (deployAuditAnswerOutcome), written to every run the job answers — the
   * deploy waiting on it goes on (or stops) at once; a run that already ended
   * (report only, a restart, a deploy that stopped waiting) gets its result
   * late. The job's round is then done.
   */
  receiveAuditJobReport(job: Pick<Job, 'id' | 'projectId'>, raw: unknown): { outcome: DeployAuditRun['outcome']; runs: Array<{ recordId: string; environmentName: string; deployRunning: boolean }> } {
    if (!job.projectId) throw new DeployAuditReportError('This job is not a deploy audit (it belongs to no project)', 404);
    const runs = this.auditJobRuns(job.projectId, job.id);
    if (!runs.length) throw new DeployAuditReportError('This job is not a deploy audit: `runhq audit report` only answers an audit RunHQ started as a job', 404);
    const open = runs.filter(({ audit }) => DeployService.awaitsReport(audit));
    if (!open.length) {
      const reported = runs.find(({ audit }) => audit.reportedAt);
      throw new DeployAuditReportError(
        reported
          ? 'This audit was already reported; RunHQ keeps the first report. Nothing more to send.'
          : 'The deploy this audit was for was stopped, so the audit was ended; nothing is waiting for a report.',
        409,
      );
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new DeployAuditReportError('The report must be a JSON object with `summary`, `findings` and `coverage` (see `runhq audit help`)', 400);
    const r = raw as Record<string, unknown>;
    const problems: string[] = [];
    if (typeof r.summary !== 'string' || !r.summary.trim()) problems.push('`summary` must be a non-empty string');
    if (!Array.isArray(r.findings)) problems.push('`findings` must be an array (empty when there are none)');
    const coverage = r.coverage as Record<string, unknown> | undefined;
    if (!coverage || typeof coverage !== 'object' || typeof coverage.complete !== 'boolean') problems.push('`coverage.complete` must be true or false');
    else if (coverage.complete === false && (typeof coverage.notReviewed !== 'string' || !coverage.notReviewed.trim())) problems.push('`coverage.notReviewed` must say what was not reviewed when `coverage.complete` is false');
    if (!problems.length) {
      // A finding the store would drop (no known severity, nothing to say) is
      // refused, not silently lost: the coder names which and corrects it.
      const unusable = (r.findings as unknown[])
        .map((f, i) => (sanitizeDeployAuditResult({ summary: '-', findings: [f] })?.findings.length ? null : i + 1))
        .filter((n): n is number => n !== null);
      if (unusable.length) {
        problems.push(`finding${unusable.length === 1 ? '' : 's'} ${unusable.join(', ')} need${unusable.length === 1 ? 's' : ''} a \`severity\` (critical, high, medium, low or info) and a \`title\` or \`detail\``);
      }
    }
    const answer = problems.length ? null : sanitizeDeployAuditResult(raw);
    if (!answer) throw new DeployAuditReportError(`The report was not accepted: ${problems.join('; ') || 'it is not an answer'}. Correct it and send it again.`, 400);

    const now = Date.now();
    const result: Array<{ recordId: string; environmentName: string; deployRunning: boolean }> = [];
    let outcome: DeployAuditRun['outcome'] = 'passed';
    for (const { recordId, index, audit, record } of open) {
      outcome = deployAuditAnswerOutcome(audit.blockAt, answer);
      this.patchAudit(job.projectId, recordId, index, {
        outcome, summary: answer.summary, findings: answer.findings, coverage: answer.coverage,
        error: null, signInNeeded: null, finishedAt: now, reportedAt: now, terminalId: null,
      });
      result.push({ recordId, environmentName: record.environmentName, deployRunning: record.outcome === 'running' });
      console.log(`[DeployService] audit "${audit.name}" on deploy ${recordId} (${record.environmentName}): ${outcome} — reported by job ${job.id}${record.outcome === 'running' ? '' : ' after the deploy ended'}`);
    }
    this.openAuditJobs.delete(job.id);
    for (const settle of [...(this.auditJobWaiters.get(job.id) ?? [])]) settle('reported');
    const counts = answer.findings.length ? `${answer.findings.length} finding${answer.findings.length === 1 ? '' : 's'}` : 'no findings';
    this.deps.auditJobs?.finish(job.id, `Audit reported: ${outcome} · ${counts}`);
    return { outcome, runs: result };
  }

  /**
   * An audit job's status changed: one ended (End session), archived or
   * deleted before it reported can never answer — its runs record that, and a
   * deploy waiting on it stops waiting. Called for every job change; answered
   * from {@link openAuditJobs} without reading history for any other job.
   */
  onAuditJobChange(job: Pick<Job, 'id' | 'endedAt' | 'archivedAt'>, action: 'created' | 'updated' | 'closed' | 'deleted'): void {
    const projectId = this.openAuditJobs.get(job.id);
    if (!projectId) return;
    const why = action === 'deleted' ? 'was deleted' : job.archivedAt ? 'was archived' : job.endedAt ? "'s session was ended" : null;
    if (!why) return;
    this.openAuditJobs.delete(job.id);
    this.failOpenAuditRuns(projectId, job.id, `The audit job${why.startsWith("'") ? why : ` ${why}`} before it reported, so the audit has no verdict.`);
    for (const settle of [...(this.auditJobWaiters.get(job.id) ?? [])]) settle('ended');
  }

  private failOpenAuditRuns(projectId: string, jobId: string, error: string): void {
    for (const { recordId, index, audit } of this.auditJobRuns(projectId, jobId)) {
      if (audit.outcome !== 'running') continue;
      this.patchAudit(projectId, recordId, index, { outcome: 'error', error, finishedAt: Date.now(), terminalId: null });
    }
  }

  /**
   * Boot: every audit job still awaiting its report is watched again, and one
   * whose job is gone or ended (it died with no one to tell) is recorded as
   * such — never left `running` forever.
   */
  private reconcileAuditJobs(projectId: string): void {
    const seen = new Set<string>();
    for (const rec of this.deps.projectService.getDeployHistory(projectId)) {
      for (const audit of rec.audits ?? []) {
        if (!audit.jobId || seen.has(audit.jobId) || !DeployService.awaitsReport(audit)) continue;
        seen.add(audit.jobId);
        const job = this.deps.getJob?.(audit.jobId);
        if (job && !job.endedAt && !job.archivedAt) {
          this.openAuditJobs.set(audit.jobId, projectId);
        } else if (audit.outcome === 'running') {
          this.failOpenAuditRuns(projectId, audit.jobId, job
            ? 'The audit job ended before it reported, so the audit has no verdict.'
            : 'The audit job no longer exists, so the audit has no verdict.');
        }
      }
    }
  }

  /**
   * Watch the deploy-phase PTY — the original single-phase finalize logic:
   * success/failure/cancelled, log capture (redacted), task promotion, and the
   * exactly-once cloud mirror. Unchanged from the pre-test-gate behavior.
   */
  private watchDeployPhase(ctx: {
    projectId: string; recordId: string; env: DeployEnvironment; folder: string;
    secretValues: string[]; deployTerminalId: string;
  }): void {
    const { projectId, recordId, env, folder, secretValues, deployTerminalId } = ctx;
    const captureLog = () => redactSecrets(
      (this.deps.terminalManager.getCleanLog(deployTerminalId) ?? '').slice(-LOG_TAIL_BYTES),
      secretValues,
    );
    this.liveRuns.set(deployTerminalId, () => this.finalizeInterrupted(projectId, recordId, {
      logTail: captureLog() || SHUTDOWN_NOTE,
    }));
    const stopWatchingInput = this.watchInputWait(projectId, recordId, deployTerminalId, secretValues);
    // Finalize when this specific session exits. The TerminalSessionManager
    // emits 'exit' BEFORE deleting the session, so getCleanLog still resolves.
    const onExit = (sessionId: string, code: number, signal = 0) => {
      if (sessionId !== deployTerminalId) return;
      this.deps.terminalManager.off('exit', onExit);
      stopWatchingInput();
      this.liveRuns.delete(deployTerminalId);
      // A halt was requested if EITHER the Stop button ran `interrupt()` (an
      // escalation timer is pending) OR a human typed Ctrl+C straight into the
      // deploy terminal (recorded on the PTY at keystroke time). The
      // `signal === SIGINT` arm is the backstop for a SIGINT that reached the
      // PTY without passing through our write path. Any of them finalizes the
      // run as `cancelled` regardless of the exit code — including exit 0, which
      // is what a command that traps SIGINT and cleans up reports.
      const escalateTimer = this.cancelling.get(deployTerminalId);
      const wasCancelled = escalateTimer !== undefined || this.wasInterruptedByUser(deployTerminalId) || signal === SIGINT;
      if (escalateTimer) {
        clearTimeout(escalateTimer);
        this.cancelling.delete(deployTerminalId);
      }
      // The shutdown killed it and `prepareShutdown` already recorded that —
      // even an exit 0 here (a command trapping SIGHUP) is no release.
      if (this.shuttingDown && !wasCancelled) return;
      const logTail = captureLog();
      const outcome: DeployRecord['outcome'] = wasCancelled ? 'cancelled' : code === 0 ? 'success' : 'failure';
      // The run is over: the checkout may move. Released BEFORE the finished
      // record is announced, so a sync deferred for this run claims the
      // checkout ahead of any run that announcement starts (a scheduled deploy
      // waiting for this one) — that run then ships the merge. The shipped
      // commit below is still read first: it is read synchronously, and a
      // deferred sync begins with a fetch.
      this.releaseCheckout(recordId);
      let finalized = this.deps.projectService.updateDeployRecord(projectId, recordId, {
        outcome,
        exitCode: code,
        finishedAt: Date.now(),
        terminalId: null,
        logTail: logTail || null,
        waitingForInput: null,
        ...(outcome === 'failure' && this.deployFailureSummarizer && logTail ? { deployFailureSummaryPending: true } : {}),
      });
      if (finalized) this.emit(projectId, finalized);
      if (finalized?.deployFailureSummaryPending) void this.runDeployFailureSummary(projectId, recordId, env, code, logTail);

      // Re-resolve the DEPLOYED commit after a successful run. The commit
      // captured at trigger is HEAD *before* the command ran, but a deploy
      // command commonly advances the branch itself (`git pull … && deploy`),
      // so what actually shipped is HEAD *after* it completes. Record that SHA:
      // it reflects the shipped state AND anchors the next deploy's merged-ticket
      // scan range (`prevDeploySha..thisDeploySha`). Anchoring on the stale
      // pre-command SHA leaves the commits this deploy's own pull brought in
      // outside the range, so their tickets are never promoted or recorded — the
      // Deploy tab's Tickets pane comes up empty even though real work went out.
      // Falls back to the start SHA when the branch can't be resolved post-deploy.
      let deployedSha = finalized?.commitSha ?? null;
      if (outcome === 'success') {
        const postSha = this.resolveBranchSha(folder, env.branch);
        if (postSha && postSha !== deployedSha) {
          const withSha = this.deps.projectService.updateDeployRecord(projectId, recordId, { commitSha: postSha });
          if (withSha) { finalized = withSha; this.emit(projectId, withSha); }
        }
        if (postSha) deployedSha = postSha;
      }

      // Mirror the terminal deploy to the cloud so the widget/Deploy tab can show
      // deploy events. The TERMINAL sync fires EXACTLY ONCE per deploy, with the
      // final ticket list, to avoid a race: a successful auto-update deploy
      // resolves its shipped tickets asynchronously below, so syncing here first
      // (empty) and again later could land out of order and clobber the tickets
      // with []. So: when a ticket-resolving pass will run, defer the sync to it;
      // otherwise (non-success, or auto-update off) there are no tickets to wait
      // for — mirror now. Best-effort, never blocks. (The separate start-of-run
      // `running` mirror never carries tickets and can't clobber these — the
      // cloud ignores a `running` upsert once a terminal outcome landed.)
      const willResolveTickets = outcome === 'success' && promotesTasks(env);
      if (finalized && !willResolveTickets) void this.syncDeployToCloud(finalized);

      if (willResolveTickets) {
        void this.applyTaskStatusUpdates(projectId, env, deployedSha, folder, finalized)
          .then((updatedTasks) => {
            let rec = finalized;
            if (updatedTasks.length) {
              const withTasks = this.deps.projectService.updateDeployRecord(projectId, recordId, {
                updatedTaskIds: updatedTasks.map((t) => t.canonicalTaskId),
                updatedTasks,
              });
              if (withTasks) {
                this.emit(projectId, withTasks);
                rec = withTasks;
              }
            }
            // Single mirror, with the resolved ticket list (possibly empty).
            if (rec) void this.syncDeployToCloud(rec);
          })
          .catch((err) => {
            console.warn(`[DeployService] task auto-update failed for deploy ${recordId}:`, err);
            // Still mirror the deploy even if resolving its tickets failed.
            if (finalized) void this.syncDeployToCloud(finalized);
          });
      }
    };
    this.deps.terminalManager.on('exit', onExit);
  }

  /**
   * Mirror a phase terminal's input waits onto the run's record, so the Deploy
   * tab (and every device showing it) says the run is waiting for someone to
   * type rather than "Running" while it sits on a question. The prompt is
   * redacted like the log. Returns the unsubscribe, called when the phase's
   * PTY exits (the exit's own write clears the field).
   */
  private watchInputWait(projectId: string, recordId: string, terminalId: string, secretValues: string[]): () => void {
    const onWait = (sessionId: string, wait: TerminalInputWait | null) => {
      if (sessionId !== terminalId) return;
      const current = this.deps.projectService.getDeployHistory(projectId).find((r) => r.id === recordId);
      // A phase hand-off or a finalize already moved the run off this terminal.
      if (!current || current.outcome !== 'running' || current.terminalId !== terminalId) return;
      const waitingForInput: DeployInputWait | null = wait
        // Redact the whole line, THEN shorten: cut first and a secret straddling
        // the cut survives as an unmatched prefix.
        ? { since: wait.since, prompt: wait.prompt === null ? null : redactSecrets(wait.prompt, secretValues).slice(0, DEPLOY_PROMPT_MAX), process: wait.process }
        : null;
      const rec = this.deps.projectService.updateDeployRecord(projectId, recordId, { waitingForInput });
      if (rec) this.emit(projectId, rec);
    };
    this.deps.terminalManager.on('input-wait', onWait);
    return () => this.deps.terminalManager.off('input-wait', onWait);
  }

  /**
   * Best-effort inference parse of a failed (or `stopped`-partway) test run →
   * {@link DeployRecord.testReport}. Never throws; a missing parser (or any
   * error) just clears `testReportPending` and leaves `testReport` null with
   * the raw `testLogTail` intact.
   */
  private async runTestFailureParse(
    projectId: string, recordId: string, env: DeployEnvironment, output: string, opts: { stopped?: boolean } = {},
  ): Promise<void> {
    let testReport: DeployRecord['testReport'] = null;
    try {
      if (this.testResultParser) {
        testReport = await this.testResultParser.parse({ testCommand: env.testCommand ?? '', output, ...(opts.stopped ? { stopped: true } : {}) });
      }
    } catch (err) {
      console.warn(`[DeployService] test-failure parse threw for deploy ${recordId}:`, err);
    }
    const rec = this.deps.projectService.updateDeployRecord(projectId, recordId, {
      testReport: testReport ?? null,
      testReportPending: false,
    });
    if (rec) this.emit(projectId, rec);
  }

  /**
   * Best-effort summary of why a deploy command failed → {@link DeployRecord.deployFailureSummary}.
   * Never throws; no summary just clears `deployFailureSummaryPending`, leaving the raw log.
   */
  private async runDeployFailureSummary(projectId: string, recordId: string, env: DeployEnvironment, exitCode: number, output: string): Promise<void> {
    let summary: string | null = null;
    try {
      summary = (await this.deployFailureSummarizer?.summarize({ command: env.command, exitCode, output })) ?? null;
    } catch (err) {
      console.warn(`[DeployService] deploy-failure summary threw for deploy ${recordId}:`, err);
    }
    const rec = this.deps.projectService.updateDeployRecord(projectId, recordId, {
      deployFailureSummary: summary,
      deployFailureSummaryPending: false,
    });
    if (rec) this.emit(projectId, rec);
  }

  /**
   * Remember the ticket a failure-panel button filed for a run, so the run's
   * panel opens that ticket from then on instead of offering to file another.
   * The ticket itself is created through the ordinary task path first; this
   * only records the link, and broadcasts the updated record so every open
   * Deploy panel (any device) swaps its button at once.
   */
  async linkTicket(opts: { projectId: string; recordId: string; kind: DeployTicketKind; todoId: string }): Promise<DeployRecord> {
    const { projectId, recordId, kind, todoId } = opts;
    if (!isDeployTicketKind(kind)) throw new DeployError(`Unknown ticket kind: ${kind}`, 400);
    const record = this.deps.projectService.getDeployHistory(projectId).find((r) => r.id === recordId);
    if (!record) throw new DeployError('Deploy run not found', 404);
    if (this.deps.taskReadService) {
      const todo = await this.deps.taskReadService.get(todoId);
      if (!todo) throw new DeployError('Ticket not found', 404);
      if (todo.projectId && todo.projectId !== projectId) {
        throw new DeployError('Ticket belongs to another project', 400);
      }
    }
    // Re-read inside the write: the existence check above awaited, and the run
    // may have been patched (e.g. its test report landed) in the meantime.
    const current = this.deps.projectService.getDeployHistory(projectId).find((r) => r.id === recordId);
    const updated = this.deps.projectService.updateDeployRecord(projectId, recordId, {
      filedTickets: { ...current?.filedTickets, [kind]: todoId },
    });
    if (!updated) throw new DeployError('Deploy run not found', 404);
    this.emit(projectId, updated);
    return updated;
  }

  /**
   * Forget a deleted ticket on every run that linked it, so that run's panel
   * offers to file again. Only a real deletion clears a link — an archived or
   * closed ticket is still the run's ticket. The server is the one place that
   * sees the deletion for every client; a client-side "is it still in my task
   * cache" guess cannot tell deleted from merely not loaded (archived tickets
   * are left out of the lean list; mobile loads no full id index at all).
   */
  forgetTicket(todo: Pick<Todo, 'id' | 'projectId'>): void {
    const projectIds = todo.projectId
      ? [todo.projectId]
      : this.deps.projectService.list(this.deps.serverId).map((p) => p.id);
    for (const projectId of projectIds) {
      for (const rec of this.deps.projectService.getDeployHistory(projectId)) {
        const filed = rec.filedTickets;
        if (!filed) continue;
        const kept = Object.fromEntries(Object.entries(filed).filter(([, id]) => id !== todo.id));
        if (Object.keys(kept).length === Object.keys(filed).length) continue;
        const updated = this.deps.projectService.updateDeployRecord(projectId, rec.id, { filedTickets: kept });
        if (updated) this.emit(projectId, updated);
      }
    }
  }

  /**
   * Halt a running deploy. Sends SIGINT (Ctrl+C) to the deploy PTY so the
   * command's own trap/cleanup handlers run, then escalates to a hard kill after
   * {@link CANCEL_ESCALATE_MS} if the process is still alive. The run's `onExit`
   * handler finalizes it as `cancelled`. Returns the (still-`running`) record.
   */
  /**
   * Untick (`skipped: true`) or tick back an audit of a running deploy the run
   * has not reached yet — changing your mind mid-run instead of stopping and
   * starting over. An unticked audit is recorded `skipped` (with who) and the
   * audit phase passes over it; with every audit unticked the run goes from
   * its tests straight to the deploy command. A `changes` audit skipped here
   * reviews these changes on its next run, as it reviews from its last pass.
   */
  setAuditSkipped(opts: { projectId: string; recordId: string; auditId: string; skipped: boolean; userId?: string | null; userName?: string | null }): DeployRecord {
    const { projectId, recordId, auditId, skipped } = opts;
    const record = this.deps.projectService.getDeployHistory(projectId).find((r) => r.id === recordId);
    if (!record) throw new DeployError('Deploy run not found', 404);
    const index = record.audits?.findIndex((a) => a.auditId === auditId) ?? -1;
    if (index < 0) throw new DeployError('This deploy does not run that audit', 404);
    const audit = record.audits![index]!;
    // Already as asked (a double click, another viewer): not an error.
    if (skipped ? audit.outcome === 'skipped' && audit.skippedBy : audit.outcome === 'queued') return record;
    if (!deployAuditSkipToggleable(record, auditId)) {
      throw new DeployError(record.outcome !== 'running' ? 'This deploy has ended' : `${audit.name} has already started`, 409);
    }
    const rec = this.patchAudit(projectId, recordId, index, skipped
      ? { outcome: 'skipped', skippedBy: { userId: opts.userId ?? null, userName: opts.userName ?? null } }
      : { outcome: 'queued', skippedBy: null });
    console.log(`[DeployService] ${opts.userName ?? 'someone'} ${skipped ? 'unticked' : 'ticked back'} audit "${audit.name}" on running deploy ${recordId}`);
    return rec ?? record;
  }

  interrupt(opts: { projectId: string; recordId: string; userId?: string | null }): DeployRecord {
    const { projectId, recordId } = opts;
    const record = this.deps.projectService.getDeployHistory(projectId).find((r) => r.id === recordId);
    if (!record) throw new DeployError('Deploy run not found', 404);
    // In the audit phase Stop is also heard between terminals (fetching a
    // skill, between two audits): the phase checks the flag before each step.
    const auditPhase = record.outcome === 'running' ? this.auditPhases.get(recordId) : undefined;
    if (auditPhase) {
      auditPhase.cancelRequested = true;
      // Waiting on an audit job's report: stop waiting now (runAuditJob ends the job).
      auditPhase.wake?.();
      if (!record.terminalId) return record;
    }
    if (record.outcome !== 'running' || !record.terminalId) {
      throw new DeployError('Deploy is not running', 409);
    }

    const terminalId = record.terminalId;
    // Already halting — a second Stop click is a no-op, not an error.
    if (this.cancelling.has(terminalId)) return record;

    // Ctrl+C first: let the command interrupt itself gracefully.
    this.deps.terminalManager.write(terminalId, '\x03');

    // Escalate to a hard kill if it ignores SIGINT. Unref so a pending timer
    // never keeps the process alive on its own.
    const timer = setTimeout(() => {
      if (this.deps.terminalManager.getSession(terminalId)) {
        this.deps.terminalManager.close(terminalId);
      }
    }, CANCEL_ESCALATE_MS);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    this.cancelling.set(terminalId, timer);

    return record;
  }

  private resolveBranchSha(folder: string, branch: string): string | null {
    if (!/^[\w./-]+$/.test(branch)) return null;
    // Hardened + run as the tree's owning account when jobs are isolated (never root in a job-writable repo, whose
    // config reading would run as root — see gitExec/IsolationPolicy).
    const res = runGitSync(folder, ['rev-parse', branch]);
    // Branch may not exist locally (e.g. CI-only); the diff scan then no-ops.
    return res.code === 0 ? res.stdout.trim() || null : null;
  }

  /**
   * Promote tasks to this environment's deploy status (`deployed:<env.id>`) as a
   * pipeline: every task currently at `merged` — or at a deploy status for an
   * environment ranked *below* this one — moves up to this environment. So
   * deploying production sweeps all current staging tasks up to production, and
   * never demotes anything already at or past this environment.
   *
   * A safety net first marks any merged-but-unmarked branch in the deploy range
   * (`prevSuccessfulDeploySha..currentSha`; or the last
   * {@link FIRST_DEPLOY_SCAN_LIMIT} commits on a first deploy) as `merged`, so a
   * branch merged outside RunHQ's own merge triggers still gets promoted.
   *
   * "Merged-but-unmarked" is decided by the BRANCH, not by the merge commit
   * alone ({@link landedBranches}). A merge commit is a fact about one merge,
   * and a ticket sitting below `merged` beneath one is not always a missed
   * webhook: it is also exactly what the cloud writes on purpose when a NEW pull
   * request opens on a branch that already shipped (a resumed job's second
   * round — `taskStatusForPrStep` demotes the shipped ticket to `done`). Marking
   * such a ticket `merged` here, and then sweeping it to deployed, is how a job
   * with an open PR came to wear the deploy rocket and vanish from the
   * "waiting to be merged" count. So the net only writes when the branch's work
   * has all landed; a branch with unlanded commits is a live round, and its
   * ticket stays where the cloud put it.
   *
   * Finally, each promoted task's jobs whose branch has no remaining diff vs base
   * (fully merged, nothing left to ship) are auto-closed (archived) — this
   * replaces the old `done`-keyed auto-archive that the lifecycle change retires.
   *
   * Every status change the pass makes is the DEPLOYER's action, not an
   * anonymous one: the BE PATCH names the initiator as the acting user (so the
   * cloud attributes the change to them, self-suppresses their own
   * notifications, and records them as the ticket's last interactor), and each
   * change is logged on the ticket as a `status_change` authored by the
   * initiator and stamped with the deploy that made it — the same entry a
   * hand-made status change writes, so a shipped ticket's log reads "<who>
   * changed status Merged → Deployed → production" instead of going silent
   * between `pr_linked` and the deployed status. A deploy with no acting user
   * stays a system action. The log is best-effort: a failed write is warned
   * about and never undoes the promotion it describes.
   *
   * Returns the tickets that were actually promoted (canonical id + local todo id
   * + title snapshot), for both the deploy record and the cloud mirror.
   */
  private async applyTaskStatusUpdates(
    projectId: string,
    env: DeployEnvironment,
    currentSha: string | null,
    folder: string,
    deploy: DeployAttribution | null,
  ): Promise<Array<{ canonicalTaskId: string; todoId: string; title: string }>> {
    const { jobService, taskReadService, canonicalTaskApi, serverId } = this.deps;
    if (!jobService || !taskReadService || !canonicalTaskApi) return [];

    const project = this.deps.projectService.get(projectId);
    const environments = project?.deployConfig?.environments ?? [];
    const projectName = project?.name ?? null;
    const targetStatus = makeDeployedStatus(env.id);
    const mergedRank = todoStatusRank('merged', environments);
    const updated: Array<{ canonicalTaskId: string; todoId: string; title: string }> = [];
    const initiatorId = deploy?.triggeredByUserId ?? null;

    const setStatus = async (todo: Todo, status: string): Promise<void> => {
      const from = todo.status;
      await canonicalTaskApi.updateTask(todo.canonicalTaskId!, {
        status,
        workspaceProjectId: projectId,
        workspaceProjectName: projectName,
        // The change is the initiator's: without `actingUserId` the BE's
        // server-token route defaults to actor=agent (see routes/todos.ts).
        ...(initiatorId ? { actingUserId: initiatorId, last_interactor_user_id: initiatorId } : {}),
      });
      // Anchor the auto-close-deployed-jobs timer at the moment the task first
      // enters a deployed status (set-once; cleared if it ever leaves one).
      if (isDeployedStatus(status)) this.deps.executionStateService?.markDeployed(todo.id, Date.now());
      else this.deps.executionStateService?.clearDeployed(todo.id);
      const refreshed = await taskReadService.get(todo.id);
      if (refreshed) this.deps.eventBus.emit('todo:change', refreshed, 'updated');
      await this.recordStatusChange(todo, from, status, env, deploy);
    };

    // 1) Safety net: mark merged-but-unmarked branches in the deploy range → merged,
    //    but only those whose work has all landed (see this method's doc).
    if (currentSha) {
      const mergedInRange = await this.ticketsMergedInRange(projectId, env, folder, currentSha, async (todoId) => {
        try {
          return await taskReadService.get(todoId);
        } catch (err) {
          console.warn(`[DeployService] failed to read task ${todoId} for the merged-branch net:`, err);
          return null;
        }
      });
      const candidates = mergedInRange.filter(({ todo }) => todoStatusRank(todo.status, environments) < mergedRank);
      const landed = await this.landedBranches(projectId, env, candidates.map((c) => c.branch));
      for (const { todo, branch } of candidates) {
        if (!landed.has(branch)) continue;
        try {
          await setStatus(todo, 'merged');
        } catch (err) {
          console.warn(`[DeployService] failed to mark branch ${branch} merged:`, err);
        }
      }
    }

    // 2) Pipeline promotion: merged or a lower-ranked deployed env → this env.
    // Closing each promoted task's finished jobs is the opt-in second half of
    // the environment's action (`promote_and_close`); `promote` stops at the
    // status change and leaves the jobs open.
    // Only tickets whose work is in the commit this run shipped: a PR merged
    // while the run tested and deployed is `merged` by now, but went out with
    // nothing (see `ticketsShippedIn`).
    const alsoCloseJobs = closesFinishedJobs(env);
    const all = await taskReadService.list({ serverId, projectId, includeArchived: false });
    const staged = all.filter((todo): todo is Todo & { canonicalTaskId: string } => !!todo.canonicalTaskId && isStagedForDeploy(todo.status, env.id, environments)); // only merged..below-target; never demote
    const shipped = await this.ticketsShippedIn(projectId, env, currentSha, staged);
    for (const todo of staged) {
      if (!shipped.has(todo.id)) continue;
      try {
        await setStatus(todo, targetStatus);
        updated.push({ canonicalTaskId: todo.canonicalTaskId, todoId: todo.id, title: todo.title });
        if (alsoCloseJobs) {
          await this.autoCloseFullyMergedJobs(projectId, todo.id, {
            environmentId: env.id,
            environmentName: env.name ?? null,
            deployId: deploy?.id ?? null,
            commitSha: currentSha,
            triggeredByUserId: initiatorId,
          });
        }
      } catch (err) {
        console.warn(`[DeployService] failed to promote task ${todo.id} to ${targetStatus}:`, err);
      }
    }
    return updated;
  }

  /**
   * Log one status change a deploy made to a ticket, attributed to the deploy's
   * initiator (a member) — or to the system when the run had no acting user.
   * The metadata names the run and environment so the entry can be traced back
   * to the exact deploy. Best-effort: a write failure is logged, never thrown.
   */
  private async recordStatusChange(
    todo: Todo,
    from: string,
    to: string,
    env: DeployEnvironment,
    deploy: DeployAttribution | null,
  ): Promise<void> {
    const { canonicalTaskApi } = this.deps;
    if (!canonicalTaskApi) return;
    const initiatorId = deploy?.triggeredByUserId ?? null;
    try {
      const entry = await canonicalTaskApi.addActivity(todo.canonicalTaskId!, {
        type: 'status_change',
        metadata: {
          from,
          to,
          ...(deploy ? { deployId: deploy.id } : {}),
          environmentId: env.id,
          environmentName: env.name,
        },
        createdByType: initiatorId ? 'member' : 'system',
        createdById: initiatorId,
        createdByName: initiatorId ? (deploy?.triggeredByUserName ?? null) : null,
      });
      this.deps.eventBus.emit('activity:created', toActivityLogEntry(entry));
    } catch (err) {
      console.warn(`[DeployService] failed to log ${from} → ${to} on task ${todo.id} for deploy ${deploy?.id ?? '?'}:`, err);
    }
  }

  /**
   * Read-only preview of the tickets a deploy to `environmentId` would promote —
   * the merged/staged set — WITHOUT mutating any task. Mirrors
   * {@link applyTaskStatusUpdates}: the status-ranked sweep (merged..below-target)
   * plus the merged-branch safety net (branches merged in the deploy range whose
   * task status hasn't reached `merged` yet). Computed independently of
   * `env.onDeploySuccess` — it answers "what's merged/staged for this branch",
   * which the operator wants to see before deploying regardless of auto-promotion.
   */
  async previewDeployTickets(projectId: string, environmentId: string): Promise<DeployPendingPreview> {
    const project = this.deps.projectService.get(projectId);
    if (!project) throw new DeployError('Project not found', 404);
    const env = configuredEnvironment(project, environmentId);
    if (!env) throw new DeployError('Deploy environment not configured', 404);

    const environments = project.deployConfig?.environments ?? [];
    const branch = env.branch;
    const folder = project.startingFolder ?? null;
    const commitSha = folder ? this.resolveBranchSha(folder, branch) : null;
    const base = { environmentId, environmentName: env.name, branch, commitSha };

    const staged = await this.findStagedTodos(projectId, env, folder);
    return {
      ...base,
      tickets: staged
        .filter((t) => !!t.canonicalTaskId)
        .map((t) => ({ canonicalTaskId: t.canonicalTaskId!, todoId: t.id, title: t.title })),
    };
  }

  private async findStagedTodos(
    projectId: string,
    env: DeployEnvironment,
    folder: string | null,
  ): Promise<Todo[]> {
    const project = this.deps.projectService.get(projectId);
    if (!project) throw new DeployError('Project not found', 404);

    const { jobService, taskReadService, serverId } = this.deps;
    if (!jobService || !taskReadService) return [];

    const environments = project.deployConfig?.environments ?? [];
    const branch = env.branch;
    const commitSha = folder ? this.resolveBranchSha(folder, branch) : null;
    const targetRank = todoStatusRank(makeDeployedStatus(env.id), environments);

    const byTodoId = new Map<string, Todo>();
    const add = (t: Todo): void => {
      if (t.canonicalTaskId && !byTodoId.has(t.id)) byTodoId.set(t.id, t);
    };

    // Non-archived tasks — the exact population the real deploy can promote (its
    // step-2 sweep lists `includeArchived: false`). Both the status sweep and the
    // merged-branch net resolve against this so the preview matches what ships.
    const all = await taskReadService.list({ serverId, projectId, includeArchived: false });
    const byId = new Map(all.map((t) => [t.id, t]));

    // 1) Status-ranked sweep: every non-archived task at merged..below-target
    //    whose work is in the commit the deploy would ship — the same filter the
    //    real promotion applies. While a run is live the checkout is held at the
    //    commit it ships, so a PR merged mid-run is left for the next deploy here too.
    const statusStaged = all.filter((todo) => !!todo.canonicalTaskId && isStagedForDeploy(todo.status, env.id, environments));
    const shipped = await this.ticketsShippedIn(projectId, env, commitSha, statusStaged);
    for (const todo of statusStaged) {
      if (shipped.has(todo.id)) add(todo);
    }

    // 2) Merged-branch safety net (read-only): branches merged in the deploy range
    //    whose task status hasn't reached `merged` yet — at deploy time they'd be
    //    marked `merged` and then swept, so the preview must include them too. Only
    //    non-archived, below-target tasks can actually ship, so resolve via `byId`.
    //    Same landed filter as the write (see `applyTaskStatusUpdates`): a branch
    //    with unlanded work will not be marked, so it must not be previewed.
    if (folder && commitSha) {
      const mergedInRange = await this.ticketsMergedInRange(projectId, env, folder, commitSha, async (id) => byId.get(id) ?? null);
      // Same reach as the sweep: include only if it wouldn't already be at/past
      // the target env (a branch merged long ago may already be deployed).
      const pending = mergedInRange.filter(({ todo }) => !byTodoId.has(todo.id) && todoStatusRank(todo.status, environments) < targetRank);
      const landed = await this.landedBranches(projectId, env, pending.map((p) => p.branch));
      for (const { todo, branch } of pending) {
        if (landed.has(branch)) add(todo);
      }
    }

    return [...byTodoId.values()];
  }

  /**
   * The tickets whose branch a merge commit in the deploy range names —
   * `prevSuccessfulDeploySha..currentSha` for `env`, or the first-deploy window
   * — resolved through `lookup` and deduped by ticket (the first branch naming
   * a ticket wins, as the scan has always done). One resolution shared by the
   * promotion and its preview, so the two cannot read the same range
   * differently.
   */
  private async ticketsMergedInRange(
    projectId: string,
    env: DeployEnvironment,
    folder: string,
    currentSha: string,
    lookup: (todoId: string) => Promise<Todo | null>,
  ): Promise<Array<{ todo: Todo; branch: string }>> {
    const { jobService, serverId } = this.deps;
    if (!jobService) return [];
    const prior = this.deps.projectService.getDeployHistory(projectId)
      .find((r) => r.environmentId === env.id && r.outcome === 'success' && r.commitSha && r.commitSha !== currentSha);
    const branches = await this.collectMergedBranches(folder, prior?.commitSha ?? null, currentSha);

    const out: Array<{ todo: Todo; branch: string }> = [];
    const seen = new Set<string>();
    for (const branch of branches) {
      const todoId = jobService.getByGitBranch(serverId, branch)?.todoId;
      if (!todoId || seen.has(todoId)) continue;
      seen.add(todoId);
      const todo = await lookup(todoId);
      if (todo?.canonicalTaskId) out.push({ todo, branch });
    }
    return out;
  }

  /**
   * Which of `todos` (already at merged..below-target) have their work in
   * `commit` — the commit a deploy ships — by todo id.
   *
   * A ticket's status says its PR merged, not WHEN: a PR merged on GitHub while
   * a deploy ran its tests reads `merged` by the time the run finishes, though
   * the checkout the run shipped was held at the commit it started from (see
   * `DeployCheckoutGuard`). Promoting by status alone recorded such tickets as
   * shipped by a deploy that never carried them. Git is the evidence: each of
   * the ticket's job branches, measured against the deployed commit itself.
   *
   * Per ticket, over the branches that hold work (a branch the repo no longer
   * has, or an empty one, says nothing either way):
   *  - every such branch landed in `commit` → shipped;
   *  - none landed in `commit` → not shipped: its merged work is outside the deploy;
   *  - some did, some didn't → the others are either a later round merged after
   *    the deployed commit (the ticket's current `merged` is about THAT round —
   *    not shipped) or an abandoned round that never landed anywhere (shipped).
   *    Which one is read off the environment branch's tip.
   * A ticket with no branch evidence at all (merged by hand, branches gone)
   * ships as before. Without a commit or a repo service there is nothing to
   * measure against, and every ticket ships, as before.
   */
  private async ticketsShippedIn(projectId: string, env: DeployEnvironment, commit: string | null, todos: Todo[]): Promise<Set<string>> {
    const shipped = new Set(todos.map((t) => t.id));
    const { jobService, repoService } = this.deps;
    if (!commit || !jobService || !repoService || todos.length === 0) return shipped;

    const branchesOf = new Map<string, string[]>();
    for (const todo of todos) {
      const branches = [...new Set(jobService.listByTodoId(todo.id, { includeArchived: true }).map((j) => j.gitBranch).filter((b): b is string => !!b && b !== env.branch))];
      if (branches.length) branchesOf.set(todo.id, branches);
    }
    const all = [...new Set([...branchesOf.values()].flat())];
    if (!all.length) return shipped;

    let atCommit: Map<string, RepoBranchStatus>;
    try {
      const { statuses } = await repoService.getBranchStatusesAt(projectId, all, { commit, baseBranch: env.branch });
      atCommit = new Map(statuses.map((s) => [s.branch, s]));
    } catch (err) {
      console.warn(`[DeployService] could not tell which tickets ${commit.slice(0, 12)} carries; promoting by status:`, err);
      return shipped;
    }
    const holdsWork = (s: RepoBranchStatus | undefined): s is RepoBranchStatus => !!s && (s.mergedIntoBase === true || (s.ahead ?? 0) > 0);

    const mixed = new Map<string, string[]>();
    for (const [todoId, branches] of branchesOf) {
      const withWork = branches.filter((b) => holdsWork(atCommit.get(b)));
      if (!withWork.length) continue;
      const outside = withWork.filter((b) => atCommit.get(b)!.mergedIntoBase !== true);
      if (!outside.length) continue;
      if (outside.length === withWork.length) shipped.delete(todoId);
      else mixed.set(todoId, outside);
    }
    if (!mixed.size) return shipped;

    // Mixed tickets: is the work outside the deploy on the environment branch now?
    try {
      const { statuses } = await repoService.getBranchStatuses(projectId, [...new Set([...mixed.values()].flat())], { baseBranch: env.branch });
      const landedNow = new Set(statuses.filter((s) => s.mergedIntoBase === true).map((s) => s.branch));
      for (const [todoId, outside] of mixed) {
        if (outside.some((b) => landedNow.has(b))) shipped.delete(todoId);
      }
    } catch (err) {
      console.warn(`[DeployService] could not read the ${env.branch} tip for tickets with work outside ${commit.slice(0, 12)}; holding them:`, err);
      for (const todoId of mixed.keys()) shipped.delete(todoId);
    }
    return shipped;
  }

  /**
   * Which of `branches` have ALL their work in the environment's branch — the
   * one question the merged-branch safety net must answer before it writes.
   *
   * The signal is `mergedIntoBase` from the repo's own branch status: the same
   * fact the job header's "Already merged" chip and {@link autoCloseFullyMergedJobs}
   * already trust, measured against the environment's branch (what this deploy
   * ships), so the net and the auto-close beside it cannot disagree about a
   * branch. `true` means every branch commit's changes are in base — a plain
   * merge, a squash, a cherry-pick all read alike. `false` is a branch with
   * commits base does not have: a live round of work, whatever an older merge
   * commit says. `null` is "no base resolved" and is treated as not landed,
   * because an unverifiable branch is not grounds for a status write.
   *
   * A branch the repo no longer HAS is landed: the merge commit is the only
   * evidence and nothing live contradicts it — that is the branch deleted after
   * its merge, which is exactly the "merged outside RunHQ, never marked" case
   * the net exists for.
   *
   * Without a repo service the net cannot judge and marks nothing, matching the
   * auto-close beside it. Better a ticket a person advances by hand than one the
   * deploy advances on a guess.
   */
  private async landedBranches(projectId: string, env: DeployEnvironment, branches: string[]): Promise<Set<string>> {
    const landed = new Set<string>();
    const { repoService } = this.deps;
    if (!repoService || branches.length === 0) return landed;
    const { statuses, unknown } = await repoService.getBranchStatuses(projectId, branches, { baseBranch: env.branch });
    for (const status of statuses) {
      if (status.mergedIntoBase === true) landed.add(status.branch);
    }
    for (const branch of unknown) landed.add(branch);
    return landed;
  }

  /**
   * Auto-close (archive) a task's jobs whose branch has no remaining diff vs the
   * base — i.e. fully merged, nothing left to ship. Best-effort per job. Each
   * archive is stamped with the deploy that caused it (`deployContext`), so the
   * job can say why it left the list. A
   * pinned job — or one a person un-archived — is the user opting out of
   * automatic removal, so it is skipped
   * before the merge check (`archive()` would refuse it anyway; skipping here
   * also spares the git round-trip).
   *
   * A job whose coder is mid-turn is skipped too. `archive()` refuses a job
   * whose STATUS is not at rest, but `runhq ready-for-review` marks a job
   * `completed` from inside a turn that then carries on — so a deploy landing
   * in that window archived a job its coder was still working in. The coder's
   * own account is asked instead, and a job left open here is the reaper's to
   * judge once the work has actually stopped.
   */
  private async autoCloseFullyMergedJobs(
    projectId: string,
    todoId: string,
    deployContext: Omit<Extract<JobArchiveReason, { kind: 'deploy_promotion' }>, 'kind' | 'gitBranch'>,
  ): Promise<void> {
    const { jobService, repoService } = this.deps;
    if (!jobService || !repoService) return;
    for (const job of jobService.listByTodoId(todoId, { includeArchived: false })) {
      if (!job.gitBranch || isJobKeptFromAutomaticArchive(job)) continue;
      const midTurn = this.deps.coderMidTurn?.(job.id) ?? null;
      if (midTurn) {
        console.log(`[DeployService] not closing job ${job.id} (${job.gitBranch}) after the deploy: ${midTurn}`);
        continue;
      }
      try {
        const summary = await repoService.getBranchSummary(projectId, job.gitBranch);
        if (summary.mergedIntoBase !== true) continue;
        // The branch is what the user recognises the job by, so it goes in the
        // reason rather than being re-derived from a job row that may since
        // have moved on.
        if (jobService.archive(job.id, { kind: 'deploy_promotion', ...deployContext, gitBranch: job.gitBranch })) {
          const refreshed = jobService.get(job.id);
          if (refreshed) this.deps.eventBus.emit('job:change', refreshed, 'updated');
        }
      } catch (err) {
        console.warn(`[DeployService] auto-close check failed for job ${job.id} (${job.gitBranch}):`, err);
      }
    }
  }

  /**
   * Extract merged-branch names from merge commits in the deploy range. Handles
   * GitHub's default merge-commit subject (`Merge pull request #N from
   * owner/branch`), `git merge`'s (`Merge branch 'branch'`), and bare
   * `ticket-*` references (RunHQ task branches surface this way on squash).
   */
  private async collectMergedBranches(
    folder: string,
    prevSha: string | null,
    currentSha: string,
  ): Promise<Set<string>> {
    const range = prevSha ? `${prevSha}..${currentSha}` : currentSha;
    const args = ['log', '--pretty=format:%s'];
    if (prevSha) args.push(range);
    else args.push(`--max-count=${FIRST_DEPLOY_SCAN_LIMIT}`, currentSha);

    let stdout: string;
    try {
      stdout = await runGit(folder, args);
    } catch (err) {
      if (err instanceof GitError) return new Set();
      throw err;
    }

    const branches = new Set<string>();
    for (const subject of stdout.split('\n')) {
      if (!subject) continue;
      let m = subject.match(/Merge pull request #\d+ from [^/\s]+\/(\S+)/);
      if (m) branches.add(m[1]);
      m = subject.match(/Merge branch '([^']+)'/);
      if (m) branches.add(m[1].replace(/^origin\//, ''));
      // Bare ticket-* references (squash merges drop the branch name but keep it
      // in the subject, e.g. "Add deploy tab (#42)").
      for (const tm of subject.matchAll(/\bticket-[\w-]+/g)) branches.add(tm[0]);
    }
    return branches;
  }

  /**
   * The checkout's folder when a base sync is moving it right now — and so a
   * run starting there must wait — else null.
   */
  private movingFolder(projectId: string): string | null {
    const folder = this.deps.projectService.get(projectId)?.startingFolder;
    return folder && this.deps.checkoutGuard?.isMoving(folder) ? folder : null;
  }

  /** The run no longer uses its checkout (every road a run ends by calls this; idempotent). */
  private releaseCheckout(recordId: string): void {
    this.deps.checkoutGuard?.release(recordId);
  }

  /**
   * Announce a run's change. A run that is over releases its environment's
   * queued deploy — AFTER the announcement, so every viewer has seen this run
   * end before the next one appears (the Deploy tab then follows the new run),
   * and anything waiting on this run's end sees the queued deploy as the
   * environment's next run ({@link isRunning}) rather than starting its own.
   * Every way a run ends announces it, so this is the one place to hook.
   */
  private emit(projectId: string, record: DeployRecord): void {
    this.deps.eventBus.emit('deploy:update', { projectId, record });
    if (record.outcome !== 'running') this.startQueued(projectId, record.environmentId);
  }

  /**
   * Mirror a deploy record to the cloud (best-effort). The cloud stores it in
   * the `deploys`/`deploy_tickets` tables so the widget, Deploy tab and the
   * Home cockpit can render deploy state: once at trigger time (outcome
   * `running`, so an in-flight run is visible without touching the workspace)
   * and again per terminal transition. Idempotent on the deploy id — a re-sync
   * (after ticket ids resolve) just upserts, and the cloud enforces that a
   * `running` sync can never overwrite a terminal row (outcomes are monotonic).
   * Failures are logged and swallowed — the deploy itself must never be undone
   * by a mirror hiccup.
   */
  private async syncDeployToCloud(record: DeployRecord): Promise<void> {
    const { canonicalTaskApi } = this.deps;
    if (!canonicalTaskApi?.syncDeploy) return;
    try {
      await canonicalTaskApi.syncDeploy({
        id: record.id,
        workspaceProjectId: record.projectId,
        workspaceProjectName: this.deps.projectService.get(record.projectId)?.name ?? null,
        environmentId: record.environmentId,
        environmentName: record.environmentName,
        branch: record.branch,
        commitSha: record.commitSha ?? null,
        outcome: record.outcome,
        triggeredByUserId: record.triggeredByUserId ?? null,
        triggeredByName: record.triggeredByUserName ?? null,
        startedAt: record.startedAt,
        finishedAt: record.finishedAt ?? null,
        tickets: (record.updatedTasks ?? []).map((t) => ({ taskId: t.canonicalTaskId, title: t.title })),
      });
    } catch (err) {
      console.warn(`[DeployService] cloud deploy sync failed for ${record.id}:`, err);
    }
  }
}
