/**
 * A subagent's own conversation — what an agent's row in the background-work
 * list opens, on the web (ClaudeAgentPanel) and on the phone (AgentSheet).
 *
 * The server reads it from the transcript the CLI files the agent in
 * (`claude:agent_transcript`; the row's task id is the agent's id): the
 * newest page first, then, while the agent runs, only what it has done since.
 * Its records are the conversation's own vocabulary, so they are folded by the
 * chat's reducer into a render state of their own, and the agent's prompt,
 * tool calls and text draw with the same turn renderer as the conversation.
 * The chat's main thread never shows them: the reducer leaves a subagent's
 * turns out of it (see `parent_tool_use_id` in reducer.ts).
 */
import { useEffect, useRef, useState } from 'react';
import { serverBridge } from '../api/bridge';
import { initialClaudeState, reduceClaudeEvents, type ClaudeRenderState, type ClaudeStreamEvent } from './reducer';

/** How often a running agent's transcript is read again. */
export const AGENT_TRANSCRIPT_POLL_MS = 1000;

/**
 * Reads in a row that must find nothing new, once the agent has left the
 * task list, before the transcript is taken as complete. The CLI announces
 * the end (`task_updated`, `background_tasks_changed`) before it has filed
 * the agent's last message: on 2.1.341 the closing text landed in the file
 * ~90 ms after the task left the list, so a single read at the end missed
 * the agent's own summary.
 */
export const AGENT_TRANSCRIPT_SETTLE_READS = 3;

/** One `claude:agent_transcript` answer. */
export interface ClaudeAgentTranscriptRead {
  events: ClaudeStreamEvent[];
  /** Where the next read starts (`after`). */
  next: number;
  /** `events` replace what is held, rather than follow it. */
  reset: boolean;
  /** The agent's earlier work is older than the page read. */
  trimmed: boolean;
  /** The CLI has filed the agent's transcript (false: not yet, or no such agent). */
  found: boolean;
}

export interface ClaudeAgentTranscriptView {
  /** The agent's conversation, folded by the chat's reducer. */
  state: ClaudeRenderState;
  /** Offset of the next read; null before the first. */
  next: number | null;
  /** The agent's earlier work is not drawn (the page holds its newest). */
  trimmed: boolean;
  /** Its transcript was on file at the last read. */
  found: boolean;
}

export const emptyAgentTranscriptView: ClaudeAgentTranscriptView = { state: initialClaudeState, next: null, trimmed: false, found: false };

/** The view after a read: a fresh page replaces it, a follow-on read extends it. */
export function foldAgentTranscriptRead(view: ClaudeAgentTranscriptView, read: ClaudeAgentTranscriptRead): ClaudeAgentTranscriptView {
  const events = Array.isArray(read.events) ? read.events : [];
  if (read.reset) {
    return { state: reduceClaudeEvents(events), next: read.next, trimmed: read.trimmed === true, found: read.found === true };
  }
  return {
    state: events.length > 0 ? reduceClaudeEvents(events, view.state) : view.state,
    next: read.next,
    trimmed: view.trimmed,
    found: read.found === true,
  };
}

/**
 * The agent `agentId`'s conversation in the session `instanceId`: read now,
 * every {@link AGENT_TRANSCRIPT_POLL_MS} while `running`, and on after it
 * stops running until the file has settled ({@link AGENT_TRANSCRIPT_SETTLE_READS}
 * reads that bring nothing) — what it did last. One read in flight at a time;
 * a failed read keeps what was drawn and is retried on the next tick. `error`
 * is the last read's failure, null once a read succeeds.
 */
export function useClaudeAgentTranscript(
  instanceId: string,
  agentId: string,
  running: boolean,
): { view: ClaudeAgentTranscriptView | null; error: string | null } {
  const [view, setView] = useState<ClaudeAgentTranscriptView | null>(null);
  const [error, setError] = useState<string | null>(null);
  // What has been read, kept across `running` flipping so the last read
  // follows on from where the reads while it ran stopped.
  const held = useRef<{ key: string; view: ClaudeAgentTranscriptView } | null>(null);
  const key = `${instanceId}\u0000${agentId}`;

  useEffect(() => {
    if (held.current?.key !== key) {
      held.current = { key, view: emptyAgentTranscriptView };
      setView(null);
      setError(null);
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** Reads since the agent ended that brought nothing new. */
    let quiet = 0;
    const tick = async () => {
      const current = held.current!.view;
      const read = serverBridge()?.claudeCode?.agentTranscript;
      const result = read
        ? await read(instanceId, agentId, current.next ?? undefined)
        : { success: false as const, error: 'Not connected' };
      if (cancelled) return;
      let grew = false;
      if (result.success && Array.isArray(result.events) && typeof result.next === 'number') {
        const next = foldAgentTranscriptRead(current, result as ClaudeAgentTranscriptRead);
        grew = result.events.length > 0;
        held.current = { key, view: next };
        setView(next);
        setError(null);
      } else {
        // '' when the server said nothing: the surface words it.
        setError(result.error ?? '');
      }
      quiet = grew ? 0 : quiet + 1;
      if (running || quiet < AGENT_TRANSCRIPT_SETTLE_READS) timer = setTimeout(() => void tick(), AGENT_TRANSCRIPT_POLL_MS);
    };
    void tick();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [key, instanceId, agentId, running]);

  return { view, error };
}
