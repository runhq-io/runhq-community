/**
 * Job Activity Monitor
 *
 * Determines job status by polling tool sessions (terminals, chat)
 * for recent output. No gates, no event forwarding, no agent-level fan-out.
 *
 * Status is derived from one question: "did any tool on this job produce
 * output in the last N seconds?"
 */

import type { JobStatus, Modality } from '@runhq/server-protocol';
import type { TerminalSessionManager, TerminalSession } from './TerminalSessionManager.js';
import type { JobService } from './JobService.js';
import { buildReflectionMessage } from '../workflow/runReflection.js';
import { JobPrivacyError } from './privacy/JobPrivacy.js';

export interface StallContext {
  terminalSnapshots: Array<{
    label: string;
    lastLines: string;
    sessionId: string;
    /** AI-CLI detected in this terminal (claude, codex, gemini, ...) or null. */
    detectedCli: string | null;
  }>;
  recentChat: Array<{
    role: string;
    content: string;
    metadata?: Record<string, unknown>;
  }>;
}

interface JobActivityState {
  jobId: string;
  currentStatus: JobStatus;
  statusSummary: string | null;
  activeModality: Modality | null;
  lastChatOutputAt: number;
  heartbeatExpiresAt: number | null;
  assessmentInFlight: boolean;
  /** Timestamp when the current assessment was triggered — used to discard stale results */
  assessmentStartedAt: number;
  /** Channel ID for this job (cached to avoid DB lookups) */
  channelId: string | null;
  /** Number of tools currently executing for this job */
  activeToolCount: number;
  /** Timestamp of most recent tool:start or tool:end event */
  lastToolActivityAt: number;
  /** Output must be after this timestamp to count as "new" activity.
   *  Set when transitioning to completed/idle to avoid false reactivation
   *  from terminal buffer replay, shell init, resize redraws, etc. */
  activityBaselineAt: number;
  /** True when the current 'completed' / 'needs_help' state was set by an
   *  authoritative source — the agent's job_status tool call, or an external
   *  HTTP authority via syncStatus (e.g., user closing the job). Authoritative
   *  terminal states are sticky on terminal noise. False (the default) marks
   *  states inferred by the monitor's stall assessment (Haiku) — those are
   *  guesses and must recover when fresh activity is observed. */
  terminalStateAuthoritative: boolean;
  /** When {@link terminalStateAuthoritative} was last set (0: never). A chat
   *  coder starting a tool call after this has gone back to work — see the
   *  coder-chat branch of evaluateJob. */
  terminalStateAuthoritativeAt: number;
  /** Number of consecutive Haiku-assessment failures (errors, unparseable, or
   *  empty context). Reset to 0 on every successful classification. After
   *  MAX_CONSECUTIVE_ASSESSMENT_FAILURES in a row the job transitions to
   *  `needs_help` with the DEGRADED_SUMMARY — never silently to `completed`. */
  assessmentFailureCount: number;
  /** Normalised fingerprint of the current observable context — terminal
   *  visible screens + chat output timestamp. Used to detect "context stopped
   *  changing." Digits are collapsed (so spinner timers like "(3m 8s · 7.7k
   *  tokens)" don't count as a real change just because the timer ticks)
   *  and whitespace is normalised. Empty string until first poll. */
  contextFingerprint: string;
  /** Timestamp of the most recent observed change in `contextFingerprint`.
   *  When the fingerprint stops changing for CHANGE_QUIESCENCE_MS while in
   *  `working` state, the monitor asks Haiku to look at the current screen
   *  — this catches "agent posted a question and is now waiting" even when
   *  a TUI spinner keeps emitting heartbeat bytes. */
  lastChangeAt: number;
  /** True once we've already invoked Haiku for the current quiescent
   *  fingerprint. Prevents re-firing every poll cycle while the screen
   *  stays static. Cleared whenever `contextFingerprint` changes. */
  assessedForCurrentFingerprint: boolean;
  /** Normalised context fingerprint captured at the moment the monitor set a
   *  MONITOR-INFERRED `needs_help` (a Haiku / quiescence guess or the degraded
   *  backoff — NOT the agent's own job_status call). While the job sits in that
   *  inferred needs_help, fresh terminal bytes alone must NOT flip it back to
   *  `working`: a TUI-delegated agent (Claude Code, codex, …) waiting at a
   *  prompt keeps emitting spinner/footer heartbeat that would otherwise
   *  reengage it every poll, only to be re-inferred needs_help ~20s later — the
   *  working↔needs_help flap that spammed agent chat and, because every cycle
   *  fired another Haiku assessment, hammered the assessor into the
   *  'monitoring degraded' backoff. Re-engagement requires the observable
   *  context to actually CHANGE (new visible content — the agent resumed, the
   *  user answered), which this fingerprint detects while ignoring digit-only
   *  spinner ticks. `null` whenever the job is not in an inferred needs_help.
   *  Authoritative needs_help (agent job_status / external HTTP) is handled by
   *  the substantial-output escape hatch instead and leaves this null. */
  inferredNeedsHelpFingerprint: string | null;
  /** When {@link JobActivityMonitorDeps.onWorkingObservation} last fired for
   *  this job. Stamped by {@link JobActivityMonitor.transitionTo} on entry to
   *  `working`, so the first observation lands a full interval into a round
   *  the monitor itself announced through `onStatusChange`. NOT stamped by
   *  `syncStatus` — there an external authority moved the job and the monitor
   *  said nothing, so the next tick observes immediately. 0 until either
   *  happens. */
  lastWorkingObservationAt: number;
}

/**
 * What a job-launched Claude Code chat process (`coderLaunchMode: 'chat'`)
 * is doing, read off its stream — the coder's own conversation, which no
 * terminal shows and the agent chat never carries.
 */
export interface CoderChatActivity {
  /** When the CLI last wrote to its stream (0: never). */
  lastOutputAt: number;
  /** A turn is running. Between tool calls the stream can be silent for
   *  minutes; this is what says the silence is work, not a stall. */
  inFlight: boolean;
  /** Subagents the coder launched that are still running. The turn that
   *  launched them ends at once, so this is work the turn no longer covers. */
  backgroundAgents: number;
  /** When the coder last started a tool call (0: never). A turn that goes on
   *  after the coder declared the job done is wrap-up until it does something
   *  again; a tool call is it doing something. */
  lastToolCallAt: number;
  /** Questions the turn is blocked on, waiting for the person. */
  openQuestions: string[];
  /** The tail of the conversation, for the stall assessment. */
  recentTurns: Array<{ role: 'user' | 'assistant'; content: string }>;
}

