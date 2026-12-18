/**
 * Shared Claude API types used across workflow executors and the state-agent
 * loop. Extracted so http/stateAgentLoop and any future executors can
 * import without depending on the agent-node executor that was removed in
 * Task 15.
 */

import type { ContentBlock, Tool } from '@runhq/server-runtime';

export interface ClaudeRequest {
  system: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  tools: Tool[];
  maxTokens: number;
  model?: string;
}

export interface ClaudeContext {
  agentId: string;
  agentLabel: string;
}

export interface ClaudeResult {
  content: ContentBlock[];
  usage?: { input_tokens?: number; output_tokens?: number };
}

/** Injectable caller — makes ClaudeApiService testable without network. */
export type ClaudeCaller = (req: ClaudeRequest, ctx: ClaudeContext) => Promise<ClaudeResult>;

/**
 * Posts an agent reply into the job's backing chat channel so the user sees
 * it in the chat UI — matches the legacy `agentRunner.run` UX where chat
 * replies are persisted as conversation messages and broadcast as
 * `agent:message` events.
 *
 * Implementations resolve `jobId → channelId` and call the channel service
 * to persist + broadcast. Returning silently when the job has no backing
 * channel keeps headless workflow runs (e.g. cron without a chat surface)
 * from erroring.
 */
export interface AgentChatPoster {
  /**
   * Persist + broadcast an assistant message to the job's backing chat
   * channel. Returns `true` when the message was actually delivered (the
   * job has a backing channelId and the channel resolved), `false` when
   * the post was a no-op (typically: headless cron/webhook jobs that
   * have no chat surface).
   *
   * Callers that need to know whether the user can actually see a
   * message — e.g. `modify_workflow`'s destructive-op confirmation
   * gate, which must abort upfront when no human can reply — should
   * check this return value rather than assuming a wired chatPoster
   * means a reachable user.
   */
  post(args: {
    jobId: string;
    agentId: string | null;
    message: string;
    /**
     * Optional structured metadata persisted alongside the chat message.
     * Used by `ask_user`-with-options to attach a `choiceRequest` blob that
     * the chat UI renders as clickable option buttons. Passed verbatim to
     * `ChannelService.addConversationMessage`'s metadata arg (the channel
     * service merges it into the row); the chat broadcaster's own metadata
     * keys (i18nKey, workflowEvent, etc.) take precedence on collision.
     */
    metadata?: Record<string, unknown>;
  }): boolean;

  /**
   * Post a message to a specific chat channel by id. Used by the template-editor
   * surface where there is no job context. Returns false when the channel does
   * not exist or the message could not be delivered.
   *
   * Implementations targeting job-backed channels MAY no-op this method
   * (return false) — callers gate on the boolean.
   */
  postToChannel(args: {
    channelId: string;
    message: string;
    /**
     * Optional structured metadata persisted/broadcast alongside the
     * message — same contract as `post`'s `metadata`. Used by
     * `modify_workflow`'s destructive-op confirmation on the
     * template-editor surface to attach a `choiceRequest` blob + the
     * `workflowApproval.token` the client renders as clickable
     * Approve/Reject buttons.
     */
    metadata?: Record<string, unknown>;
  }): boolean;
}
