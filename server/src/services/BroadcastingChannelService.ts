import type { ChatMessage } from '@runhq/server-protocol';
import type { DrizzleDb } from '../db/index.js';
import { ChannelService } from './ChannelService.js';

/**
 * Sink the broadcasting ChannelService notifies after a conversation message
 * is posted or patched. In production both hooks bridge onto `ServerEventBus`
 * (`agent:message` / `agent:message_updated`); tests pass plain spies.
 */
export interface ConversationMessageBroadcaster {
  onMessagePosted(channelId: string, message: ChatMessage): void;
  onMessageUpdated(channelId: string, message: ChatMessage): void;
}

/**
 * A {@link ChannelService} that additionally broadcasts every conversation
 * message it writes.
 *
 * Why a dedicated subclass rather than making the base service broadcast:
 * the legacy agent path (`ToolLoopRunner`) already emits its own typed WS
 * events (`agent:tool-start`, `agent:thinking`, `agent:response`) *alongside*
 * persistence, so making the shared `ChannelService` broadcast on every write
 * would double-render legacy chat. The operator subsystem, by contrast,
 * persists through `ChannelService` and emits *nothing* — so its phase
 * headers, thinking, tool-activity lines, plan/question/summary cards, and
 * final answer never reach the client until a manual reload.
 *
 * Injecting this broadcasting instance into the operator subsystem only (it
 * shares the same DB as the plain instance, so persistence is identical)
 * makes precisely the operator's messages stream live, with no risk of
 * double-broadcasting the legacy path.
 */
export class BroadcastingChannelService extends ChannelService {
  constructor(
    db: DrizzleDb,
    dataDir: string | undefined,
    private readonly broadcaster: ConversationMessageBroadcaster,
  ) {
    super(db, dataDir);
  }

  override addConversationMessage(
    channelId: string,
    role: 'user' | 'assistant' | 'system',
    content: string,
    metadata?: Record<string, unknown>,
  ): ChatMessage {
    const message = super.addConversationMessage(channelId, role, content, metadata);
    this.broadcaster.onMessagePosted(channelId, message);
    return message;
  }

  override updateMessageMetadata(
    messageId: string,
    metadataUpdate: Record<string, unknown>,
  ): boolean {
    const ok = super.updateMessageMetadata(messageId, metadataUpdate);
    if (ok) {
      const resolved = this.getConversationMessageWithChannel(messageId);
      if (resolved) {
        this.broadcaster.onMessageUpdated(resolved.channelId, resolved.message);
      }
    }
    return ok;
  }
}
