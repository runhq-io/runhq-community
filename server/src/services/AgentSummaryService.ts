/**
 * Agent Summary Service
 *
 * Auto-generates concise summaries of agents for the group chat coordinator.
 * Summaries are stored in agent_runtime.summary and regenerated after agent actions.
 */

import type { ChannelService } from './ChannelService.js';
import type { FileService } from './FileService.js';
import type { ServerModel } from './modelProvider/ModelProvider.js';

export interface AgentSummaryServiceDeps {
  channelService: ChannelService;
  fileService?: FileService;
  /** The server's model (`ModelRouter`). Null: no summaries. */
  model: ServerModel | null;
}

const SUMMARY_PROMPT = `Write a 2-3 sentence first-person summary as this agent. Use "I" statements. Include: what you specialize in, what you're currently working on (if anything), and what topics you handle. If there's recent activity, mention your current focus.

System prompt: {systemPrompt}
Memory (context.md): {contextMd}
Tasks (todo.md): {todoMd}
Recent activity (last 10 messages): {recentMessages}`;

export class AgentSummaryService {
  private inFlight = new Set<string>();

  constructor(private deps: AgentSummaryServiceDeps) {}

  /**
   * Regenerate summary for an agent channel.
   * Debounced: skips if already in-flight for this channel.
   */
  async regenerate(channelId: string): Promise<void> {
    // Debounce: skip if already regenerating
    if (this.inFlight.has(channelId)) return;
    this.inFlight.add(channelId);

    try {
      const channel = this.deps.channelService.get(channelId);
      if (!channel) return;

      const cfg = channel.agentConfig;
      const systemPrompt = cfg?.systemPrompt || 'General assistant';

      // Read context.md and todo.md
      let contextMd = '(none)';
      let todoMd = '(none)';
      if (this.deps.fileService) {
        try {
          const ctx = await this.deps.fileService.readAgentContext(channelId);
          if (ctx) contextMd = ctx.slice(0, 2000); // Truncate for cost
        } catch { /* ignore */ }
        try {
          const todo = await this.deps.fileService.readAgentTodo(channelId);
          if (todo) todoMd = todo.slice(0, 1000);
        } catch { /* ignore */ }
      }

      // Get last 10 conversation messages
      let recentMessages = '(none)';
      try {
        const msgs = this.deps.channelService.getConversationMessages(channelId);
        const last10 = msgs.slice(-10);
        if (last10.length > 0) {
          recentMessages = last10.map(m => `${m.role}: ${m.content.slice(0, 200)}`).join('\n');
        }
      } catch { /* ignore */ }

      const prompt = SUMMARY_PROMPT
        .replace('{systemPrompt}', systemPrompt.slice(0, 500))
        .replace('{contextMd}', contextMd)
        .replace('{todoMd}', todoMd)
        .replace('{recentMessages}', recentMessages);

      // Call Haiku for summarization. Attribute to the agent channel so
      // this usage shows up on the admin /usage page under the right agent.
      const summary = await this.callHaiku(prompt, {
        agentId: channelId,
        ...(channel.name ? { agentLabel: channel.name } : {}),
      });
      if (summary) {
        this.deps.channelService.updateSummary(channelId, summary);
      }
    } catch (err) {
      console.error(`[AgentSummaryService] Failed to regenerate summary for ${channelId}:`, err);
    } finally {
      this.inFlight.delete(channelId);
    }
  }

  get(channelId: string): string | null {
    return this.deps.channelService.getSummary(channelId);
  }

  getBatch(channelIds: string[]): Map<string, string | null> {
    const result = new Map<string, string | null>();
    for (const id of channelIds) {
      result.set(id, this.get(id));
    }
    return result;
  }

  private async callHaiku(
    prompt: string,
    context?: import('@runhq/server-runtime').ClaudeCallContext,
  ): Promise<string | null> {
    if (!this.deps.model) return null;
    try {
      return await this.deps.model.text({
        role: 'summary',
        caller: 'Agent Summary',
        system: 'You are a concise summarizer. Return ONLY the summary, no preamble.',
        user: prompt,
        model: 'claude-haiku-4-5-20251001',
        maxTokens: 256,
        timeoutMs: 15000,
        cacheSystem: true,
        ...(context ? { context } : {}),
      });
    } catch {
      // No summary this time (logged by the router); the last one stands.
      return null;
    }
  }
}
