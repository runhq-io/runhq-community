import type { ChatChannelMessage, ChatMessage } from '@runhq/server-protocol';

/**
 * The agent template-editor chat surface persists its thread as an
 * `agent-edit` chat channel (see {@link ChatChannelService.getOrCreateAgentEditChannel})
 * but the client reuses `ToolAgentChat`, which renders the agent-conversation
 * store keyed by channel id. These helpers bridge the two representations so
 * editor messages load (history) and stream (live) into that store.
 */

/**
 * userId stamped on assistant-authored editor-chat messages by
 * {@link AgentConversationService} (via {@link EditorChatPoster}). Single
 * source of truth — imported wherever the authoring identity must be derived
 * back into a conversation role.
 */
export const TEMPLATE_EDITOR_USER_ID = '__template_editor__';

/** userId used by the server log poster (system-authored channel messages). */
export const SYSTEM_USER_ID = '__system__';

/**
 * Map a persisted editor-chat channel message to the agent-conversation
 * `ChatMessage` shape consumed by `agentStore`/`ToolAgentChat`. Role is
 * derived from the authoring userId: the template editor → `assistant`, the
 * server log poster → `system`, anyone else (a real account) → `user`.
 * `metadata` is round-tripped so destructive-op approval prompts keep
 * rendering their Approve/Reject buttons.
 */
export function editorChatMessageToConversation(m: ChatChannelMessage): ChatMessage {
  const role: ChatMessage['role'] =
    m.userId === TEMPLATE_EDITOR_USER_ID
      ? 'assistant'
      : m.userId === SYSTEM_USER_ID
        ? 'system'
        : 'user';
  return {
    id: m.id,
    role,
    content: m.content,
    createdAt: m.createdAt,
    senderId: m.userId,
    senderName: m.userName,
    ...(m.metadata ? { metadata: m.metadata } : {}),
  };
}