export interface JobActivityMonitorDeps {
  terminalManager: TerminalSessionManager;
  jobService: JobService;
  /**
   * The job's Claude Code chat process, when its coder is one — see
   * {@link CoderChatActivity}. `channelId` is the job's agent channel when the
   * caller already knows it (the monitor does, from `track`), so the lookup
   * need not read the job row first.
   */
  coderChats?: { forJob(jobId: string, channelId?: string | null): CoderChatActivity | null };
  onStatusChange: (jobId: string, status: JobStatus, summary: string | null, modality: Modality | null, reason: string) => void;
  /**
   * "This job is STILL working" — fired on a tick, at most once per
   * {@link JobActivityMonitor.WORKING_OBSERVATION_INTERVAL_MS}, for as long as
   * the job stays in `working`.
   *
   * `onStatusChange` cannot answer that question: it fires on TRANSITIONS, so
   * a round that starts and then spends six minutes rewriting files announces
   * itself once, before any of that work exists. Anything derived from what
   * the session is PRODUCING — the linked ticket's status, in particular —
   * needs to be re-asked while the round runs, and the monitor is the one
   * component that already knows which jobs are live.
   *
   * Deliberately coarse: the consumer pays real cost per call (a cloud read, a
   * handful of git invocations), and nothing here is urgent to the second.
   */
  onWorkingObservation?: (jobId: string) => void;
  assessStall?: (jobId: string, context: StallContext) => Promise<{ status: JobStatus; summary: string; reason?: string; deterministic?: boolean }>;
  /** Get conversation messages for a channel */
  getConversationMessages?: (channelId: string) => Array<{ role: string; content: string; metadata?: any }>;
  /** Workflow engine — when a stall is detected for a job that has an active
   *  workflow loop, the monitor injects a [REFLECTION:STALL] message into that
   *  loop so the AGENT (not just the user) learns it stalled. Optional and
   *  wired late (after the workflow subsystem boots) via setEngine(). */
  engine?: { appendToActiveLoop(jobId: string, message: string, actingUserId: string | null): boolean };
}

/**
 * What one tick reads once and every per-job step reuses. The monitor
 * evaluates every tracked job (82 on the dogfood workspace) every 3 s, and
 * each evaluation used to read the job's coder chat up to three times — a
 * `jobService.get` (a full Drizzle query build) plus a session lookup each —
 * and scan the whole terminal table twice: 244 job reads and 162 table scans
 * per tick where nothing had changed, measured. A tick now takes one pass over
 * the session table and at most one coder-chat lookup per job.
 */
interface TickCache {
  sessionsByJob: Map<string, TerminalSession[]>;
  coderChat: Map<string, CoderChatActivity | null>;
}

export class JobActivityMonitor {
  private state = new Map<string, JobActivityState>();
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Set for the duration of {@link evaluate}; null outside a tick. */
  private tick: TickCache | null = null;

  /** Per-job count of [REFLECTION:STALL] messages successfully injected into
   *  the active workflow loop. Capped at REFLECTION_BUDGET so a persistent
   *  stall does not loop the agent forever. Cleared on untrack(). */
  private reflectionBudget = new Map<string, number>();

  /** Max [REFLECTION:STALL] injections per job. One stall reflection should
   *  give the agent enough signal to re-plan / reroute / ask the user; an
   *  unbounded count would turn a stuck run into an infinite self-reflection
   *  loop. 3 leaves room for two follow-up nudges if the first re-plan also
   *  stalls, then stops. */
  private readonly REFLECTION_BUDGET = 3;

  // Tuning constants
  private readonly CHECK_INTERVAL_MS = 3000;
  /**
   * How often {@link JobActivityMonitorDeps.onWorkingObservation} may fire for
   * one working job. A minute is well inside "while I was watching it work"
   * for a person looking at the job header, and far outside the cost of the
   * cloud read + git invocations the consumer does per call.
   */
  readonly WORKING_OBSERVATION_INTERVAL_MS = 60_000;
  private readonly WORKING_EXPIRY_MS = 20000;
  private readonly HEARTBEAT_DEFAULT_MS = 300000; // 5 min
  /** Safety valve: if activeToolCount > 0 but no tool activity for this long, force reset */
  private readonly TOOL_COUNT_STALENESS_MS = 60000; // 60s
  /** Cooldown after transitioning to completed/idle before output counts as new activity */
  private readonly REACTIVATION_COOLDOWN_MS = 5000; // 5s
  /** Bytes of PTY output (per 5s rolling window) above which output is treated
   *  as real work rather than tail-end shell heartbeat — used as the escape
   *  hatch from the authoritative-completed/needs_help lock. Mirrors
   *  TerminalSessionManager.ACTIVITY_WINDOW_MS. Calibration:
   *    - blink/cursor redraw, idle shell prompt: <100 bytes
   *    - Claude Code idle status bar updates: ~200–400 bytes
   *    - Claude Code streaming reply, dev server logs, npm install: >>1000 bytes
   *  500 sits well above heartbeat noise and well below any genuine TUI/agent
   *  output, giving a robust signal without manual ANSI parsing. */
  private readonly SUBSTANTIAL_OUTPUT_BYTES = 500;

  /** After this many consecutive Haiku-assessment failures the monitor flips
   *  the job from 'working' to 'needs_help' with a degraded-monitoring summary.
   *  Smaller values false-alert on transient flakes; larger values let prolonged
   *  outages hide jobs that need the user. 3 ≈ 70s of polling at 20s expiry +
   *  3s interval — long enough to ride out a single Haiku hiccup, short enough
   *  to ping the user before an outage gets ignored. */
  private readonly MAX_CONSECUTIVE_ASSESSMENT_FAILURES = 3;

  /** Summary string used when the monitor flips a job to 'needs_help' purely
   *  because assessment has been failing for MAX_CONSECUTIVE_ASSESSMENT_FAILURES
   *  in a row — the agent itself hasn't necessarily asked for help, but we
   *  can't tell what it's doing and we'd rather alert than silently hide it. */
  private readonly DEGRADED_SUMMARY = 'monitoring degraded — agent may need attention';

  /** How long the observable context (terminal visible screens + chat) must
   *  stay UNCHANGED before the monitor asks Haiku to classify the screen.
   *  The 20s silence trigger (WORKING_EXPIRY_MS) only fires on byte-level
   *  inactivity, which AI-CLI TUIs never reach because their spinner /
   *  token-counter / cursor-blink keep lastOutputAt fresh. The change-
   *  quiescence trigger looks at the NORMALISED visible content — digits
   *  collapsed, whitespace normalised — so a ticking spinner does NOT count
   *  as a real change, but newly-appearing question text DOES. Haiku is
   *  invoked at most once per quiescent fingerprint; the next change resets
   *  the gate. */
  private readonly CHANGE_QUIESCENCE_MS = 20000;

  constructor(private deps: JobActivityMonitorDeps) {}

