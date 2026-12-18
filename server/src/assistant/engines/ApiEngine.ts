/**
 * ApiEngine — the assistant driven straight by the metered Claude API.
 *
 * The loop the service used to own: system prompt + messages → the model →
 * for each `tool_use`, `turn.call` it → feed every result back as one user
 * turn of `tool_result` blocks → until the model stops or the round cap is
 * hit. Nothing here knows what a tool is: `turn.call` runs it (server or
 * bridged client), records the action and moves the status line; this
 * engine only shuttles blocks between the model and that one function.
 *
 * The turn shows its work through `turn.emit`, in the coder CLI's own
 * stream-json vocabulary so the room renders an API turn exactly like a
 * coder's: each model response is an `assistant` message carrying the
 * response's blocks as they are (text, tool_use, thinking), each tool
 * outcome a `user` message with the `tool_result` block the model gets,
 * and the end a `result`. The blocks are the same objects that go back to
 * the model — there is no second rendering to drift.
 *
 * Images the user attached ride into the LAST user message as Anthropic
 * `image` blocks, read from disk here; the model sees pixels, never a path.
 *
 * On the round cap the engine returns what the model said so far plus a
 * one-line note; the service owns the action log and appends the "here is
 * what I did" summary itself.
 */

import { readFileSync } from 'fs';
import type { AssistantToolDefinition, AssistantTraceEvent } from '@runhq/server-protocol';
import type { ClaudeResponse, ContentBlock, Message } from '@runhq/server-runtime';
import type { AssistantEngine, EngineResult, EngineTurn, TurnImage } from './AssistantEngine.js';
import { ClosingText } from './closingText.js';

/**
 * A tool as the Messages API accepts it: name, description, input_schema
 * and nothing else. `AssistantToolDefinition` also carries `label` (the
 * status line) and `annotations` (readOnlyHint…) — ours, read by the
 * service and the room, never meant for the model. Anthropic validates
 * custom tools strictly and answers any other key with a 400
 * ("tools.1.custom.label: Extra inputs are not permitted"), so a turn that
 * sent the definitions as they are never started.
 */
export interface ModelTool {
  name: string;
  description: string;
  input_schema: AssistantToolDefinition['input_schema'];
}

export function toModelTools(tools: AssistantToolDefinition[]): ModelTool[] {
  return tools.map(({ name, description, input_schema }) => ({ name, description, input_schema }));
}

/** The minimal model client the engine needs (ClaudeApiService satisfies it). */
export interface AssistantModelClient {
  callWithTools(params: {
    system: string;
    messages: Message[];
    tools: unknown[];
    maxTokens?: number;
    model?: string;
  }): Promise<ClaudeResponse>;
}

/**
 * Room for a brief — findings, numbers, a recommendation — plus a batch of
 * tool calls. An operator reply uses a fraction of this; an analysis of a
 * project's readiness and metrics needs the headroom.
 */
const MAX_REPLY_TOKENS = 4000;

export const TOO_MANY_ROUNDS_REPLY = 'I stopped after too many steps.';

export class ApiEngine implements AssistantEngine {
  readonly kind = 'api' as const;

  constructor(private deps: { model: AssistantModelClient; modelId?: string; maxRounds: number }) {}

  async run(turn: EngineTurn): Promise<EngineResult> {
    const { model, modelId, maxRounds } = this.deps;
    const { system } = turn;
    const tools = toModelTools(turn.tools);
    // The window is the service's; rounds append to a copy so a retry or a
    // second engine sees the conversation as it was handed over.
    const messages = withImages(turn.messages, turn.attachments);
    // The reply is the text the turn closes with — read off the very events
    // the room draws (see ClosingText).
    const closing = new ClosingText();
    const emit = (event: AssistantTraceEvent): void => {
      turn.emit(event);
      closing.observe(event);
    };

    for (let round = 0; round <= maxRounds; round++) {
      const response = await model.callWithTools({ system, messages, tools, maxTokens: MAX_REPLY_TOKENS, model: modelId });
      emit({ type: 'assistant', message: { role: 'assistant', content: response.content } });
      const toolUses = response.content.filter((b) => b.type === 'tool_use' && b.id && b.name);

      if (response.stop_reason !== 'tool_use' || toolUses.length === 0) {
        emit({ type: 'result', subtype: 'success' });
        return { reply: closing.text };
      }
      // The model wants another round but has used its allowance: stop
      // before running anything else. What it said on the way stays in the
      // trace; the turn closed on a tool call, so the reply is the stop.
      if (round === maxRounds) {
        emit({ type: 'result', subtype: 'success' });
        return { reply: [closing.text, TOO_MANY_ROUNDS_REPLY].filter(Boolean).join('\n\n') };
      }

      messages.push({ role: 'assistant', content: response.content });
      const results: ContentBlock[] = [];
      for (const block of toolUses) {
        const outcome = await turn.call(block.name!, (block.input ?? {}) as Record<string, unknown>);
        const result: ContentBlock = {
          type: 'tool_result',
          tool_use_id: block.id!,
          content: JSON.stringify(outcome.result ?? null),
          ...(outcome.ok ? {} : { is_error: true }),
        };
        results.push(result);
        // One event per outcome, as the CLI reports them: the room shows
        // each result as it arrives, not the batch when the round ends.
        emit({ type: 'user', message: { role: 'user', content: [result] } });
      }
      messages.push({ role: 'user', content: results });
    }
    // Unreachable: the loop returns on every path once `round === maxRounds`.
    return { reply: TOO_MANY_ROUNDS_REPLY };
  }
}

/**
 * The window with the turn's images appended to its last user message —
 * the message being answered — as base64 `image` blocks. A string content
 * becomes a text block first; the messages handed over are never mutated.
 */
function withImages(messages: Message[], attachments: TurnImage[]): Message[] {
  const copy = [...messages];
  if (attachments.length === 0) return copy;
  let last = copy.length - 1;
  while (last >= 0 && copy[last].role !== 'user') last--;
  if (last < 0) return copy;
  const content = copy[last].content;
  const blocks: ContentBlock[] = typeof content === 'string' ? [{ type: 'text', text: content }] : [...content];
  for (const image of attachments) {
    blocks.push({
      type: 'image',
      source: { type: 'base64', media_type: image.mediaType, data: readFileSync(image.path).toString('base64') },
    });
  }
  copy[last] = { role: 'user', content: blocks };
  return copy;
}
