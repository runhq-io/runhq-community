/**
 * The conversation window as ONE prompt — what a coder CLI is handed as the
 * user turn. Both CLI engines (`ClaudeSessionEngine`, `CodexExecEngine`) keep
 * their own memory in a resumable session, so what they need from the
 * service each turn is only its input: the message being answered, and
 * whatever history the service chose to put in front of it.
 */

import type { ContentBlock, Message } from '@runhq/server-runtime';

const CLOSING_INSTRUCTION = 'Answer the last user message.';

/**
 * One user message renders as itself — the common case: a room turn is a
 * single message that already carries the room transcript. A longer window
 * (a dock conversation) renders as `User:` / `Assistant:` paragraphs, closed
 * by the instruction that makes the CLI answer rather than summarise. Only
 * text blocks are rendered — tool calls and results belong to whichever
 * engine made them, and the service's action summaries already sit in the
 * assistant text that follows them.
 */
export function renderTranscript(messages: Message[]): string {
  if (messages.length === 1 && messages[0].role === 'user') return renderContent(messages[0].content);
  const paragraphs: string[] = [];
  for (const message of messages) {
    const text = renderContent(message.content);
    if (!text) continue;
    paragraphs.push(`${message.role === 'user' ? 'User' : 'Assistant'}: ${text}`);
  }
  paragraphs.push(CLOSING_INSTRUCTION);
  return paragraphs.join('\n\n');
}

function renderContent(content: string | ContentBlock[]): string {
  if (typeof content === 'string') return content.trim();
  return content
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text!.trim())
    .filter(Boolean)
    .join('\n\n');
}
