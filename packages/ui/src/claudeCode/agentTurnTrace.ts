/**
 * A chat turn's work as turns to draw — shared by the web's `AgentTurnTrace`
 * and the app's, so both show the same process for the same events.
 *
 * The trace is the coder CLI's own stream-json vocabulary
 * (`AssistantTraceEvent`), so it goes through the ONE reducer the coder
 * views use (`reduceClaudeEvents`). Only the model's turns are drawn: the
 * room already shows the person's message.
 *
 * The reply IS the text the turn closed with — every engine's `reply` is the
 * turn's closing text blocks — so a trace drawn above its reply
 * (`endsInReply`) stops where the reply begins: the closing text is drawn
 * once, as the reply. Text written between tool calls is work and stays. A
 * live trace has no reply under it yet and keeps everything.
 */
import type { AssistantAction, AssistantTraceEvent } from '@runhq/server-protocol';
import { reduceClaudeEvents, type ClaudeStreamEvent, type ClaudeTurn } from './reducer';

/**
 * The turns without their closing text — the text blocks after the last
 * block that is not text (thinking, a tool call, a picture). A turn left
 * with no blocks is dropped.
 */
export function withoutClosingText(turns: ClaudeTurn[]): ClaudeTurn[] {
  const kept = turns.map((turn) => ({ ...turn, blocks: [...turn.blocks] }));
  for (let t = kept.length - 1; t >= 0; t--) {
    const blocks = kept[t].blocks;
    while (blocks.length > 0 && blocks[blocks.length - 1].kind === 'text') blocks.pop();
    if (blocks.length > 0) break;
  }
  return kept.filter((turn) => turn.blocks.length > 0);
}

/** The model's turns of a chat turn's trace — without the closing text when the reply is drawn under them. */
export function agentTraceTurns(events: readonly AssistantTraceEvent[], endsInReply: boolean): ClaudeTurn[] {
  // A trace event is a `ClaudeStreamEvent` by construction (see the protocol's AssistantTraceEvent).
  const assistant = reduceClaudeEvents(events as ClaudeStreamEvent[]).turns.filter((turn) => turn.role === 'assistant');
  return endsInReply ? withoutClosingText(assistant) : assistant;
}

/**
 * An action worth a chip under the reply: it changed something, or it
 * failed and explains a gap. Reads are how the agent worked — the trace
 * shows them — not what it did to the project.
 */
export function isReportableAction(a: AssistantAction): boolean {
  return a.readOnly !== true || !a.ok;
}
