/**
 * ActivityMonitor — determines agent status by observing content changes.
 *
 * Instead of explicit status management (ToolLoopRunner setting working/idle/paused),
 * status is derived from activity: chat events, terminal output, and tool execution.
 */

import type { AgentStatus } from '@runhq/server-protocol';
import type { AgentService } from './AgentService.js';
import type { ChannelService } from './ChannelService.js';
import type { TerminalSessionManager } from './TerminalSessionManager.js';

/** Minimal interface for checking if an agent has an active execution loop */
export interface ExecutionTracker {
  isRunning(agentId: string): boolean;
}

interface AgentActivityState {
  lastActivityAt: number;
  firstActivityAt: number | null;
  lastUserInputAt: number;
  currentStatus: AgentStatus;
  statusSummary: string | null;
  summaryInFlight: boolean;
  summaryGeneratedAt: number | null;
  forcedIdleAt: number | null;
  /** Set when the tool loop finishes a turn. Blocks re-transition to 'working'
   *  from passive activity (terminal output) until a new execution starts. */
  turnEndedAt: number | null;
}

export interface ActivityMonitorDeps {
  agentService: AgentService;
  channelService: ChannelService;
  terminalManager: TerminalSessionManager;
  executionTracker: ExecutionTracker;
  onStatusChange: (agentId: string, status: AgentStatus, summary: string | null) => void;
  /** Optional: generate a work summary via inference. If not provided, summaries are skipped. */
  generateSummary?: (agentId: string) => Promise<string | null>;
  /** Optional: assess why an agent stalled. If not provided, defaults to 'needs_help'. */
  assessStall?: (agentId: string) => Promise<{ status: 'needs_help' | 'completed'; summary: string }>;
}

export class ActivityMonitor {
  private state = new Map<string, AgentActivityState>();
  private timer: ReturnType<typeof setInterval> | null = null;

  // Tuning constants
  private readonly CHECK_INTERVAL_MS = 3000;
  private readonly SUSTAINED_ACTIVITY_MS = 4000; // 4s — just over one check interval; onExecutionStarted handles immediate transitions for ToolLoop starts, this threshold catches terminal subprocess activity
  private readonly STALE_THRESHOLD_MS = 20000;
  private readonly RECENT_ACTIVITY_WINDOW_MS = 6000; // 2x check interval
  private readonly SUMMARY_REFRESH_MS = 120000; // 2 minutes
  private readonly IDLE_CLEANUP_MS = 60000;

