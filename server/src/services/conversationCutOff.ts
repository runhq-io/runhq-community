/**
 * Did a coder's conversation stop in the middle of a turn?
 *
 * A job's Resume reattaches (or relaunches) the coder's conversation, and that
 * is all a resume of a conversation whose last turn FINISHED should do: the
 * coder answered, and the next move is the person's. But a turn can also stop
 * without finishing — the person pressed Stop, the process was killed mid-tool
 * by a restart or a deploy, the server went away between a prompt and its
 * answer — and then reattaching only puts an idle coder in front of half-done
 * work. That job is resumed the way a person at the CLI resumes it: by telling
 * it to go on (see the Resume route in http/routes/workflows.ts).
 *
 * Read off the conversation as replayed for a chat (`ClaudeStreamEvent`s): a
 * Claude transcript through `transcriptToEvents`, a Codex rollout through
 * `replayCodexRollout`, which speaks the same shape. Walking back from the
 * end, the first thing that belongs to a turn says how the last turn ended:
 *
 *   - `result` — only a Codex replay has one (`task_complete` /
 *     `turn_aborted`; Claude never files its `result`): finished unless it is
 *     an error.
 *   - `assistant` — finished when the model ended its reply (`end_turn`,
 *     `stop_sequence`, `refusal`). Anything else stopped short: `tool_use`
 *     with no result after it, `max_tokens`, `pause_turn`, or no stop reason
 *     at all (a Codex message, whose turn would have filed a `result` had it
 *     finished). The CLI's synthetic replies to a refused turn (a usage limit,
 *     a missing sign-in) end in `stop_sequence`: those turns are held and
 *     re-sent by the session manager itself, not resumed from here.
 *   - `user` — the turn this opened never got its answer: the interrupt
 *     marker, a tool result the model never read, a prompt (the person's, or
 *     a background-task notice the CLI queued for itself) never answered.
 *     A slash command's own bookkeeping is not a turn and is passed over: a
 *     `/model` typed after a finished reply leaves that reply the last word.
 *
 * Nothing on file is no turn at all, so nothing was cut off.
 */
import { localCommandRecord } from '@runhq/server-protocol';
import type { ClaudeStreamEvent } from './claudeSessions/transcriptRecords.js';

/** Stop reasons with which the model ended its reply — the turn is over. */
const FINISHED_STOP_REASONS: ReadonlySet<string> = new Set(['end_turn', 'stop_sequence', 'refusal']);

export function conversationEndsCutOff(events: readonly ClaudeStreamEvent[]): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type === 'result') return event.is_error === true;
    if (event.type === 'assistant') {
      const stop = (event.message as { stop_reason?: unknown } | undefined)?.stop_reason;
      return !(typeof stop === 'string' && FINISHED_STOP_REASONS.has(stop));
    }
    if (event.type === 'user') {
      if (isLocalCommandBookkeeping(event)) continue;
      return true;
    }
  }
  return false;
}

/** A user event that is only a slash command's invocation or output, written by the CLI as a user record. */
function isLocalCommandBookkeeping(event: ClaudeStreamEvent): boolean {
  const content = (event.message as { content?: unknown } | undefined)?.content;
  const texts: string[] = [];
  if (typeof content === 'string') texts.push(content);
  else if (Array.isArray(content)) {
    for (const block of content) {
      const b = block as { type?: unknown; text?: unknown } | null;
      if (!b || typeof b !== 'object') return false;
      if (b.type !== 'text' || typeof b.text !== 'string') return false;
      texts.push(b.text);
    }
  }
  return texts.length > 0 && texts.every((text) => localCommandRecord(text) !== null);
}
