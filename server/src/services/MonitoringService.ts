/**
 * Monitoring Service
 *
 * Handles periodic monitoring of agents — captures terminal output
 * and resumes agents with context so they can react to changes.
 *
 * Extracted from ToolLoopRunner to separate the monitoring scheduler
 * from the core conversation loop.
 */

import type { AgentService } from './AgentService.js';
import type { TerminalSessionManager } from './TerminalSessionManager.js';

export interface MonitoringServiceDeps {
  agentService: AgentService;
  terminalSessionManager?: TerminalSessionManager;
}

/**
 * Interface for the agent runner that MonitoringService uses to resume agents.
 * Avoids a circular dependency on ToolLoopRunner.
 */
export interface AgentRunner {
  isRunning(agentId: string): boolean;
  resume(agentId: string, message: string, authToken?: string): Promise<void>;
}

export class MonitoringService {
  private monitoringTimers = new Map<string, NodeJS.Timeout>();
  private scheduler: NodeJS.Timeout | null = null;
  private runner: AgentRunner | null = null;

  /** Tracks when we first deferred a monitoring check due to active terminals.
   *  Key: agentId, Value: timestamp when deferral started. */
  private deferredSince = new Map<string, number>();

  /** How recently a terminal must have had output to be considered "active" */
  private readonly TERMINAL_ACTIVE_THRESHOLD_MS = 15_000; // 15 seconds
  /** Longer threshold when an AI CLI (Claude Code, etc.) is detected — these tools
   *  run for minutes at a time and produce bursts of output with long pauses */
  private readonly AI_CLI_ACTIVE_THRESHOLD_MS = 60_000; // 60 seconds
  /** Maximum time to defer monitoring before forcing a check */
  private readonly MAX_DEFERRAL_MS = 5 * 60_000; // 5 minutes
  /** Extended deferral ceiling when AI CLI is detected — avoids interrupting long tool runs */
  private readonly MAX_AI_CLI_DEFERRAL_MS = 10 * 60_000; // 10 minutes

  constructor(private deps: MonitoringServiceDeps) {}

  /**
   * Set the agent runner. Called after ToolLoopRunner is constructed
   * to avoid circular dependency.
   */
  setRunner(runner: AgentRunner): void {
    this.runner = runner;
  }

  /**
   * Start the monitoring scheduler that checks for due monitoring tasks.
   * Runs every 5 seconds to check for agents that need monitoring triggered.
   */
  start(): void {
    if (this.scheduler) return;
    this.scheduler = setInterval(() => {
      this.checkMonitoringSchedule();
    }, 5000);
  }

  /** Stop the scheduler and clear queued monitoring work. */
  stop(): void {
    if (this.scheduler) {
      clearInterval(this.scheduler);
      this.scheduler = null;
    }
    for (const timer of this.monitoringTimers.values()) {
      clearTimeout(timer);
    }
    this.monitoringTimers.clear();
    this.deferredSince.clear();
  }

  /**
   * Check all agents with monitoring enabled and trigger those that are due.
   * Defers monitoring when terminals are actively producing output to avoid
   * wasteful polling and verbose commentary on in-progress work.
   */
  private checkMonitoringSchedule(): void {
    if (!this.runner) return;

    const dueAgents = this.deps.agentService.getAgentsDueForMonitoring();

    for (const agent of dueAgents) {
      if (this.runner.isRunning(agent.id)) {
        continue;
      }

      // Check if terminals are actively updating — defer monitoring if so.
      // Uses AI CLI detection for smarter deferral: if Claude Code or similar
      // is running, we use longer thresholds since these tools run for minutes.
      const terminalActivity = this.getTerminalActivity(agent.id);
      if (terminalActivity.isActive) {
        const now = Date.now();
        const deferredStart = this.deferredSince.get(agent.id);
        if (!deferredStart) {
          this.deferredSince.set(agent.id, now);
          const reason = terminalActivity.hasAiCli
            ? `AI CLI (${terminalActivity.detectedClis.join(', ')}) running`
            : 'terminals active';
          console.log(`[MonitoringService] Deferring monitoring for ${agent.id} — ${reason}`);
          continue;
        }
        // Use extended ceiling for AI CLI terminals
        const maxDeferral = terminalActivity.hasAiCli
          ? this.MAX_AI_CLI_DEFERRAL_MS
          : this.MAX_DEFERRAL_MS;
        if (now - deferredStart < maxDeferral) {
          continue; // still within deferral window, skip silently
        }
        console.log(`[MonitoringService] Max deferral reached for ${agent.id} (${Math.round((now - deferredStart) / 60000)}m) — forcing check`);
      }

      // Clear deferral tracking since we're proceeding
      this.deferredSince.delete(agent.id);

      console.log(`[MonitoringService] Monitoring due for agent ${agent.id}`);

      this.triggerMonitoring(agent.id).catch(err => {
        console.error(`[MonitoringService] Monitoring trigger failed for ${agent.id}:`, err);
      });
    }
  }

