/**
 * ClaudeSideQuestionPanel — a side question (the terminal's `/btw`): asked of
 * a throwaway fork of the conversation that knows everything said so far,
 * can run no tools, and is never added to the conversation. Closing the
 * panel ends it.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, MessagesSquare, Send, X } from 'lucide-react';
import { attachClaudeReplay, initialClaudeState, type ClaudeRenderState } from '@runhq/ui';
import { ClaudeTurnBlocks } from './ClaudeTurnBlocks';
import { CHAT_MESSAGE_TYPE, CHAT_PROSE_TYPE } from '../chat/chatProse';

export const ClaudeSideQuestionPanel: React.FC<{
  /** The conversation's live instance the question is asked beside. */
  parentInstanceId: string;
  /** Asked as soon as the side conversation is up ('' opens it empty). */
  question: string;
  onClose: () => void;
}> = ({ parentInstanceId, question, onClose }) => {
  const [sideId, setSideId] = useState<string | null>(null);
  const [state, setState] = useState<ClaudeRenderState>(initialClaudeState);
  const [error, setError] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const pendingQuestion = useRef(question.trim());
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // One side conversation per panel: opened on mount, ended on unmount.
  useEffect(() => {
    let opened: string | null = null;
    let live = true;
    void window.server?.claudeCode?.sideOpen(parentInstanceId).then((res) => {
      if (!res?.success || !res.instanceId) {
        if (live) setError(res?.error ?? 'Could not open a side question');
        return;
      }
      opened = res.instanceId;
      if (live) setSideId(res.instanceId);
      else void window.server?.claudeCode?.sideClose(res.instanceId);
    });
    return () => {
      live = false;
      if (opened) void window.server?.claudeCode?.sideClose(opened);
    };
  }, [parentInstanceId]);

  useEffect(() => {
    const cc = window.server?.claudeCode;
    if (!sideId || !cc) return;
    const attachment = attachClaudeReplay(cc, sideId, {
      onState: (next, cause) => {
        setState(next);
        if (cause === 'replay' && pendingQuestion.current) {
          const text = pendingQuestion.current;
          pendingQuestion.current = '';
          void cc.send(sideId, text).then((res) => { if (res && res.success === false) setError(res.error ?? 'Could not ask'); });
        }
      },
      onError: setError,
    }, { paged: false });
    return () => attachment.detach();
  }, [sideId]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [state.turns]);

  useEffect(() => { if (sideId) inputRef.current?.focus(); }, [sideId]);

  const ask = useCallback(() => {
    const text = input.trim();
    if (!text || !sideId || state.thinking) return;
    setInput('');
    void window.server?.claudeCode?.send(sideId, text).then((res) => { if (res && res.success === false) setError(res.error ?? 'Could not ask'); });
  }, [input, sideId, state.thinking]);

  return (
    <div
      className="absolute inset-x-0 bottom-0 z-20 flex max-h-[70%] flex-col border-t border-slate-700 bg-slate-800 shadow-2xl [@container(min-width:48rem)]:inset-x-auto [@container(min-width:48rem)]:right-0 [@container(min-width:48rem)]:top-0 [@container(min-width:48rem)]:max-h-none [@container(min-width:48rem)]:w-[24rem] [@container(min-width:48rem)]:border-l [@container(min-width:48rem)]:border-t-0"
      role="complementary"
      aria-label="Side question"
      data-testid="claude-side-question"
      onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}
    >
      <div className="flex items-center gap-2 border-b border-slate-700 px-3 py-2 text-[13px] text-slate-200">
        <MessagesSquare className="w-4 h-4 text-violet-300" />
        <span className="flex-1 font-medium">Side question</span>
        <span className="text-[11px] text-slate-400">Not added to the conversation</span>
        <button type="button" onClick={onClose} aria-label="Close side question" className="rounded-md p-1 text-slate-400 hover:bg-slate-700/60 hover:text-slate-100">
          <X className="w-4 h-4" />
        </button>
      </div>
      <div ref={scrollRef} className="selectable-content min-h-0 flex-1 overflow-y-auto px-3 py-3 space-y-3">
        {state.turns.map((turn) => (
          <div
            key={turn.id}
            className={`break-words ${turn.role === 'user' ? `${CHAT_MESSAGE_TYPE} rounded-xl bg-slate-700/60 px-3 py-2 text-slate-100` : turn.role === 'notice' ? 'text-[12px] italic text-slate-400' : `${CHAT_PROSE_TYPE} text-slate-200`}`}
          >
            <ClaudeTurnBlocks turn={turn} />
          </div>
        ))}
        {(!sideId && !error) || state.thinking ? (
          <div className="flex items-center gap-2 text-[12px] text-slate-400"><Loader2 className="w-3 h-3 animate-spin" /> {sideId ? 'Answering…' : 'Opening…'}</div>
        ) : null}
        {(error || state.error) && <div role="alert" className="text-[12px] text-rose-300">{error ?? state.error}</div>}
      </div>
      <div className="flex items-end gap-2 border-t border-slate-700 px-3 py-2">
        <textarea
          ref={inputRef}
          rows={1}
          value={input}
          disabled={!sideId || state.exited}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              ask();
            }
          }}
          placeholder="Ask on the side…"
          aria-label="Side question"
          className={`min-w-0 flex-1 resize-none bg-transparent ${CHAT_MESSAGE_TYPE} text-slate-100 placeholder-slate-500 focus:outline-none disabled:opacity-50`}
        />
        <button type="button" onClick={ask} disabled={!input.trim() || !sideId || state.thinking} aria-label="Ask" className="rounded-full bg-violet-600 p-1.5 text-white hover:bg-violet-500 disabled:opacity-30">
          <Send className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
};

export default ClaudeSideQuestionPanel;