  /** Wire in the workflow engine after the workflow subsystem boots. The
   *  monitor is constructed before the engine exists (creation-order
   *  dependency), so this mirrors JobCreator.setTriggerRouter(). */
  setEngine(engine: { appendToActiveLoop(jobId: string, message: string, actingUserId: string | null): boolean }): void {
    this.deps.engine = engine;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.evaluate(), this.CHECK_INTERVAL_MS);
    console.log('[JobActivityMonitor] Started');
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    console.log('[JobActivityMonitor] Stopped');
  }

  /**
   * Start tracking a job. Called when a job becomes active.
   */
  track(jobId: string, channelId?: string | null): void {
    if (this.state.has(jobId)) return;
    this.state.set(jobId, {
      jobId,
      currentStatus: 'idle',
      statusSummary: null,
      activeModality: null,
      lastChatOutputAt: 0,
      heartbeatExpiresAt: null,
      assessmentInFlight: false,
      assessmentStartedAt: 0,
      channelId: channelId ?? null,
      activeToolCount: 0,
      lastToolActivityAt: 0,
      activityBaselineAt: 0,
      terminalStateAuthoritative: false,
      terminalStateAuthoritativeAt: 0,
      assessmentFailureCount: 0,
      contextFingerprint: '',
      lastChangeAt: 0,
      assessedForCurrentFingerprint: false,
      inferredNeedsHelpFingerprint: null,
      lastWorkingObservationAt: 0,
    });
  }

  /**
   * Stop tracking a job.
   */
  untrack(jobId: string): void {
    this.state.delete(jobId);
    // Job left the tracked (working/stalled) lifecycle — reset its reflection
    // budget so a re-tracked job (re-opened by a new user message) starts
    // fresh rather than inheriting an exhausted budget.
    this.reflectionBudget.delete(jobId);
  }

  /**
   * Returns the set of currently-tracked job IDs. Used by startup reaping
   * to find monitor entries whose underlying jobs are completed/missing.
   */
  listTrackedJobIds(): string[] {
    return Array.from(this.state.keys());
  }

  /**
   * Record chat output for a job. Called by the tool loop when agent produces
   * chat chunks, since chat isn't a "session" like terminals.
   */
  onChatOutput(jobId: string): void {
    const s = this.state.get(jobId);
    if (s) {
      s.lastChatOutputAt = Date.now();
    }
  }

  /**
   * Record tool execution start for a job.
   * While any tool is executing, the job is always considered active.
   */
  onToolStart(jobId: string, toolName: string): void {
    const s = this.state.get(jobId);
    if (s) {
      s.activeToolCount++;
      s.lastToolActivityAt = Date.now();
      console.log(`[JobActivityMonitor] tool:start ${toolName} for job ${jobId.slice(0, 8)} (activeTools=${s.activeToolCount})`);
    }
  }

  /**
   * Record tool execution end for a job.
   */
  onToolEnd(jobId: string, toolName: string): void {
    const s = this.state.get(jobId);
    if (s) {
      s.activeToolCount = Math.max(0, s.activeToolCount - 1);
      s.lastToolActivityAt = Date.now();
      console.log(`[JobActivityMonitor] tool:end ${toolName} for job ${jobId.slice(0, 8)} (activeTools=${s.activeToolCount})`);
    }
  }

  /**
   * Reset activeToolCount for a job. Called when the tool loop stops or
   * the agent conversation ends, since any in-flight tools are now dead.
   */
  resetToolCount(jobId: string): void {
    const s = this.state.get(jobId);
    if (s && s.activeToolCount > 0) {
      console.log(`[JobActivityMonitor] Resetting activeToolCount from ${s.activeToolCount} to 0 for job ${jobId.slice(0, 8)}`);
      s.activeToolCount = 0;
      s.lastToolActivityAt = Date.now();
    }
  }

  /**
   * User viewed a completed job → transition to idle.
   */
  onJobViewed(jobId: string): void {
    const s = this.state.get(jobId);
    if (s && s.currentStatus === 'completed') {
      this.transitionTo(jobId, s, 'idle', null, null, 'user viewed completed job');
    }
  }

  /**
   * Agent declares this job as "running" (long-lived process).
   */
  declareRunning(jobId: string, reason: string, heartbeatMs?: number): void {
    const s = this.state.get(jobId);
    if (s) {
      s.heartbeatExpiresAt = Date.now() + (heartbeatMs ?? this.HEARTBEAT_DEFAULT_MS);
      this.transitionTo(jobId, s, 'running', reason, s.activeModality, `agent declared running: ${reason}`);
    }
  }

  /**
   * Record user-initiated input on a tool session for a job. This is a STRONG
   * re-engagement signal — the user is actively driving this job's work
   * surface (typing in a terminal, etc.) and we cannot mistake their keystroke
   * for a shell heartbeat.
   *
   * Stamps lastToolActivityAt so the polling loop's `isActive` gate passes,
   * always clears the authoritative-completed/needs_help lock (the user has
   * unambiguously contradicted the agent's "done" claim by interacting), and
   * transitions to 'working' with the supplied modality if not already there.
   *
   * The volume-based escape hatch in evaluateJob handles the orthogonal case
   * (non-keystroke output like Claude Code streaming or a build).
   */
  onUserInput(jobId: string, modality: Modality): void {
    const s = this.state.get(jobId);
    if (!s) return;
    s.lastToolActivityAt = Date.now();
    const wasAuthoritative = s.terminalStateAuthoritative;
    s.terminalStateAuthoritative = false;
    if (s.currentStatus !== 'working') {
      const prev = s.currentStatus;
      this.transitionTo(
        jobId, s, 'working', null, modality,
        `user input on ${modality} (was ${prev}${wasAuthoritative ? ', authoritative' : ''})`,
      );
    } else if (modality !== s.activeModality) {
      s.activeModality = modality;
      this.deps.onStatusChange(jobId, 'working', s.statusSummary, modality, `modality changed to ${modality} (user input)`);
    }
  }

  /**
   * Sync in-memory status from an external source (e.g., HTTP API update).
   * Prevents the monitor from overwriting externally-set statuses.
   */
  syncStatus(jobId: string, status: JobStatus, summary?: string | null): void {
    const s = this.state.get(jobId);
    if (s) {
      // A row update that repeats the status the monitor already holds is no
      // one setting it. The server feeds EVERY row update back here (job:change
      // → reconcile): the echo of the monitor's own write, and any rename, pin
      // or last_seen write, all re-send the row's status. Adopting those as an
      // external authority's made every INFERRED completed / needs_help
      // authoritative, which nothing but substantial terminal output can lift:
      // a chat coder working through a new turn sat under a guessed needs_help
      // for good. Only a write that changes the status (or its summary) is one.
      if (status === s.currentStatus && (summary === undefined || summary === s.statusSummary)) return;
      s.currentStatus = status;
      if (summary !== undefined) s.statusSummary = summary;
      if (status !== 'working') {
        s.activeModality = null;
      }
      // External authority (HTTP API → DB → broadcast) is treated as
      // authoritative for terminal states. A user closing the job, or the
      // chat dispatch path moving the job back to 'working', should be held
      // — terminal noise must not flip the monitor away from this state.
      // Non-terminal statuses clear the flag so the next inferred terminal
      // transition starts unauthoritative.
      this.setTerminalStateAuthoritative(s, status === 'completed' || status === 'needs_help');
    }
  }

  /**
   * Bring the monitor in line with a job's persisted row: start tracking it if
   * it is in the list (not archived), then adopt its status as
   * {@link syncStatus} does. Boot and every `job:change` update go through here.
   *
   * Syncing alone is not enough. A job leaves the tracked set when it is torn
   * down (the deployed-jobs reaper closes its session) or is skipped at boot
   * because it is archived, and Resume and Unarchive bring it back with a row
   * update, not a `created`. While only `syncStatus` ran on that update (a
   * no-op for a job the monitor does not hold), every later round in the job
   * went unseen: no working/completed transitions, and none of the "still
   * working" observations the resumed-round ticket reopen depends on.
   *
   * An archived job is not started on. One the monitor already holds (archived
   * at runtime, which does not tear it down) keeps being synced.
   */
  reconcile(job: { id: string; channelId?: string | null; status: JobStatus; statusSummary?: string | null; archivedAt?: number | null }): void {
    if (job.archivedAt == null) this.track(job.id, job.channelId);
    this.syncStatus(job.id, job.status, job.statusSummary);
  }

  /**
   * Agent explicitly sets job status via the job_status tool.
   * Goes through the normal transition path so onStatusChange fires
   * (which handles DB update, WS broadcast, and chat logging).
   */
  setStatusFromAgent(jobId: string, status: JobStatus, summary: string): void {
    const s = this.state.get(jobId);
    if (!s) {
      // Monitor isn't tracking this job (e.g. cross-agent finalisation of a
      // job whose tracking was reaped, or a recently created job not yet
      // registered). Fire onStatusChange directly so the DB still updates
      // and clients get the WS broadcast — without this the cross-agent
      // job_status path would silently no-op.
      this.deps.onStatusChange(jobId, status, summary, null, `agent tool call (untracked job) → ${status}: "${summary.slice(0, 80)}"`);
      return;
    }
    if (status === 'running') {
      this.declareRunning(jobId, summary);
      return;
    }
    // Agent explicitly declared this status via the job_status tool —
    // authoritative. Holds 'completed' / 'needs_help' sticky against
    // tail-end terminal noise from any subprocess the agent left running.
    this.transitionTo(
      jobId,
      s,
      status,
      summary,
      null,
      `agent tool call → ${status}: "${summary.slice(0, 80)}"`,
      { authoritative: true },
    );
  }

  /**
   * Get current status for a job.
   */
  getStatus(jobId: string): { status: JobStatus; summary: string | null; modality: Modality | null } {
    const s = this.state.get(jobId);
    if (!s) return { status: 'idle', summary: null, modality: null };
    return { status: s.currentStatus, summary: s.statusSummary, modality: s.activeModality };
  }

  /**
   * Returns true if ANY tracked job has recent activity.
   * Used by heartbeat to determine if the server should stay alive.
   */
  hasAnyActivity(): boolean {
    for (const s of this.state.values()) {
      if (s.currentStatus === 'working' || s.currentStatus === 'running') return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Internal
  // ---------------------------------------------------------------------------

  private evaluate(): void {
    const now = Date.now();
    this.tick = { sessionsByJob: this.deps.terminalManager.getSessionsGroupedByJob(), coderChat: new Map() };
    try {
      for (const [jobId, s] of this.state) {
        this.evaluateJob(jobId, s, now);
        this.observeWorkingJob(jobId, s, now);
      }
    } finally {
      this.tick = null;
    }
  }

  /**
   * Tell the consumer a job is still working, at most once per
   * {@link WORKING_OBSERVATION_INTERVAL_MS} — see
   * {@link JobActivityMonitorDeps.onWorkingObservation}. Read AFTER the job's
   * evaluation so a tick that just moved it out of `working` says nothing.
   *
   * The callback is deliberately called synchronously and its errors swallowed:
   * it hangs off the monitor's timer, where an unhandled rejection has no
   * caller to reach and would take the process down.
   */
  private observeWorkingJob(jobId: string, s: JobActivityState, now: number): void {
    if (s.currentStatus !== 'working' || !this.deps.onWorkingObservation) return;
    if (now - s.lastWorkingObservationAt < this.WORKING_OBSERVATION_INTERVAL_MS) return;
    s.lastWorkingObservationAt = now;
    try {
      this.deps.onWorkingObservation(jobId);
    } catch (err) {
      console.warn(`[JobActivityMonitor] onWorkingObservation threw for job ${jobId.slice(0, 8)}:`, err);
    }
  }

  /** The job's terminals — from the tick's index while a tick is running. */
  private terminalsOf(jobId: string): TerminalSession[] {
    if (this.tick) return this.tick.sessionsByJob.get(jobId) ?? [];
    return this.deps.terminalManager.getSessionsByJob(jobId);
  }

  /** The job's coder chat — looked up at most once per tick, without a job read. */
  private coderChatOf(jobId: string): CoderChatActivity | null {
    if (!this.deps.coderChats) return null;
    const channelId = this.state.get(jobId)?.channelId ?? null;
    if (!this.tick) return this.deps.coderChats.forJob(jobId, channelId) ?? null;
    if (!this.tick.coderChat.has(jobId)) this.tick.coderChat.set(jobId, this.deps.coderChats.forJob(jobId, channelId) ?? null);
    return this.tick.coderChat.get(jobId) ?? null;
  }

  /** What a chat-process coder is doing that IS work however silent its stream — null when nothing. */
  private coderChatWork(coderChat: CoderChatActivity | null): string | null {
    if (!coderChat) return null;
    if (coderChat.inFlight) return 'the coder\'s turn is in flight';
    if (coderChat.backgroundAgents > 0) return `${coderChat.backgroundAgents} subagent(s) the coder launched are running`;
    return null;
  }

  private evaluateJob(jobId: string, s: JobActivityState, now: number): void {
    // Safety valve: if activeToolCount is stuck positive but no tool activity
    // has been recorded for 60s, the tool loop probably crashed without calling
    // onToolEnd. Force reset to prevent permanent "working" lock.
    if (s.activeToolCount > 0 && s.lastToolActivityAt > 0 && (now - s.lastToolActivityAt) > this.TOOL_COUNT_STALENESS_MS) {
      console.warn(`[JobActivityMonitor] activeToolCount=${s.activeToolCount} for job ${jobId.slice(0, 8)} but no tool activity for ${((now - s.lastToolActivityAt) / 1000).toFixed(0)}s — force resetting to 0`);
      s.activeToolCount = 0;
      // Fall through to normal evaluation instead of returning
    }

    // Tools actively executing = always working, no stall assessment
    if (s.activeToolCount > 0) {
      if (s.currentStatus !== 'working') {
        this.transitionTo(jobId, s, 'working', null, s.activeModality, `${s.activeToolCount} tool(s) actively executing`);
      }
      return;
    }

    // A chat-process coder says outright what a terminal screen only hints
    // at. A question it is blocked on IS needs_help — inferred, so the answer
    // (fresh output) recovers it below like any other inferred state. A turn
    // in flight IS work, however long its current tool call stays silent —
    // and so is a subagent still running after the turn that launched it
    // ended: the chat shows it at work while the stream says nothing.
    const coderChat = this.coderChatOf(jobId);
    if (coderChat && coderChat.openQuestions.length > 0) {
      if (s.currentStatus !== 'needs_help') {
        s.terminalStateAuthoritative = false;
        this.transitionTo(jobId, s, 'needs_help', coderChat.openQuestions[0].slice(0, 80), 'chat', 'the coder is waiting on a question in its chat');
      }
      return;
    }
    const coderChatWork = this.coderChatWork(coderChat);
    // A done the agent or an external authority declared holds while the turn
    // only winds down: `runhq ready-for-review` is a tool call inside a turn,
    // and the reply after it is that same turn still in flight. A tool call
    // the coder starts AFTER the declaration is it back at work — the chat
    // counterpart of the moving screen that unlatches a terminal job below.
    // Without it a coder that declared done partway through a turn and then
    // kept working showed done for the rest of the turn.
    if (coderChatWork && this.isAuthoritativeTerminalState(s) && coderChat!.lastToolCallAt > s.terminalStateAuthoritativeAt) {
      const prev = s.currentStatus;
      s.terminalStateAuthoritative = false;
      this.transitionTo(jobId, s, 'working', null, 'chat', `the coder started a tool call after the job was declared ${prev} — ${coderChatWork} in its chat`);
      return;
    }
    if (coderChatWork && !this.isAuthoritativeTerminalState(s)) {
      if (s.currentStatus !== 'working') {
        this.transitionTo(jobId, s, 'working', null, 'chat', `${coderChatWork} in its chat`);
      } else if (s.activeModality !== 'chat') {
        s.activeModality = 'chat';
        this.deps.onStatusChange(jobId, 'working', s.statusSummary, 'chat', `modality changed to chat (${coderChatWork})`);
      }
      return;
    }

    // Change-quiescence trigger. Walk the observable context (visible
    // terminal screens + chat output timestamp), normalise it (digits
    // collapsed, whitespace squashed) so spinner timers and token counters
    // don't show as "change", and compare to the last fingerprint we saw.
    // Any difference resets the timer; if status is `working` (the agent is
    // actively producing output) OR `running` (the agent declared a
    // long-lived process) and the fingerprint stays stable for
    // CHANGE_QUIESCENCE_MS we ask the assessor to classify the screen.
    // Catches the AI-CLI case where bytes keep arriving (spinner) but
    // visible content has stopped changing (question is on-screen, waiting
    // for user). `running` is included because an agent that declared
    // running can still post a blocking question and yield its turn — the
    // deterministic shortcut in the assessor then overrides the self-
    // declared heartbeat (see the apply guard in triggerAssessment). The
    // resting states (idle / completed / needs_help) are NOT re-polled —
    // they are terminal and have no pending work to reclassify. Fires at
    // most once per unchanging fingerprint so a long-static screen isn't
    // repolled.
    const fingerprint = this.computeContextFingerprint(jobId, s);
    // Did the observable screen change since the PREVIOUS poll? This is the
    // load-bearing signal for the authoritative-terminal escape hatch below:
    // an idle AI-CLI PTY redraws its footer (fresh bytes) but its visible
    // content is byte-for-byte stable poll-to-poll, whereas genuine ongoing
    // work (a streaming reply, build logs, npm install) moves the screen every
    // poll. Captured BEFORE s.contextFingerprint is updated so it reflects the
    // last-poll → this-poll delta, not this-poll → this-poll.
    const fingerprintChangedThisPoll = fingerprint !== s.contextFingerprint;
    if (fingerprintChangedThisPoll) {
      s.contextFingerprint = fingerprint;
      s.lastChangeAt = now;
      s.assessedForCurrentFingerprint = false;
    } else if (
      (s.currentStatus === 'working' || s.currentStatus === 'running') &&
      s.lastChangeAt > 0 &&
      (now - s.lastChangeAt) >= this.CHANGE_QUIESCENCE_MS &&
      !s.assessedForCurrentFingerprint &&
      !s.assessmentInFlight
    ) {
      const quietSec = ((now - s.lastChangeAt) / 1000).toFixed(0);
      console.log(`[JobActivityMonitor] Context unchanged for ${quietSec}s for job ${jobId.slice(0, 8)} (TUI heartbeat ignored), triggering stall assessment`);
      s.assessedForCurrentFingerprint = true;
      this.triggerAssessment(jobId, s, { isPeriodic: true });
    }

    // Find the most recent output across all tool sessions for this job
    const { mostRecentAt, modality } = this.scanToolSessions(jobId, s, now);

    // Output must be recent AND after the activity baseline (if set).
    // The baseline prevents false reactivation from terminal buffer replay,
    // shell init, resize redraws, etc. when viewing a completed/idle job.
    const isActive = mostRecentAt > 0
      && (now - mostRecentAt) < this.WORKING_EXPIRY_MS
      && mostRecentAt > s.activityBaselineAt;

    if (isActive) {
      // Tools are producing output → transition to working.
      // EXCEPT when an authoritative source (the agent's job_status tool, or
      // the external HTTP API via syncStatus) explicitly closed the loop into
      // 'completed' / 'needs_help'. Tail-end terminal noise (Claude Code idle
      // prompts, shell heartbeats, periodic refreshes) must not auto-revert
      // those — the user sending a new chat message re-opens the job via the
      // dispatch path. Monitor-INFERRED terminal states (stall assessment
      // returning 'completed' on a Haiku misclassification or fallback) are
      // NOT authoritative and DO recover here, since the job was never
      // actually closed and fresh activity contradicts the guess.
      //
      // Escape hatch on authoritative terminal states: if a terminal session
      // is producing SUBSTANTIAL output (Claude Code streaming inside the
      // terminal, a user-launched dev server logging, an npm install running,
      // or sustained user keystroke output) the job has genuine ongoing work
      // even though the outer agent already declared completion. Output-volume
      // gating distinguishes this from heartbeat-noise without ANSI parsing.
      const ageSec = ((now - mostRecentAt) / 1000).toFixed(1);
      if (this.isAuthoritativeTerminalState(s)) {
        // Byte volume alone is NOT a re-engagement signal: a leftover AI-CLI
        // PTY (Claude Code / codex) idling at a prompt after `ready-for-review`
        // continuously redraws its full-screen footer (input box +
        // task-instructions hint), which exceeds SUBSTANTIAL_OUTPUT_BYTES while
        // the agent does no work. Only unlatch when the observable screen
        // actually MOVED since the previous poll — a streaming reply, build
        // logs, or an npm install change the digit-normalised screen every
        // poll; an idle prompt redraw leaves it byte-for-byte stable.
        //
        // Using the last-poll delta (not a fingerprint snapshotted at the
        // completion instant) is deliberate: the reactivation cooldown
        // (activityBaselineAt = completion + REACTIVATION_COOLDOWN_MS) means
        // this branch first runs ~5s AFTER completion, by which point the coder
        // has finalised its turn and the on-screen ready-for-review tool block
        // has settled to the idle prompt. A completion-instant snapshot would
        // therefore ALWAYS differ from the settled idle screen and the gate
        // would be permanently open. The poll-to-poll delta instead sees the
        // settled idle prompt as stable (unchanged across consecutive polls)
        // and holds the completion, while still reopening the moment genuine
        // new output moves the screen.
        const reengagement = fingerprintChangedThisPoll
          ? this.detectSubstantialTerminalReengagement(jobId, now)
          : null;
        if (reengagement) {
          const prev = s.currentStatus;
          s.terminalStateAuthoritative = false;
          this.transitionTo(
            jobId, s, 'working', null, reengagement.modality,
            `substantial terminal output (${reengagement.bytesInWindow}B in window${reengagement.detectedCli ? `, CLI=${reengagement.detectedCli}` : ''}) — recovering from authoritative ${prev}`,
          );
        }
        // else: heartbeat-like output, or a high-volume redraw of an unchanged
        // screen — stay in the authoritative terminal state.
      } else if (s.currentStatus === 'needs_help') {
        // Monitor-INFERRED needs_help (the authoritative case is handled by the
        // isAuthoritativeTerminalState branch above, so reaching here means a
        // Haiku/quiescence guess or the degraded backoff). Fresh terminal bytes
        // alone are NOT re-engagement — a TUI agent waiting at a prompt emits
        // spinner/footer heartbeat continuously, which previously flipped the
        // job back to 'working' only to be re-inferred needs_help ~20s later
        // (the working↔needs_help flap). Re-engage only when the observable
        // context genuinely CHANGED since we entered needs_help — new visible
        // content means the agent resumed or the user answered. The normalised
        // fingerprint (digits collapsed) ignores spinner ticks, so heartbeat
        // holds the state while real output recovers it.
        // See JobActivityState.inferredNeedsHelpFingerprint.
        const contextChanged =
          s.inferredNeedsHelpFingerprint === null ||
          s.contextFingerprint !== s.inferredNeedsHelpFingerprint;
        if (contextChanged) {
          this.transitionTo(jobId, s, 'working', null, modality, `observable context changed — recovering from inferred needs_help (${modality} output ${ageSec}s ago)`);
        }
        // else: heartbeat only, screen unchanged — hold needs_help (no flap).
      } else if (s.currentStatus !== 'working') {
        this.transitionTo(jobId, s, 'working', null, modality, `${modality} output detected ${ageSec}s ago`);
      } else if (modality && modality !== s.activeModality) {
        // Update active modality without full transition
        s.activeModality = modality;
        this.deps.onStatusChange(jobId, 'working', s.statusSummary, modality, `modality changed to ${modality} (output ${ageSec}s ago)`);
      }

    } else {
      // No recent output and no active tools
      if (s.currentStatus === 'working') {
        if (mostRecentAt === 0) {
          // Job was set to 'working' externally but no tool session ever
          // produced output. Transition to idle.
          console.log(`[JobActivityMonitor] Job ${jobId.slice(0, 8)} is 'working' but has no activity (mostRecentAt=0), transitioning to idle`);
          this.transitionTo(jobId, s, 'idle', null, null, 'no activity detected since job was marked working');
        } else if ((now - mostRecentAt) >= this.WORKING_EXPIRY_MS) {
          // Was working, silence exceeded threshold → assess
          const silenceSec = ((now - mostRecentAt) / 1000).toFixed(1);
          console.log(`[JobActivityMonitor] Silence ${silenceSec}s exceeded ${this.WORKING_EXPIRY_MS / 1000}s threshold for job ${jobId.slice(0, 8)}, triggering stall assessment`);
          this.triggerAssessment(jobId, s);
        }
      } else if (s.currentStatus === 'running') {
        // Check heartbeat
        if (s.heartbeatExpiresAt && now > s.heartbeatExpiresAt) {
          console.log(`[JobActivityMonitor] Heartbeat expired for job ${jobId.slice(0, 8)}, triggering stall assessment`);
          this.triggerAssessment(jobId, s);
        }
      }
      // idle, completed, needs_help → no change
    }
  }

  /** Set or clear the authoritative latch, stamping when it was set. */
  private setTerminalStateAuthoritative(s: JobActivityState, authoritative: boolean): void {
    if (authoritative) s.terminalStateAuthoritativeAt = Date.now();
    s.terminalStateAuthoritative = authoritative;
  }

  /** A `completed` / `needs_help` declared by the agent or an external authority, not inferred here. */
  private isAuthoritativeTerminalState(s: JobActivityState): boolean {
    return (s.currentStatus === 'completed' || s.currentStatus === 'needs_help') && s.terminalStateAuthoritative;
  }

  /**
   * Inspect terminal sessions for a job and decide whether their recent output
   * is substantial enough to override the authoritative-completed/needs_help
   * lock. Returns the qualifying session's modality + diagnostics when so, or
   * null when only heartbeat-noise is present.
   */
  private detectSubstantialTerminalReengagement(
    jobId: string,
    now: number,
  ): { modality: Modality; bytesInWindow: number; detectedCli: string | null } | null {
    const terminals = this.terminalsOf(jobId);
    for (const t of terminals) {
      // `t` is a TerminalSession in production, but test mocks may omit these
      // newer fields — read defensively so the gate degrades to "no reengagement"
      // (i.e., preserves the sticky completed state) rather than crashing.
      const session = t as unknown as {
        lastOutputAt?: number;
        outputBytesInWindow?: number;
        detectedCli?: string | null;
      };
      const lastOutputAt = session.lastOutputAt ?? 0;
      const bytesInWindow = session.outputBytesInWindow ?? 0;
      // Require output to be RECENT (within the working-expiry window) AND
      // VOLUME-substantial. Stale windows from long-finished work mustn't
      // unlatch the job — the window byte counter persists until the next
      // PTY chunk resets it, so freshness check is load-bearing.
      if (
        lastOutputAt > 0
        && (now - lastOutputAt) < this.WORKING_EXPIRY_MS
        && bytesInWindow >= this.SUBSTANTIAL_OUTPUT_BYTES
      ) {
        return {
          modality: 'terminal',
          bytesInWindow,
          detectedCli: session.detectedCli ?? null,
        };
      }
    }
    return null;
  }

  /**
   * Build a normalised fingerprint of the job's observable context — the
   * visible content of every terminal session plus the last-chat-output
   * timestamp. Used by the change-quiescence trigger to detect "context
   * stopped changing" without false-positiving on spinner timer ticks or
   * token-counter updates.
   *
   * Normalisation: digit runs are collapsed to a single `N` (so
   * "Cooking... (3m 8s · 7.7k tokens)" hashes the same as
   * "Cooking... (3m 9s · 7.8k tokens)") and whitespace runs are collapsed
   * to a single space. The chat signal is the last-output timestamp itself
   * (chat messages are discrete events, not continuous heartbeat) so any
   * new chat message moves the fingerprint forward.
   */
  private computeContextFingerprint(jobId: string, s: JobActivityState): string {
    const terminals = this.terminalsOf(jobId);
    const screenParts: string[] = [];
    for (const t of terminals) {
      const visible = this.deps.terminalManager.getVisibleScreen(t.id) ?? '';
      screenParts.push(`${t.id}:${visible}`);
    }
    const screens = screenParts.join('\n---\n');
    const normalised = screens
      .replace(/\d+(?:\.\d+)?/g, 'N')
      .replace(/\s+/g, ' ')
      .trim();
    const coderChat = this.coderChatOf(jobId);
    return `${normalised}|chat:${s.lastChatOutputAt}|coder:${coderChat?.lastOutputAt ?? 0}`;
  }

  /**
   * Scan all tool sessions for a job and find the most recent output timestamp.
   */
  private scanToolSessions(jobId: string, s: JobActivityState, _now: number): { mostRecentAt: number; modality: Modality | null } {
    let mostRecentAt = 0;
    let modality: Modality | null = null;

    // 1. Terminal sessions
    const terminals = this.terminalsOf(jobId);
    for (const t of terminals) {
      if (t.lastOutputAt > mostRecentAt) {
        mostRecentAt = t.lastOutputAt;
        modality = 'terminal';
      }
    }

    // 2. Chat output (tracked via onChatOutput), and a chat-process coder's stream
    if (s.lastChatOutputAt > mostRecentAt) {
      mostRecentAt = s.lastChatOutputAt;
      modality = 'chat';
    }
    const coderChat = this.coderChatOf(jobId);
    if (coderChat && coderChat.lastOutputAt > mostRecentAt) {
      mostRecentAt = coderChat.lastOutputAt;
      modality = 'chat';
    }

    // 3. Tool execution activity (tracked via onToolStart/onToolEnd)
    // This catches tool activity that doesn't produce terminal/chat output
    if (s.lastToolActivityAt > mostRecentAt) {
      mostRecentAt = s.lastToolActivityAt;
      // Don't override modality — tool activity is a timing signal, not a modality
    }

    return { mostRecentAt, modality };
  }

  private transitionTo(
    jobId: string,
    s: JobActivityState,
    status: JobStatus,
    summary: string | null,
    modality: Modality | null,
    reason: string,
    options?: { authoritative?: boolean },
  ): void {
    const prevStatus = s.currentStatus;
    const prevSummary = s.statusSummary;
    s.currentStatus = status;
    s.statusSummary = status === 'idle' ? null : summary;
    if (status === 'working') {
      if (modality !== null) {
        s.activeModality = modality;
      }
      // Entering `working` is itself a seam the onStatusChange consumer sees,
      // so start the observation clock here rather than firing on the same
      // tick and asking the same question twice.
      if (prevStatus !== 'working') s.lastWorkingObservationAt = Date.now();
      // Clear baseline — we're actively working, no cooldown needed
      s.activityBaselineAt = 0;
    } else {
      s.activeModality = null;
      // Set cooldown baseline: output must be after this timestamp to count
      // as new activity. Prevents false reactivation from terminal buffer
      // replay, shell init, resize redraws, etc.
      if (status !== 'running') {
        s.activityBaselineAt = Date.now() + this.REACTIVATION_COOLDOWN_MS;
      }
    }
    // Track whether this terminal state can be auto-recovered from. Only the
    // agent (job_status tool) and external HTTP authority should produce
    // authoritative terminal states. Monitor-inferred ones (stall assessment)
    // call transitionTo without options.authoritative — they default to false
    // so a subsequent fresh-activity poll can flip back to 'working'.
    this.setTerminalStateAuthoritative(s, (status === 'completed' || status === 'needs_help') && options?.authoritative === true);
    // Anchor the observable-context fingerprint when entering a MONITOR-INFERRED
    // needs_help so evaluateJob can hold it against heartbeat noise (see field
    // doc on JobActivityState.inferredNeedsHelpFingerprint). Authoritative
    // needs_help uses the substantial-output escape hatch instead, and every
    // other status clears the anchor.
    s.inferredNeedsHelpFingerprint =
      status === 'needs_help' && options?.authoritative !== true
        ? this.computeContextFingerprint(jobId, s)
        : null;
    if (prevStatus !== status || prevSummary !== s.statusSummary) {
      this.deps.onStatusChange(jobId, status, s.statusSummary, s.activeModality, `${prevStatus} → ${status}: ${reason}`);
    }
  }

  private triggerAssessment(jobId: string, s: JobActivityState, options?: { isPeriodic?: boolean }): void {
    if (s.assessmentInFlight) return;

    if (!this.deps.assessStall) {
      console.warn(`[JobActivityMonitor] No assessStall callback configured — leaving job ${jobId.slice(0, 8)} in 'working' (assessment skipped)`);
      return;
    }

    const isPeriodic = options?.isPeriodic === true;
    s.assessmentInFlight = true;
    s.assessmentStartedAt = Date.now();
    const assessmentStartedAt = s.assessmentStartedAt;
    const context = this.gatherContext(jobId, s);

    this.deps.assessStall(jobId, context).then((result) => {
      // Discard stale assessment: if new activity arrived while the assessment
      // was in flight, the result is based on outdated context. The next poll
      // cycle will re-evaluate with fresh data.
      if (s.assessmentStartedAt !== assessmentStartedAt) {
        console.log(`[JobActivityMonitor] Discarding stale assessment for job ${jobId.slice(0, 8)} — newer assessment was triggered`);
        return;
      }

      const now = Date.now();

      // Check if activity resumed while assessment was in flight — EXCEPT
      // for periodic-during-working assessments, where the WHOLE POINT is
      // to classify despite spinner-heartbeat activity. Discarding on
      // activity would silently re-introduce the bug periodic was added
      // to fix.
      if (!isPeriodic) {
        const { mostRecentAt } = this.scanToolSessions(jobId, s, now);
        if (s.activeToolCount > 0 || (mostRecentAt > 0 && (now - mostRecentAt) < this.WORKING_EXPIRY_MS)) {
          console.log(`[JobActivityMonitor] Discarding assessment for job ${jobId.slice(0, 8)} — activity resumed during assessment`);
          return;
        }
      }

      // A chat coder that went back to work while the assessment ran — the
      // person sent the next turn — is working by its own account, however
      // long that turn's current tool call stays silent. Output recency, above,
      // cannot see it, and a periodic assessment skips that check altogether.
      const resumedWork = this.coderChatWork(this.coderChatOf(jobId));
      if (resumedWork) {
        console.log(`[JobActivityMonitor] Discarding assessment for job ${jobId.slice(0, 8)} — ${resumedWork}`);
        return;
      }

      // Only apply if still relevant (status hasn't been externally changed).
      //
      // For a `running` job the heartbeat is a contract: "trust me, a
      // long-lived process is alive for the next N minutes — don't reclassify
      // me on quiet/steady output." That contract exists to stop a *fuzzy*
      // Haiku guess from flapping a legitimately-quiet dev server. It must
      // NOT shield the job from the *deterministic* signal that the agent
      // asked the user a blocking question (askUser / ask_choice / a trailing
      // '?'): a real background process never produces that, and an agent
      // that declared running then asked the user is genuinely blocked NOW,
      // not in 5 minutes. So: a deterministic result overrides a live
      // heartbeat; Haiku inference stays heartbeat-gated.
      const heartbeatExpired = !!(s.heartbeatExpiresAt && now > s.heartbeatExpiresAt);
      if (
        s.currentStatus === 'working' ||
        (s.currentStatus === 'running' && (heartbeatExpired || result.deterministic === true))
      ) {
        // Successful classification — trust Haiku and reset the failure counter.
        s.assessmentFailureCount = 0;
        if (result.status === 'running') {
          // Renew heartbeat
          s.heartbeatExpiresAt = now + this.HEARTBEAT_DEFAULT_MS;
        }
        const assessReason = result.reason || `stall assessment returned ${result.status}`;
        this.transitionTo(jobId, s, result.status, result.summary, s.activeModality, assessReason);

        // Stall-detected → also inform the AGENT, not just the user. A stall
        // resolves to a non-active terminal-ish status (idle / needs_help):
        // 'running' renewed the heartbeat (not a stall) and 'working' means
        // Haiku saw ongoing work. Inject a [REFLECTION:STALL] message into the
        // job's active workflow loop so the agent can re-plan / reroute / ask
        // the user (per reflectionPolicy). Capped at REFLECTION_BUDGET per job;
        // budget is only consumed when the inject actually lands (no active
        // loop → don't burn budget; a run may register a loop later).
        if (
          this.deps.engine &&
          (result.status === 'idle' || result.status === 'needs_help')
        ) {
          const used = this.reflectionBudget.get(jobId) ?? 0;
          if (used < this.REFLECTION_BUDGET) {
            const { mostRecentAt } = this.scanToolSessions(jobId, s, now);
            const stallSeconds = mostRecentAt > 0
              ? Math.max(1, Math.floor((now - mostRecentAt) / 1000))
              : Math.floor(this.WORKING_EXPIRY_MS / 1000);
            // RunHQ itself speaks here (null): the engine refuses it on a private browser job, whose loop takes
            // messages from its member alone (services/privacy/JobPrivacy.ts).
            let injected = false;
            try {
              injected = this.deps.engine.appendToActiveLoop(
                jobId,
                buildReflectionMessage({
                  kind: 'stall',
                  stallSeconds,
                  currentNodeId: '(unknown)',
                }),
                null,
              );
            } catch (err) {
              if (!(err instanceof JobPrivacyError)) throw err;
            }
            if (injected) this.reflectionBudget.set(jobId, used + 1);
          }
        }
      }
    }).catch((err) => {
      // Asymmetric backoff: never silently mark a job 'completed' on assessment
      // failure. Stay in 'working' (the 3s poll retries) and only after 3
      // consecutive failures flip to 'needs_help' with a degraded-monitoring
      // summary. False completed hides jobs that need the user; false
      // needs_help is recoverable (user interacts → working).
      s.assessmentFailureCount++;
      console.warn(`[JobActivityMonitor] Stall assessment failed for ${jobId.slice(0, 8)} (failure #${s.assessmentFailureCount}):`, err);
      if (s.currentStatus === 'working' && s.assessmentFailureCount >= this.MAX_CONSECUTIVE_ASSESSMENT_FAILURES) {
        this.transitionTo(
          jobId, s, 'needs_help',
          this.DEGRADED_SUMMARY,
          s.activeModality,
          `${s.assessmentFailureCount} consecutive assessment failures: ${err?.message || err}`,
        );
      }
    }).finally(() => {
      s.assessmentInFlight = false;
    });
  }

  private gatherContext(jobId: string, s: JobActivityState): StallContext {
    // Terminal snapshots — visible screen frame for TUIs, last-50 lines for shells.
    const terminals = this.terminalsOf(jobId);
    const terminalSnapshots = terminals.map(t => {
      const lastLines = this.deps.terminalManager.getVisibleScreen(t.id) ?? '';
      const detectedCli = t.detectedCli ?? null;
      return {
        label: t.label,
        lastLines,
        sessionId: t.id,
        detectedCli,
      };
    });

    // Chat messages. We keep the TAIL of each message rather than the head,
    // because the load-bearing content for stall classification lives at the
    // end: a question mark, an "[y/N]" prompt, a final list of options. The
    // deterministic shortcut in assessStall (see server.ts) checks
    // `content.trimEnd().endsWith('?')` — slicing from the front would chop
    // that signal off for any reply longer than the budget and force the
    // monitor to fall back to Haiku, whose failure path lands on the generic
    // "monitoring degraded" summary that hides the real reason.
    const CHAT_CONTENT_BUDGET = 2000;
    const tailSlice = (text: string): string =>
      text.length <= CHAT_CONTENT_BUDGET ? text : text.slice(-CHAT_CONTENT_BUDGET);
    let recentChat: StallContext['recentChat'] = [];
    // A chat-process coder's conversation IS the work; the job's agent chat
    // then carries only status lines about it.
    const coderChat = this.coderChatOf(jobId);
    if (coderChat) {
      recentChat = coderChat.recentTurns.slice(-10).map(m => ({ role: m.role, content: tailSlice(m.content) }));
    } else if (s.channelId && this.deps.getConversationMessages) {
      try {
        const msgs = this.deps.getConversationMessages(s.channelId);
        recentChat = msgs.slice(-10).map(m => ({
          role: m.role,
          content: typeof m.content === 'string' ? tailSlice(m.content) : tailSlice(String(m.content)),
          metadata: m.metadata,
        }));
      } catch { /* ignore */ }
    }

    return { terminalSnapshots, recentChat };
  }
}