  constructor(private deps: ActivityMonitorDeps) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.evaluate(), this.CHECK_INTERVAL_MS);
    console.log('[ActivityMonitor] Started');
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    console.log('[ActivityMonitor] Stopped');
  }

  /**
   * Record agent activity from any content change (chat event, tool event, terminal output).
   * Called from ToolLoopRunner callbacks and terminal output events.
   */
  onActivity(agentId: string): void {
    const s = this.getOrCreate(agentId);
    s.lastActivityAt = Date.now();
    if (s.firstActivityAt === null) {
      s.firstActivityAt = Date.now();
    }
  }

  /**
   * Record user-initiated input (chat message send, terminal keystroke).
   * Resets the activity streak — agent must re-prove sustained autonomous work.
   */
  onUserInput(agentId: string): void {
    const s = this.getOrCreate(agentId);
    s.lastUserInputAt = Date.now();
    s.firstActivityAt = null; // reset streak
    s.forcedIdleAt = null; // clear forced-idle so new execution can transition to working
    s.turnEndedAt = null;  // clear turn-ended so new execution can transition to working
  }

  /**
   * Immediately transition to 'working' when the execution loop explicitly starts.
   * Bypasses the 15-second sustained activity threshold — we KNOW the agent is working.
   */
  onExecutionStarted(agentId: string): void {
    const s = this.getOrCreate(agentId);
    s.firstActivityAt = Date.now();
    s.lastActivityAt = Date.now();
    s.forcedIdleAt = null; // clear forced-idle since this is a new execution
    s.turnEndedAt = null;  // clear turn-ended since this is a new execution
    if (s.currentStatus !== 'working') {
      this.transitionTo(agentId, s, 'working');
    }
  }

  /**
   * Force agent to idle (user clicked Stop).
   * Suppresses any pending inference results and blocks re-transition
   * until a new user input clears the lock.
   */
  forceIdle(agentId: string): void {
    const s = this.state.get(agentId);
    if (s) {
      const wasStatus = s.currentStatus;
      s.currentStatus = 'idle';
      s.statusSummary = null;
      s.forcedIdleAt = Date.now();
      s.firstActivityAt = null;
      s.summaryInFlight = false;
      s.summaryGeneratedAt = null;
      if (wasStatus !== 'idle') {
        this.deps.onStatusChange(agentId, 'idle', null);
      }
    }
  }

  /**
   * Transition agent to idle when stop_chat delegates to a terminal subprocess.
   * Unlike onTurnEnded, does NOT set turnEndedAt — so terminal subprocess activity
   * CAN re-trigger 'working' via the sustained activity threshold.
   * Unlike forceIdle, does NOT set forcedIdleAt — so re-transition is not blocked.
   */
  onDelegated(agentId: string): void {
    const s = this.state.get(agentId);
    if (s) {
      const wasStatus = s.currentStatus;
      s.currentStatus = 'idle';
      s.statusSummary = null;
      s.firstActivityAt = null;
      s.summaryInFlight = false;
      s.summaryGeneratedAt = null;
      // Don't set turnEndedAt or forcedIdleAt — allow terminal activity to re-trigger working
      if (wasStatus !== 'idle') {
        this.deps.onStatusChange(agentId, 'idle', null);
      }
    }
  }

  /**
   * Transition agent to idle when the execution loop finishes its turn (end_turn).
   * Sets turnEndedAt so that terminal subprocess output after the tool loop ends
   * does NOT re-activate the agent to 'working' status. The agent can only
   * re-transition to 'working' when a new execution starts (onExecutionStarted).
   */
  onTurnEnded(agentId: string): void {
    const s = this.state.get(agentId);
    if (s) {
      const wasStatus = s.currentStatus;
      s.currentStatus = 'idle';
      s.statusSummary = null;
      s.firstActivityAt = null;
      s.summaryInFlight = false;
      s.summaryGeneratedAt = null;
      s.turnEndedAt = Date.now();
      if (wasStatus !== 'idle') {
        this.deps.onStatusChange(agentId, 'idle', null);
      }
    }
  }

  /** Transition agent to completed when the execution loop explicitly finishes. */
  onCompleted(agentId: string, summary: string | null = null): void {
    const s = this.getOrCreate(agentId);
    s.currentStatus = 'completed';
    s.statusSummary = summary;
    s.firstActivityAt = null;
    s.summaryInFlight = false;
    s.summaryGeneratedAt = null;
    s.turnEndedAt = Date.now();
    this.deps.onStatusChange(agentId, 'completed', summary);
  }

  /**
   * Set turnEndedAt without triggering the onStatusChange callback.
   * Used by Claude Code hooks — the hook endpoint manages the job status directly
   * (with the CC statusSummary), so we only set internal state to prevent passive
   * terminal output from re-triggering 'working'.
   */
  markTurnEndedSilent(agentId: string): void {
    const s = this.getOrCreate(agentId);
    s.currentStatus = 'idle';
    s.statusSummary = null;
    s.firstActivityAt = null;
    s.summaryInFlight = false;
    s.summaryGeneratedAt = null;
    s.turnEndedAt = Date.now();
  }

  /**
   * User selected a completed agent's channel → transition to idle.
   * Only applies to 'completed' status (not 'needs_help').
   */
  onAgentViewed(agentId: string): void {
    const s = this.state.get(agentId);
    if (s && s.currentStatus === 'completed') {
      s.currentStatus = 'idle';
      s.statusSummary = null;
      s.summaryGeneratedAt = null;
      this.deps.onStatusChange(agentId, 'idle', null);
    }
  }

  /** Get the current activity-derived status for an agent */
  getStatus(agentId: string): { status: AgentStatus; summary: string | null } {
    const s = this.state.get(agentId);
    if (!s) return { status: 'idle', summary: null };
    return { status: s.currentStatus, summary: s.statusSummary };
  }

  /**
   * Returns true if ANY agent has recent activity or user input.
   * Used by the heartbeat to determine if the server should stay alive.
   * Considers: agent working status, recent user input, recent activity.
   */
  hasAnyActivity(): boolean {
    const now = Date.now();
    for (const [agentId, s] of this.state) {
      // Agent is actively working
      if (s.currentStatus === 'working') return true;
      // Execution loop is running
      if (this.deps.executionTracker.isRunning(agentId)) return true;
      // Recent user input (within heartbeat window — 60s generous buffer)
      if (now - s.lastUserInputAt < 60000) return true;
      // Recent activity
      if (now - s.lastActivityAt < 60000) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Internal
  // ---------------------------------------------------------------------------

  private getOrCreate(agentId: string): AgentActivityState {
    let s = this.state.get(agentId);
    if (!s) {
      s = {
        lastActivityAt: 0,
        firstActivityAt: null,
        lastUserInputAt: 0,
        currentStatus: 'idle',
        statusSummary: null,
        summaryInFlight: false,
        summaryGeneratedAt: null,
        forcedIdleAt: null,
        turnEndedAt: null,
      };
      this.state.set(agentId, s);
    }
    return s;
  }

  private evaluate(): void {
    const now = Date.now();

    for (const [agentId, s] of this.state) {
      this.evaluateAgent(agentId, s, now);
    }

    // Cleanup agents idle for > 60s
    for (const [agentId, s] of this.state) {
      if (s.currentStatus === 'idle' && (now - s.lastActivityAt > this.IDLE_CLEANUP_MS)) {
        this.state.delete(agentId);
      }
    }
  }

  private evaluateAgent(agentId: string, s: AgentActivityState, now: number): void {
    const recentActivity = (now - s.lastActivityAt) < this.RECENT_ACTIVITY_WINDOW_MS;
    const executionRunning = this.deps.executionTracker.isRunning(agentId);
    const isActive = recentActivity || executionRunning;

    if (isActive) {
      // Don't reset firstActivityAt — bridge gaps during API calls
      if (s.currentStatus !== 'working') {
        // Check if sustained autonomous activity threshold is met
        const afterForceIdle = s.forcedIdleAt !== null && s.firstActivityAt !== null && s.firstActivityAt >= s.forcedIdleAt;
        const blockedByForceIdle = afterForceIdle;
        const blockedByTurnEnded = s.turnEndedAt !== null && !executionRunning;
        if (
          s.firstActivityAt !== null &&
          (now - s.firstActivityAt >= this.SUSTAINED_ACTIVITY_MS) &&
          (s.firstActivityAt > s.lastUserInputAt) &&
          !blockedByForceIdle &&
          !blockedByTurnEnded
        ) {
          this.transitionTo(agentId, s, 'working');
          this.triggerWorkSummary(agentId, s);
        }
      } else {
        // Already working — check if summary needs refresh
        if (
          s.summaryGeneratedAt &&
          !s.summaryInFlight &&
          (now - s.summaryGeneratedAt > this.SUMMARY_REFRESH_MS)
        ) {
          this.triggerWorkSummary(agentId, s);
        }
      }
    } else {
      // No recent activity AND not executing
      s.firstActivityAt = null; // streak broken

      if (s.currentStatus === 'working' && (now - s.lastActivityAt >= this.STALE_THRESHOLD_MS)) {
        // Agent was working but content stopped — assess outcome
        this.triggerStallAssessment(agentId, s);
      }
    }
  }

  private transitionTo(agentId: string, s: AgentActivityState, status: AgentStatus, summary?: string | null): void {
    const prev = s.currentStatus;
    s.currentStatus = status;
    if (summary !== undefined) {
      s.statusSummary = summary;
    }
    if (status === 'idle') {
      s.statusSummary = null;
      s.summaryGeneratedAt = null;
    }
    if (prev !== status || summary !== undefined) {
      if (prev !== status) {
        console.log(`[ActivityMonitor] ${agentId.slice(0, 8)}: ${prev} → ${status}`);
      }
      this.deps.onStatusChange(agentId, status, s.statusSummary);
    }
  }

  private triggerWorkSummary(agentId: string, s: AgentActivityState): void {
    if (s.summaryInFlight || !this.deps.generateSummary) return;
    s.summaryInFlight = true;
    const startedAt = Date.now();

    this.deps.generateSummary(agentId).then((summary) => {
      // Discard if agent was force-idled after this inference started
      if (s.forcedIdleAt && s.forcedIdleAt > startedAt) return;
      if (s.currentStatus !== 'working') return;

      // Always record the attempt time so refresh logic can retry
      s.summaryGeneratedAt = Date.now();
      if (summary) {
        s.statusSummary = summary;
        this.deps.onStatusChange(agentId, 'working', summary);
      }
    }).catch((err) => {
      console.warn(`[ActivityMonitor] Summary generation failed for ${agentId}:`, err);
      // Record attempt time so refresh logic can retry later
      s.summaryGeneratedAt = Date.now();
    }).finally(() => {
      s.summaryInFlight = false;
    });
  }

  private triggerStallAssessment(agentId: string, s: AgentActivityState): void {
    if (s.summaryInFlight) return;

    if (!this.deps.assessStall) {
      // No inference available — default to completed (agent finished, not stuck)
      this.transitionTo(agentId, s, 'completed', s.statusSummary);
      return;
    }

    s.summaryInFlight = true;
    const startedAt = Date.now();

    this.deps.assessStall(agentId).then((result) => {
      // Discard if force-idled
      if (s.forcedIdleAt && s.forcedIdleAt > startedAt) return;
      // Discard if agent resumed working
      if (s.currentStatus !== 'working') return;

      this.transitionTo(agentId, s, result.status, result.summary);
    }).catch((err) => {
      console.warn(`[ActivityMonitor] Stall assessment failed for ${agentId}:`, err);
      // Fall back to completed on error — no evidence agent is stuck
      if (s.currentStatus === 'working') {
        this.transitionTo(agentId, s, 'completed', s.statusSummary);
      }
    }).finally(() => {
      s.summaryInFlight = false;
    });
  }
}
