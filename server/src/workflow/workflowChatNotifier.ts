import type { JobService } from '../services/JobService.js';

/**
 * Posts system-style messages in the chat channel that owns a job.
 * Used by workflow executors to surface side effects (e.g. "a new
 * terminal was opened") so the user can see why their tab strip
 * just changed.
 */
export interface WorkflowChatNotifier {
  systemMessage(jobId: string, text: string): Promise<void>;
}

export interface WorkflowChatNotifierDeps {
  jobService: JobService;
  /**
   * Posts a message to a chat channel using the codebase's existing
   * system-message API. Implementer wires this to MessageService /
   * ChannelService / whichever path posts non-user messages.
   */
  postSystemMessage: (channelId: string, text: string) => Promise<void>;
}

export function makeWorkflowChatNotifier(deps: WorkflowChatNotifierDeps): WorkflowChatNotifier {
  return {
    async systemMessage(jobId, text) {
      const job = deps.jobService.get(jobId);
      if (!job) return; // job vanished — drop silently
      const channelId = job.channelId;
      if (!channelId) return; // no chat channel attached — drop silently
      try {
        await deps.postSystemMessage(channelId, text);
      } catch (err) {
        console.error(`[WorkflowChatNotifier] failed to post system message for job ${jobId}:`, err);
      }
    },
  };
}
