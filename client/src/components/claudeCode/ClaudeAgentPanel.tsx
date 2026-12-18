/**
 * What a subagent is doing — the panel an agent's row of the background-work
 * list opens: the prompt it was given, its tool calls as tool lines, its
 * text, and what it is on right now. The command row's panel
 * (ClaudeTaskOutputPanel) in the same frame, with the agent's own
 * conversation in place of a terminal tail.
 *
 * The turns come from the agent's transcript (useClaudeAgentTranscript), read
 * while it runs and once more when it ends, so the panel stays readable after
 * the agent has finished. Stop ends it (`stop_task`), as the row's Stop does.
 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bot, Loader2, Square, X } from 'lucide-react';
import { formatClaudeElapsed, groupReplies, useClaudeAgentTranscript, type ClaudeBackgroundTask, type ClaudeTurn } from '@runhq/ui';
import { ClaudeTurnBlocks } from './ClaudeTurnBlocks';
import { CHAT_MESSAGE_TYPE, CHAT_PROSE_TYPE } from '../chat/chatProse';

export interface ClaudeAgentPanelProps {
  instanceId: string;
  /** The agent's row — the live one while it runs (its current step), the last one seen after. */
  task: ClaudeBackgroundTask;
  /** Still in the CLI's list of background tasks. */
  running: boolean;
  /** This surface may stop it (not a read-only view). */
  canStop: boolean;
  onClose: () => void;
}

/** The prompt the agent was given: a few lines, the rest a click away. */
const AgentPrompt: React.FC<{ turn: ClaudeTurn }> = ({ turn }) => {
  const [open, setOpen] = useState(false);
  return (
    <button
      type="button"
      onClick={() => setOpen((o) => !o)}
      aria-expanded={open}
      data-testid="agent-prompt"
      className={`block w-full rounded-xl bg-slate-700/60 px-3 py-2 text-left ${CHAT_MESSAGE_TYPE} text-slate-100 break-words`}
    >
      <span className={open ? 'block whitespace-pre-wrap' : 'line-clamp-3'}>
        {turn.blocks.map((b) => (b.kind === 'text' ? b.text : '')).join('\n').trim()}
      </span>
    </button>
  );
};

export const ClaudeAgentPanel: React.FC<ClaudeAgentPanelProps> = ({ instanceId, task, running, canStop, onClose }) => {
  const { view, error } = useClaudeAgentTranscript(instanceId, task.id, running);
  const messages = useMemo(() => groupReplies(view?.state.turns ?? []), [view]);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);

  useEffect(() => {
    if (!running) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [running]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Follow the agent's newest work, unless the reader scrolled up to read.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [messages, running]);

  const stop = useCallback(async () => {
    setStopping(true);
    setStopError(null);
    const result = await window.server?.claudeCode?.stopTask(instanceId, task.id);
    setStopping(false);
    if (!result?.success) setStopError(result?.error || 'Could not stop it.');
  }, [instanceId, task.id]);

  const name = task.description || 'Agent';
  const readError = error !== null ? error || 'The agent’s work could not be read.' : null;
  const footer = stopError ?? (view ? readError : null);
  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-end justify-center bg-black/50 sm:items-center sm:px-4" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Work of ${name}`}
        data-testid="agent-panel"
        className="flex w-full max-w-3xl flex-col max-h-[85vh] sm:max-h-[80vh] rounded-t-xl sm:rounded-xl border border-slate-700 bg-slate-900 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-slate-700/70 px-3 py-2 min-w-0">
          <Bot className="h-4 w-4 shrink-0 text-violet-400" />
          <span className="min-w-0 truncate text-[13px] text-slate-200" title={task.description}>{name}</span>
          <span className="shrink-0 text-[11px] tabular-nums text-slate-500">
            {running ? (task.startedAt !== null ? formatClaudeElapsed(now - task.startedAt) : 'Running') : 'Ended'}
          </span>
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {running && canStop && (
              <button type="button" onClick={stop} disabled={stopping} className="flex items-center gap-1 rounded-md px-2 py-1 text-[12px] text-rose-300 hover:bg-rose-500/10 disabled:opacity-50">
                {stopping ? <Loader2 className="h-3 w-3 animate-spin" /> : <Square className="h-3 w-3" />}
                Stop
              </button>
            )}
            <button type="button" aria-label="Close" onClick={onClose} className="rounded-md p-1.5 text-slate-400 hover:bg-slate-700/60 hover:text-slate-100">
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div
          ref={scrollRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          }}
          className="selectable-content min-h-[8rem] flex-1 overflow-y-auto overscroll-contain px-3 py-3 space-y-3"
        >
          {view?.trimmed && <p className="text-center text-[11px] text-slate-500">Earlier work not shown</p>}
          {messages.map((turns) => {
            const turn = turns[0];
            if (turn.role === 'user') return <AgentPrompt key={turn.id} turn={turn} />;
            if (turn.role === 'notice') {
              return (
                <div key={turn.id} className="text-[12px] italic text-slate-400 break-words">
                  {turn.blocks.map((b) => (b.kind === 'text' ? b.text.trim().replace(/^\[|\]$/g, '') : '')).join('\n')}
                </div>
              );
            }
            return (
              <div key={turn.id} className={`flex flex-col gap-2 break-words ${CHAT_PROSE_TYPE} text-slate-200`}>
                {turns.map((t) => <ClaudeTurnBlocks key={t.id} turn={t} />)}
              </div>
            );
          })}
          {view === null ? (
            readError ? <p className="text-[12px] text-rose-300">{readError}</p> : <Loader2 className="h-4 w-4 animate-spin text-slate-500" />
          ) : running ? (
            <div className="flex items-center gap-2 text-[12px] text-slate-400" data-testid="agent-working">
              <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
              <span className="min-w-0 truncate">{task.activity || 'Working…'}</span>
            </div>
          ) : messages.length === 0 ? (
            <p className="text-[12px] text-slate-500">Nothing on file for this agent</p>
          ) : null}
        </div>
        {footer && (
          <div className="flex items-center gap-2 border-t border-slate-700/70 px-3 py-1.5 text-[11px]">
            <span className="ml-auto text-rose-300" role="alert">{footer}</span>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
};