  /**
   * Get terminal activity info for an agent, leveraging AI CLI detection
   * for smarter deferral decisions.
   */
  private getTerminalActivity(agentId: string): {
    isActive: boolean;
    hasAiCli: boolean;
    detectedClis: string[];
  } {
    if (!this.deps.terminalSessionManager) {
      return { isActive: false, hasAiCli: false, detectedClis: [] };
    }

    const activity = this.deps.terminalSessionManager.getAgentTerminalActivity(agentId);
    const sessions = this.deps.terminalSessionManager.getSessionsForAgent(agentId);
    const now = Date.now();

    // If there's an AI CLI detected, use the longer activity threshold
    const threshold = activity.detectedClis.length > 0
      ? this.AI_CLI_ACTIVE_THRESHOLD_MS
      : this.TERMINAL_ACTIVE_THRESHOLD_MS;

    let isActive = false;
    for (const session of sessions) {
      if (now - session.lastActivityAt < threshold) {
        isActive = true;
        break;
      }
    }

    return {
      isActive,
      hasAiCli: activity.detectedClis.length > 0,
      detectedClis: activity.detectedClis,
    };
  }

  /**
   * Reschedule monitoring for an agent (called when config changes).
   */
  rescheduleMonitoring(agentId: string): void {
    const existingTimer = this.monitoringTimers.get(agentId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.monitoringTimers.delete(agentId);
    }

    const config = this.deps.agentService.getMonitoringConfig(agentId);
    if (!config || !config.intervalMs) {
      this.deps.agentService.clearMonitoringTimer(agentId);
      return;
    }

    console.log(`[MonitoringService] Monitoring rescheduled for agent ${agentId}: next check at ${config.nextCheckAt}`);
  }

  /**
   * Trigger monitoring check for an agent immediately.
   * Captures terminal output and resumes the agent with context.
   */
  async triggerMonitoring(agentId: string, authToken?: string): Promise<void> {
    if (!this.runner) {
      throw new Error('Agent runner not set');
    }

    const agent = this.deps.agentService.get(agentId);
    if (!agent) {
      throw new Error('Agent not found');
    }

    const capturedState = this.captureMonitoringState(agentId);

    if (!capturedState.hasContent) {
      this.deps.agentService.scheduleNextCheck(agentId);
      console.log(`[MonitoringService] No content to monitor for agent ${agentId}`);
      return;
    }

    const prompt = this.buildMonitoringPrompt(capturedState);

    try {
      await this.runner.resume(agentId, prompt, authToken);
    } finally {
      this.deps.agentService.scheduleNextCheck(agentId);
    }
  }

  /**
   * Capture the agent's latest terminal output for monitoring.
   */
  private captureMonitoringState(agentId: string): { hasContent: boolean; terminalOutput?: string } {
    const result: { hasContent: boolean; terminalOutput?: string } = { hasContent: false };

    if (this.deps.terminalSessionManager) {
      const sessions = this.deps.terminalSessionManager.getSessionsForAgent(agentId);
      if (sessions.length > 0) {
        const session = sessions[sessions.length - 1];
        // Use clean log (ANSI-stripped) instead of raw output buffer — avoids
        // sending escape codes to the agent and wastes fewer tokens
        const output = this.deps.terminalSessionManager.getCleanLog(session.id)
          ?? this.deps.terminalSessionManager.getOutputBuffer(session.id);
        if (output && output.trim()) {
          result.terminalOutput = output.slice(-2000);
          result.hasContent = true;
        }
      }
    }

    return result;
  }

  /**
   * Build the monitoring prompt from captured state.
   * The prompt is intentionally strict to prevent the agent from producing
   * verbose, token-wasting commentary on routine monitoring checks.
   */
  private buildMonitoringPrompt(state: { terminalOutput?: string }): string {
    const parts: string[] = [];

    // Lead with the behavioral rules BEFORE the state, so the agent
    // processes the constraints before it sees the content to comment on.
    parts.push('[Monitoring Check — SILENT MODE]');
    parts.push('');
    parts.push('RULES (violations waste tokens and annoy the user):');
    parts.push('1. DO NOT output any text, narration, summary, or commentary.');
    parts.push('2. DO NOT describe what you see in the terminal.');
    parts.push('3. DO NOT mention token usage, progress, tool activity, or what is running.');
    parts.push('4. DO NOT say things like "let me check", "everything looks good", "I see that...".');
    parts.push('5. If everything is progressing normally → call task_complete IMMEDIATELY with an empty message.');
    parts.push('6. ONLY take action if something is BLOCKED, ERRORED, CRASHED, or explicitly waiting for your input.');
    parts.push('7. If you must intervene, act directly — do not explain what you observed first.');
    parts.push('');

    if (state.terminalOutput) {
      parts.push('## Terminal (last 2000 chars)');
      parts.push('```');
      parts.push(state.terminalOutput);
      parts.push('```');
    }

    return parts.join('\n');
  }

  /**
   * Clean up monitoring timer for an agent (called on agent deletion).
   */
  cleanupMonitoring(agentId: string): void {
    const timer = this.monitoringTimers.get(agentId);
    if (timer) {
      clearTimeout(timer);
      this.monitoringTimers.delete(agentId);
    }
    this.deferredSince.delete(agentId);
  }
}
