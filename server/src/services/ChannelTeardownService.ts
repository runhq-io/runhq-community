/**
 * ChannelTeardownService — releases all runtime processes scoped to a channel.
 *
 * The channelId is the same value as agentId (AgentService is a view over the
 * channel table where enabledFeatures includes 'agent'). Each job has its own
 * unique backing channel, so calling teardown(channelId) for a job's channel
 * cannot affect any other job, channel, or agent.
 *
 * Design tenets:
 *   - Best effort: every step is wrapped, failures logged, others still run.
 *   - Stop-first: agentRunner.stop() runs before resource cleanup so the loop
 *     cannot spawn new resources mid-teardown.
 *   - Idempotent: calling teardown twice for the same channelId is safe.
 *   - Observable: every step is timed and recorded in the returned report.
 */

import type { Channel } from '@runhq/server-protocol';
import type { ToolLoopRunner } from './ToolLoopRunner.js';
import type { TerminalSessionManager } from './TerminalSessionManager.js';
import type { OpenClawManager } from './OpenClawManager.js';
import type { MCPClientManager } from './MCPClientManager.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';

export interface TeardownStepResult {
  name: string;
  ok: boolean;
  durationMs: number;
  error?: string;
  count?: number;
}

export interface ChannelTeardownReport {
  channelId: string;
  steps: TeardownStepResult[];
  failures: number;
  durationMs: number;
}

/**
 * A manager of chat-owned coder sessions (Claude Code stream-json, Codex
 * exec): the job's coder when it was launched in Chat rather than in a PTY.
 */
export interface ChatCoderSessions {
  getSessionsForAgent(agentId: string): Array<{ id: string }>;
  close(instanceId: string, reason: string): Promise<void>;
}

export interface ChannelTeardownDeps {
  agentRunner?: ToolLoopRunner;
  terminalManager?: TerminalSessionManager;
  /** Claude Code chat sessions (ClaudeCodeSessionManager). */
  claudeChatSessions?: ChatCoderSessions;
  /** Codex chat sessions (CodexChatSessionManager). */
  codexChatSessions?: ChatCoderSessions;
  openclawManager?: OpenClawManager;
  mcpClientManager?: MCPClientManager;
  eventBus?: ServerEventBus;
}

export class ChannelTeardownService {
  constructor(private deps: ChannelTeardownDeps) {}

  async teardown(channelId: string, channel: Channel | null): Promise<ChannelTeardownReport> {
    const startedAt = Date.now();
    const report: ChannelTeardownReport = {
      channelId,
      steps: [],
      failures: 0,
      durationMs: 0,
    };

    const { agentRunner, terminalManager, claudeChatSessions, codexChatSessions, openclawManager, mcpClientManager, eventBus } = this.deps;

    // 1. Stop the running tool loop FIRST so it cannot spawn new resources
    // during the rest of teardown.
    if (agentRunner) {
      await this.step(report, 'agentRunner.stop', () => {
        agentRunner.stop(channelId);
      });
    }

    // 2. Kill PTY processes. Emit instance:closed for each session first so
    // any client watching the channel can react before the PTY exit handler
    // races us.
    if (terminalManager) {
      await this.step(report, 'terminals.close', () => {
        const sessions = terminalManager.getSessionsForAgent(channelId);
        for (const session of sessions) {
          try { eventBus?.emit('instance:closed', channelId, session.id); }
          catch (err) { console.warn(`[teardown] failed to emit instance:closed for ${session.id}:`, err); }
        }
        terminalManager.closeAllForAgent(channelId);
        return { count: sessions.length };
      });
    }

    // 2b. Stop chat-owned coders. A job launched in Chat runs its coder as a
    // `claude --print` (or `codex app-server`) child of this server, NOT in a PTY, so
    // closing the terminals above leaves it running: a closed job kept working,
    // calling back into the job routes and even marking itself ready for review
    // (found by the Evolve E2E — a cancelled assessment's coder ran to the end).
    // Announced first, like the terminals, so a watching pane drops the instance.
    const chatManagers: Array<[string, ChatCoderSessions | undefined]> = [
      ['claudeChat.close', claudeChatSessions],
      ['codexChat.close', codexChatSessions],
    ];
    for (const [name, manager] of chatManagers) {
      if (!manager) continue;
      await this.step(report, name, async () => {
        const sessions = manager.getSessionsForAgent(channelId);
        for (const session of sessions) {
          try { eventBus?.emit('instance:closed', channelId, session.id); }
          catch (err) { console.warn(`[teardown] failed to emit instance:closed for ${session.id}:`, err); }
        }
        await Promise.all(sessions.map((session) => manager.close(session.id, 'the job was closed')));
        return { count: sessions.length };
      });
    }

    // 3. Stop OpenClaw subprocess + free its allocated port. Only when the
    // channel uses the 'openclaw' runtime.
    if (openclawManager && channel?.agentConfig?.runtime === 'openclaw') {
      await this.step(report, 'openclaw.stop', async () => {
        await openclawManager.stopAgent(channelId);
      });
    }

    // 4. Close MCP client subprocesses + transports. Each MCP server is its
    // own child process so this is the only thing that prevents them
    // accumulating across job cycles.
    if (mcpClientManager) {
      await this.step(report, 'mcp.close', async () => {
        await mcpClientManager.closeAgent(channelId);
      });
    }

    // 5. Drop in-memory conversation cache + activeJobIds entry. After this
    // the runner has zero state for the channelId.
    //
    // `releaseRuntimeState`, NOT `clear`: teardown reclaims live resources, it
    // does not erase history. `clear` also DELETEs the channel's persisted
    // messages, so routing close/reclaim through it wiped the chat of every job
    // it touched — the job came back with an empty Agent tab. Deleting a job or
    // channel still removes those rows, but through the delete path that owns
    // DB cleanup (JobLifecycleService.delete → jobService/channelService.delete).
    if (agentRunner) {
      await this.step(report, 'agentRunner.releaseRuntimeState', () => {
        agentRunner.releaseRuntimeState(channelId);
      });
    }

    report.durationMs = Date.now() - startedAt;
    if (report.failures > 0) {
      console.error(`[teardown] channel=${channelId} summary failures=${report.failures} durationMs=${report.durationMs}`);
    } else {
      console.log(`[teardown] channel=${channelId} summary failures=0 durationMs=${report.durationMs}`);
    }
    return report;
  }

  private async step(
    report: ChannelTeardownReport,
    name: string,
    fn: () => void | Promise<void> | { count: number } | Promise<{ count: number }>,
  ): Promise<void> {
    const t0 = Date.now();
    try {
      const result = await fn();
      const entry: TeardownStepResult = { name, ok: true, durationMs: Date.now() - t0 };
      if (result && typeof result === 'object' && 'count' in result) entry.count = result.count;
      report.steps.push(entry);
      console.log(`[teardown] channel=${report.channelId} step=${name} ok=true durationMs=${entry.durationMs}${entry.count !== undefined ? ` count=${entry.count}` : ''}`);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      report.steps.push({ name, ok: false, durationMs: Date.now() - t0, error });
      report.failures++;
      console.warn(`[teardown] channel=${report.channelId} step=${name} ok=false error="${error}"`);
    }
  }
}
