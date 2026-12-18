import type { Anthropic } from '@anthropic-ai/sdk';
import type { ChatMessage } from '@runhq/server-protocol';
import type { OperatorMemorySummarizer } from './OperatorMemoryService.js';

/**
 * Production {@link OperatorMemorySummarizer} backed by the Anthropic
 * Messages API. The compaction pipeline calls
 * `summarize(channelId, prevSummary, msgs)` and expects back a single
 * `summaryText` string to persist as the next pinned `operator_summary`.
 *
 * Design choices:
 *
 * 1. **Tool-forced single output.** Instead of free-text generation we declare
 *    one tool (`summarize_history`) with a single required `summaryText`
 *    string field and force its invocation via `tool_choice: { type: 'tool',
 *    name: 'summarize_history' }`. The model can't speak back to us; it can
 *    only call the tool. We then read `summaryText` out of the captured
 *    `tool_use` block. This eliminates the "did the model add a preface?"
 *    parsing problem entirely and gives us a clean, typed string at the
 *    boundary.
 *
 * 2. **Cheap model.** Summarization is a high-volume, low-stakes operation
 *    that doesn't benefit from reasoning. Defaults to `claude-haiku-4-5` and
 *    is overridable via {@link OperatorMemorySummarizerOptions.model} so the
 *    rest of the system can pick the right point on the cost/quality curve.
 *
 * 3. **Bounded output.** `max_tokens` defaults to 2048 — summaries should be
 *    a paragraph or two, not the whole conversation. Strict ceiling guards
 *    against pathological model behavior.
 *
 * 4. **No streaming.** We need the full structured `tool_use` block before
 *    we can persist anything, so a single non-streaming `messages.create`
 *    call is both simpler and correct here.
 *
 * Errors are propagated to the caller (`OperatorMemoryService.maybeCompact`),
 * which already handles them fire-and-forget on the post-turn compaction
 * path and lets the surrounding turn complete normally.
 */
export interface OperatorMemorySummarizerOptions {
  /** Override the default model id. */
  model?: string;
  /** Override the default max output tokens. */
  maxTokens?: number;
}

export const DEFAULT_SUMMARIZER_MODEL = 'claude-haiku-4-5';
export const DEFAULT_SUMMARIZER_MAX_TOKENS = 2048;

const SUMMARY_TOOL: Anthropic.Tool = {
  name: 'summarize_history',
  description:
    "Record the channel's compacted history. Call this exactly once with the final summary. The summary must be a concise prose paragraph (or short series of paragraphs) capturing: the user's goals, the operator's decisions, the workflow's state, and any unresolved questions. Do not preface or annotate — just call the tool.",
  input_schema: {
    type: 'object',
    properties: {
      summaryText: {
        type: 'string',
        description:
          'The compacted summary text. Plain prose, no markdown headers. 2-4 short paragraphs is typical.',
      },
    },
    required: ['summaryText'],
  },
};

const SYSTEM_PROMPT = [
  'You are the memory-compaction subsystem of an operator agent.',
  'Your sole job is to call `summarize_history` with a faithful, concise summary of the channel history below.',
  'Preserve: user intent, operator decisions, key workflow state changes, open questions, and any pinned context the user marked as important.',
  'Discard: low-signal back-and-forth, transient tool invocations whose results were superseded, and verbose error traces whose meaning is captured by the eventual outcome.',
  'Do not invent facts. Do not editorialize. Do not respond with text — call the tool.',
].join(' ');

/**
 * Format a {@link ChatMessage} as an Anthropic-shaped user-content snippet.
 * We pack the whole history into a single user message rather than
 * round-tripping each row as its own message; the model is fine with the
 * combined view and it lets us prefix structured headers (role tags, the
 * prior summary) without fighting the conversation-shape constraints.
 */
function renderMessage(msg: ChatMessage): string {
  const sender =
    msg.senderName ?? (msg.role === 'assistant' ? 'operator' : msg.role);
  return `<message role="${msg.role}" sender="${sender}" seq="${msg.seq ?? 'legacy'}">\n${msg.content}\n</message>`;
}

function buildUserContent(
  channelId: string,
  prevSummary: string | null,
  msgs: ChatMessage[],
): string {
  const parts: string[] = [];
  parts.push(`<channel id="${channelId}">`);
  if (prevSummary !== null) {
    parts.push('<previous_summary>');
    parts.push(prevSummary);
    parts.push('</previous_summary>');
  }
  parts.push('<new_messages>');
  for (const m of msgs) parts.push(renderMessage(m));
  parts.push('</new_messages>');
  parts.push('</channel>');
  parts.push(
    '\nCall `summarize_history` now with the merged summary. Incorporate the previous summary if present so no context is lost.',
  );
  return parts.join('\n');
}

/**
 * Construct a production summarizer over the supplied Anthropic SDK client.
 * Re-uses the same client instance the rest of OperatorService uses (cached
 * by `getAnthropicClient`) so we share the SDK's connection pool.
 */
export function createOperatorMemorySummarizer(
  anthropic: Anthropic,
  options: OperatorMemorySummarizerOptions = {},
): OperatorMemorySummarizer {
  const model = options.model ?? DEFAULT_SUMMARIZER_MODEL;
  const maxTokens = options.maxTokens ?? DEFAULT_SUMMARIZER_MAX_TOKENS;
  return {
    async summarize(
      channelId: string,
      prevSummary: string | null,
      msgs: ChatMessage[],
    ): Promise<string> {
      const response = await anthropic.messages.create({
        model,
        max_tokens: maxTokens,
        system: SYSTEM_PROMPT,
        tools: [SUMMARY_TOOL],
        tool_choice: { type: 'tool', name: SUMMARY_TOOL.name },
        messages: [
          {
            role: 'user',
            content: buildUserContent(channelId, prevSummary, msgs),
          },
        ],
      });

      // Force-mode guarantees exactly one tool_use block; defensively scan
      // for it rather than indexing blindly so an unexpected SDK shape
      // surfaces as a clear error instead of a confusing undefined-read.
      for (const block of response.content) {
        if (block.type === 'tool_use' && block.name === SUMMARY_TOOL.name) {
          const input = block.input as { summaryText?: unknown };
          const text = input?.summaryText;
          if (typeof text !== 'string' || text.length === 0) {
            throw new Error(
              `operator summarizer: tool call returned empty/invalid summaryText`,
            );
          }
          return text;
        }
      }
      throw new Error(
        'operator summarizer: model response missing summarize_history tool_use block',
      );
    },
  };
}
