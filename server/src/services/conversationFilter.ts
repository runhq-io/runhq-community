/**
 * Filter a chat-DB message list down to the messages Claude's Messages API
 * will accept in its `messages` array.
 *
 * The chat conversation table stores messages with three roles:
 *   - 'user' — human turns (chat input)
 *   - 'assistant' — agent turns (final responses)
 *   - 'system' — workflow status events posted to chat for display only
 *               (run started, step finished, edge traversed, …)
 *
 * The third bucket is a chat-UI affordance, NOT conversational context. The
 * Anthropic Messages API only accepts 'user' and 'assistant' as message roles
 * — it requires the system prompt to be passed as the top-level `system`
 * parameter, not as a message role. Passing a system-role message into
 * `messages` returns 400 invalid_request_error:
 *
 *   "messages: Unexpected role 'system'. The Messages API accepts a top-level
 *    system parameter, not 'system' as an input message role."
 *
 * This helper exists because at least four call sites historically did:
 *
 *   dbMessages.map(m => ({ role: m.role as 'user' | 'assistant', content: ... }))
 *
 * The cast lies (m.role is wider) and the system rows pass through unchanged,
 * crashing the next API call. Use this function everywhere a chat-DB message
 * list becomes a Claude `messages` payload.
 */

import type { Message } from '@runhq/server-runtime';
import type { ChatMessage } from '@runhq/server-protocol';

export type LLMMessage = Message;

/**
 * Filter chat-DB messages to the subset Claude accepts in `messages`,
 * preserving order and content. Drops every row whose `role` is not
 * 'user' or 'assistant' — most notably the workflow status events
 * persisted via `chatLogBroadcaster.ts` and any other 'system'-role row
 * written for chat-UI display.
 */
export function toLLMMessages(dbMessages: readonly ChatMessage[]): LLMMessage[] {
  const out: LLMMessage[] = [];
  for (const m of dbMessages) {
    if (m.role === 'user' || m.role === 'assistant') {
      out.push({ role: m.role, content: m.content });
    }
  }
  return out;
}
