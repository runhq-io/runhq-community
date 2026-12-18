import type { AgentChatPoster } from '../workflow/claudeTypes.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';
import type { ChatChannelMessage } from '@runhq/server-protocol';

export interface EditorChatPosterDeps {
  /** The editor channel this poster targets. */
  channelId: string;
  /**
   * Persists an assistant-authored message (with optional structured
   * metadata — e.g. the destructive-op `choiceRequest` +
   * `workflowApproval.token`) to the editor channel and returns the row.
   */
  writeAssistantMessage: (args: {
    channelId: string;
    content: string;
    metadata?: Record<string, unknown>;
  }) => ChatChannelMessage;
  /** Bus to emit chat:message events on. */
  eventBus: Pick<ServerEventBus, 'emit'>;
}

/**
 * `AgentChatPoster` implementation for the template editor surface.
 *
 * `post()` is a no-op (job-mode contract — see AgentChatPoster.post). Template
 * runs always use `postToChannel()` which writes to the editor chat channel
 * AND emits `chat:message` so connected clients see the message live.
 */
export class EditorChatPoster implements AgentChatPoster {
  constructor(private readonly deps: EditorChatPosterDeps) {}

  post(_args: { jobId: string; agentId: string | null; message: string; metadata?: Record<string, unknown> }): boolean {
    return false;
  }

  postToChannel(args: { channelId: string; message: string; metadata?: Record<string, unknown> }): boolean {
    if (args.channelId !== this.deps.channelId) {
      console.warn(
        `[EditorChatPoster] postToChannel called with channelId=${args.channelId}; expected ${this.deps.channelId}`,
      );
      return false;
    }
    try {
      const row = this.deps.writeAssistantMessage({
        channelId: this.deps.channelId,
        content: args.message,
        ...(args.metadata !== undefined ? { metadata: args.metadata } : {}),
      });
      this.deps.eventBus.emit('chat:message', this.deps.channelId, row);
      return true;
    } catch (err) {
      console.warn('[EditorChatPoster] postToChannel failed:', err);
      return false;
    }
  }
}
