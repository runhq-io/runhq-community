/**
 * ChatMentionNotifier — who to tell when a chat message @mentions them.
 *
 * A message's `<@userId>` tokens (see `chatMentions` in the protocol) name the
 * candidates. Of those, a user is notified when they are NOT the author and
 * CAN view the room — a private channel must never leak a mention to someone
 * outside it. Membership of the server itself is re-checked by the BE, which
 * refuses recipients who are not members.
 *
 * Delivery is the BE's cross-server notification platform (bell, browser
 * popup, mobile push — no email: a mention is conversational and the
 * conversation is where it is answered). Every send is best-effort and
 * logged; a notification outage must never fail the chat send that
 * triggered it, which is why `onMessage` never throws and the caller does
 * not await it.
 */

import type { Channel, ChatChannelMessage } from '@runhq/server-protocol';
import { extractMentionedUserIds } from '@runhq/server-protocol';

export interface ChatMentionNotificationInput {
  /** Recipient. Must be a member of this server (the BE re-checks). */
  userId: string;
  /** Subject line: "<author> mentioned you in #<room>". */
  title: string;
  projectId: string;
  projectName: string;
  /** The room, for the deep link (opens the chat dock on it). */
  channelId: string;
}

export interface ChatMentionNotifierDeps {
  /** Ships one notification to the BE. Implemented by CanonicalTaskApiClient. */
  send: (input: ChatMentionNotificationInput) => Promise<void>;
  /** The same `view_channel` answer the WS layer gives for this user on this room. */
  canViewChannel: (userId: string, channelId: string) => boolean;
  /** Human-readable project name; null when the room has no project (or it is unknown). */
  projectName: (projectId: string) => string | null;
}

export class ChatMentionNotifier {
  constructor(private deps: ChatMentionNotifierDeps) {}

  /**
   * The recipients a message would notify. Pure and synchronous — the
   * filtering, not the sending — so it is unit-testable and so `onMessage`
   * can decide the whole recipient set before the first await.
   */
  recipientsFor(message: Pick<ChatChannelMessage, 'content' | 'userId' | 'channelId'>): string[] {
    return extractMentionedUserIds(message.content).filter(
      (userId) => userId !== message.userId && this.deps.canViewChannel(userId, message.channelId),
    );
  }

  /** Notify everyone `message` mentions. Fire-and-forget by contract. */
  onMessage(channel: Pick<Channel, 'id' | 'name' | 'projectId'>, message: ChatChannelMessage): void {
    const recipients = this.recipientsFor(message);
    if (recipients.length === 0) return;
    const projectId = channel.projectId ?? '';
    const projectName = (projectId && this.deps.projectName(projectId)) || '';
    const title = `${message.userName} mentioned you in #${channel.name}`;
    for (const userId of recipients) {
      void this.deps
        .send({ userId, title, projectId, projectName, channelId: channel.id })
        .catch((err) => {
          console.warn('[ChatMentionNotifier] notification send failed', { userId, channelId: channel.id }, err);
        });
    }
  }
}
