/**
 * A chat turn's work, in the room — thinking, every tool call with its
 * result, the streamed text — drawn the way a job's "Formatted" view draws
 * a Claude Code conversation.
 *
 * The trace is the coder CLI's own stream-json vocabulary
 * (`AssistantTraceEvent`): `assistant` messages with thinking / text /
 * tool_use blocks, `user` messages with tool_result blocks, `stream_event`
 * deltas, a final `result`. Every engine emits that shape — the CLI natively,
 * the API and Codex engines by synthesis — so there is ONE reducer
 * (`reduceClaudeEvents`, shared with the viewport) and ONE turn renderer
 * (`ClaudeTurnBlocks`, extracted from it). A second event schema for chats
 * would have meant a second reducer and a second renderer drifting from the
 * first.
 *
 * Only the model's turns are drawn: the room already shows the person's
 * message, and the reply's own text follows below the trace. Reasoning is
 * shown, muted — the point of a trace is the whole process.
 *
 * The reply IS the text the turn closed with — every engine's `reply` is
 * the turn's closing text blocks (see `EngineResult`) — so a trace drawn
 * above its reply (`endsInReply`) stops where the reply begins: the closing
 * text is drawn once, as the reply. Text written between tool calls is work
 * and stays in the trace. A live trace has no reply under it yet and draws
 * everything.
 */
import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { agentTraceTurns } from '@runhq/ui';
import type { AssistantTraceEvent } from '@runhq/server-protocol';
import { ClaudeTurnBlocks } from '../claudeCode/ClaudeTurnBlocks';
import { CHAT_PROSE_TYPE } from './chatProse';

export interface AgentTurnTraceProps {
  events: AssistantTraceEvent[];
  /** The turn is still running: a working row closes the trace. */
  live: boolean;
  /** Drawn above the reply this turn produced: the closing text is the reply's, not the trace's. */
  endsInReply?: boolean;
}

export const AgentTurnTrace: React.FC<AgentTurnTraceProps> = ({ events, live, endsInReply = false }) => {
  const { t } = useTranslation('channels');
  // The reducer is the viewport's (`agentTraceTurns`, shared with the app).
  const turns = useMemo(() => agentTraceTurns(events, endsInReply), [events, endsInReply]);
  if (events.length === 0 || (turns.length === 0 && !live)) return null;
  // The blocks carry the shared chat typography (headings, code, tool lines)
  // at the reply's body size, so the work reads at the same size as the reply
  // it precedes — one step dimmer, because the reply is the answer. A flex
  // `gap` (not `space-y`) so a run of tool lines can pack tight (see ToolLine).
  return (
    <div data-testid="agent-turn-trace" className={`flex flex-col gap-2 ${CHAT_PROSE_TYPE} text-slate-300 break-words`}>
      {turns.map((turn) => (
        <ClaudeTurnBlocks key={turn.id} turn={turn} thinking="muted" />
      ))}
      {live && (
        <div data-testid="agent-turn-trace-working" className="flex items-center gap-2 font-reading text-slate-400 text-[13px]">
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
          {t('traceWorking')}
        </div>
      )}
    </div>
  );
};
