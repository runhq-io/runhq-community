/**
 * ClosingText — the reply of a turn, read off its trace.
 *
 * A turn's reply is the text it CLOSED with: the text blocks after its last
 * block that is not text (thinking, a tool call, a picture). Text written
 * between tool calls ("Reading the keys next.") is work, and stays in the
 * trace only. Every engine reads its reply this way, from the very events it
 * emits, because the room draws the trace above the reply and leaves the
 * closing text out of it (`withoutClosingText` in the client's
 * AgentTurnTrace) — the answer is drawn once, as the reply. An engine that
 * read its reply any other way would have the room draw some of it twice,
 * or not at all.
 */

import type { AssistantTraceEvent } from '@runhq/server-protocol';

export class ClosingText {
  private blocks: string[] = [];

  /** Feed every event the turn emits, in order. */
  observe(event: AssistantTraceEvent): void {
    if (event.type !== 'assistant' && event.type !== 'user') return;
    const message = event.message as { content?: unknown } | undefined;
    if (!message || !Array.isArray(message.content)) return;
    for (const block of message.content as Array<{ type?: unknown; text?: unknown }>) {
      if (event.type === 'assistant' && block.type === 'text') {
        if (typeof block.text === 'string' && block.text.trim()) this.blocks.push(block.text.trim());
      } else {
        // Anything else the model or its tools produced — the text so far
        // was not the closing text.
        this.blocks = [];
      }
    }
  }

  /** The closing text blocks, joined by blank lines; '' when the turn closed on something else. */
  get text(): string {
    return this.blocks.join('\n\n');
  }
}
