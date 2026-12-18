import type { ChatMessage } from '@runhq/server-protocol';

/**
 * Human-readable label for each job status, used for the in-chat status
 * update line. Kept on the chat surface (not in the monitor) because it's a
 * presentation concern, not classification.
 */
export const JOB_STATUS_CHAT_LABEL: Record<string, string> = {
  working: '⚙️ Working',
  running: '🔄 Running',
  completed: '✅ Completed',
  needs_help: '❓ Needs your input',
  idle: '💤 Idle',
};

/**
 * Build the status line surfaced in the agent chat for a job status
 * transition. Pure — no side effects — so the exact wording is unit-testable.
 *
 * Deliberately minimal: the chat shows just the friendly label. The transition
 * `reason` (e.g. "idle → working: terminal output detected 0.1s ago") is pure
 * monitor machinery and never belongs on the user-facing surface — it stays in
 * the server console only. The haiku-generated `summary` only carries real
 * signal on `completed` (what the agent accomplished) and `needs_help` (what
 * it's stuck on / asking for); on working/running/idle it just restates the
 * label, so it's dropped.
 *
 * Shape:
 *   `✅ Completed — <summary>`        when `completed` and a summary exists
 *   `❓ Needs your input — <summary>`  when `needs_help` and a summary exists
 *   `<label>`                         otherwise
 */
const STATUSES_WITH_SUMMARY = new Set(['completed', 'needs_help']);

/**
 * Statuses that earn a line in the agent CHAT. The chat is a conversation
 * surface — it should only carry transitions the user actually cares about:
 * the agent needs them (`needs_help`), the agent finished (`completed`), or
 * the agent declared a long-lived process (`running`).
 *
 * `working` and `idle` are deliberately excluded. For a terminal-delegated
 * agent (e.g. one driving Claude Code in a terminal), JobActivityMonitor
 * polls terminal output every 3s and oscillates working↔idle↔needs_help as
 * the CLI streams, goes quiet at a prompt, then streams again — producing a
 * new chat bubble on every flip. That churn is monitor machinery, not
 * conversation. The live working/idle state is still surfaced by the status
 * pill/icon (driven by the `job:change` emit), which is the right altitude
 * for a continuously-changing signal.
 */
export const CHAT_WORTHY_STATUSES = new Set(['needs_help', 'completed', 'running']);

export function formatJobStatusChatLine(
  status: string,
  summary: string | null | undefined,
): string {
  const label = JOB_STATUS_CHAT_LABEL[status] ?? status;
  const trimmedSummary = (summary ?? '').trim();
  if (STATUSES_WITH_SUMMARY.has(status) && trimmedSummary) {
    return `${label} — ${trimmedSummary}`;
  }
  return label;
}

/** Minimal surface of ChannelService this helper needs. */
export interface ConversationPoster {
  addConversationMessage(
    channelId: string,
    role: 'user' | 'assistant' | 'system',
    content: string,
    metadata?: Record<string, unknown>,
  ): ChatMessage;
}

export interface PostAgentChatStatusLineDeps {
  /**
   * Posts into the agent CONVERSATION (`messages` table) — the surface the
   * user-visible agent chat (`ToolAgentChat`) actually renders. NOT the team
   * chat channel (`chatChannelMessages`), which is a different panel the user
   * never sees while talking to an agent.
   */
  channelService: ConversationPoster;
  /**
   * Streams the freshly-persisted message live to subscribed clients on the
   * `agent:message` stream. The plain `ChannelService` (unlike the operator's
   * `BroadcastingChannelService`) does not auto-broadcast, so the caller must
   * bridge onto the event bus here.
   */
  emitAgentMessage: (channelId: string, message: ChatMessage) => void;
  /**
   * Last status we posted a chat line for, per job. Pure modality flips
   * (terminal→browser while still "working") re-fire the status callback but
   * must NOT spam the chat — only a genuine status transition gets a line.
   */
  lastChatStatusByJob: Map<string, string>;
}

export interface JobStatusTransition {
  jobId: string;
  channelId: string | null | undefined;
  status: string;
  summary?: string | null;
}

/**
 * Surface a clean status line in the job's agent chat on a genuine status
 * transition. Only `needs_help` / `completed` / `running` reach the chat (see
 * CHAT_WORTHY_STATUSES) — `working` / `idle` are continuous monitor machinery
 * and never post here. Idempotent against repeated calls with the same status
 * (modality flips, re-assessment of the same waiting state), and a no-op when
 * the job has no channel.
 *
 * The dedup anchor (`lastChatStatusByJob`) is only advanced when we actually
 * post. Non-chat-worthy statuses (working/idle) neither post nor move the
 * anchor, so a working blip between two needs_help assessments cannot reopen
 * the gate — the second needs_help stays deduped. This is what collapses the
 * needs_help↔working↔needs_help flapping into a single line.
 *
 * Returns the posted message, or null when nothing was posted (non-chat-worthy
 * status, duplicate status, or missing channel).
 */
export function postAgentChatStatusLine(
  deps: PostAgentChatStatusLineDeps,
  transition: JobStatusTransition,
): ChatMessage | null {
  const { channelService, emitAgentMessage, lastChatStatusByJob } = deps;
  const { jobId, channelId, status, summary } = transition;

  if (!channelId) return null;
  if (!CHAT_WORTHY_STATUSES.has(status)) return null;

  const prevPosted = lastChatStatusByJob.get(jobId);
  if (prevPosted === status) return null;
  lastChatStatusByJob.set(jobId, status);

  const content = formatJobStatusChatLine(status, summary);
  const message = channelService.addConversationMessage(channelId, 'system', content, {
    senderId: 'system:job-monitor',
    senderName: 'Job Monitor',
    jobStatusLine: { jobId, status },
  });
  emitAgentMessage(channelId, message);
  return message;
}
