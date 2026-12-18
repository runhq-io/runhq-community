/**
 * ClaudeCodePane — the chat view of a terminal pane.
 *
 * There is no Claude Code tab. A terminal pane has two views of the same
 * conversation — the TUI in the shell, and this chat — and one switch in the
 * pane's header moves between them. This is the chat half: the conversation
 * the pane is attached to, rendered by `ClaudeCodeViewport`. Its one control —
 * the conversation menu (switch to another, start a fresh one, continue in the
 * terminal) — is an icon in the pane's own control row (`controlsSlot`), not a
 * strip of its own: the model is the composer's chip already.
 *
 * Two attachment kinds, and the pane is honest about which it has:
 *
 *   - **process** — this pane owns the conversation. Full composer.
 *   - **mirror**  — the terminal's `claude` owns it; this is a live read-only
 *     view of its transcript. The composer is disabled under a footer that
 *     offers to take the conversation over, saying plainly that this cancels
 *     a step in flight when one is. `chatComposerFor` says which the pane is
 *     in; the take-over itself is the parent's.
 *
 * Nothing here talks to the server directly except to list conversations for
 * the menu, to prepare a fork (which only names a new conversation) and to
 * hold a side question; every action that moves the process is the
 * parent's, because it has to be coordinated across panes and devices
 * through the instance list.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { GitFork, History, Loader2, MessagesSquare, MessageSquarePlus, Radio, Terminal as TerminalIcon, X } from 'lucide-react';
import {
  chatComposerFor,
  formatClaudeSessionAge,
  shortSessionId,
  type ClaudeAttachment,
  type ClaudeEffortLevel,
  type ClaudeRenderState,
  type ClaudeSessionSummary,
  type CoderKind,
  type TerminalPaneState,
} from '@runhq/ui';
import { ClaudeCodeViewport } from './ClaudeCodeViewport';
import { useJobAccess } from './remoteBrowser/jobAccess';
import { ClaudeSideQuestionPanel } from './claudeCode/ClaudeSideQuestionPanel';

export interface ClaudeCodePaneProps {
  /** The channel the terminal belongs to. */
  ownerId: string;
  terminalId: string;
  /** The job whose coder this is, when it is one (see ClaudeCodeViewport's `jobId`). */
  jobId?: string;
  /** Which coder is behind the conversation (Claude when unsaid). Codex has no conversation listing and no hand-off to the shell. */
  coder?: CoderKind;
  /** The job's coder switch, offered from the composer. */
  coderSwitch?: { onSwitch: (to: CoderKind) => void };
  attachment: ClaudeAttachment;
  /** The terminal's live state — whether its `claude` still holds the conversation. */
  terminalState: TerminalPaneState;
  /** A switch is in progress. */
  pending: boolean;
  error: string | null;
  onDismissError: () => void;
  /** Mirror only: stop the terminal's claude and continue the conversation here. */
  onTakeOver: () => void;
  /**
   * Process only: the reverse — stop this pane's process and continue the
   * same conversation in the terminal's shell. This moves the conversation,
   * which every viewer shares; it is offered here, named, rather than hung
   * off the job menu's Show terminal, which is one person's and moves only their view.
   */
  onHandToTerminal: () => void;
  /** Replace this pane's conversation with a fresh one. */
  onStartNew: () => void;
  /** Replace this pane's conversation with an existing one. */
  onResume: (claudeSessionId: string) => void;
  /** Reattach the same conversation after its process died, after a sign-in, or with a spawn-time setting changed. */
  onReattach: (claudeSessionId: string | null, settings?: { effort?: ClaudeEffortLevel; model?: string; permissionMode?: string }) => void;
  /** Where the conversation menu's button goes — the terminal pane's control row. Null while that row is not showing. */
  controlsSlot: HTMLElement | null;
}

export const ClaudeCodePane: React.FC<ClaudeCodePaneProps> = ({
  ownerId,
  terminalId,
  jobId,
  coder = 'claude',
  coderSwitch,
  attachment,
  terminalState,
  pending,
  error,
  onDismissError,
  onTakeOver,
  onHandToTerminal,
  onStartNew,
  onResume,
  onReattach,
  controlsSlot,
}) => {
  const [rendered, setRendered] = useState<ClaudeRenderState | null>(null);
  const readOnlyJob = useJobAccess().readOnly;
  const [menuOpen, setMenuOpen] = useState(false);
  const [sessions, setSessions] = useState<ClaudeSessionSummary[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  const claudeSessionId = rendered?.claudeSessionId ?? attachment.claudeSessionId;
  const isMirror = attachment.kind === 'mirror';
  /** The side question open beside the conversation; `n` makes each its own throwaway conversation. */
  const [side, setSide] = useState<{ question: string; n: number } | null>(null);
  const [forkError, setForkError] = useState<string | null>(null);
  const capabilities = !isMirror && coder === 'claude' && rendered?.kind === 'process' ? rendered.capabilities : null;
  const openSide = useCallback((question: string) => setSide((prev) => ({ question, n: (prev?.n ?? 0) + 1 })), []);
  // A side question belongs to the conversation it was asked beside.
  useEffect(() => setSide(null), [attachment.instanceId]);
  /** Fork the whole conversation into a new one, and open it here. */
  const forkConversation = useCallback(async () => {
    setForkError(null);
    const result = await window.server?.claudeCode?.fork(attachment.instanceId);
    if (!result?.success || !result.claudeSessionId) {
      setForkError(result?.error ?? 'Could not fork the conversation');
      return;
    }
    onResume(result.claudeSessionId);
  }, [attachment.instanceId, onResume]);
  /** Open a conversation the chat made (a fork), or a new one. */
  const openConversation = useCallback((id: string | null) => (id ? onResume(id) : onStartNew()), [onResume, onStartNew]);

  const refreshSessions = useCallback(async () => {
    // The listing is Claude's transcript catalog; a Codex thread is named by
    // its id and has no list to pick from here.
    if (coder === 'codex') return;
    setLoadingSessions(true);
    try {
      const res = await window.server?.claudeCode?.listSessions(ownerId);
      setSessions((res?.sessions ?? []) as ClaudeSessionSummary[]);
    } catch {
      // The menu is a convenience; a failed listing leaves it empty, not broken.
    } finally {
      setLoadingSessions(false);
    }
  }, [ownerId, coder]);

  // The title comes from the listing (the CLI's name for the session, or its
  // first prompt); refresh it once the conversation exists on disk.
  useEffect(() => {
    void refreshSessions();
  }, [refreshSessions, claudeSessionId]);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [menuOpen]);

  const current = useMemo(() => sessions.find((s) => s.sessionId === claudeSessionId) ?? null, [sessions, claudeSessionId]);
  // The job's own conversation is named after its task id by the CLI
  // (`--name task:<uuid>`); a person reading the pane wants the meaning, not
  // the uuid — and the uuid is also, verbatim, the coder's first prompt below.
  const title = coder === 'codex'
    ? (claudeSessionId ? `Codex thread ${shortSessionId(claudeSessionId)}` : 'New Codex conversation')
    : current?.isJobConversation
      ? "This job's conversation"
      : (current?.title ?? (claudeSessionId ? `Conversation ${shortSessionId(claudeSessionId)}` : 'New conversation'));
  const composer = chatComposerFor(terminalState, attachment);

  const menu = (
    <div className="relative" ref={menuRef}>
      <button
        type="button"
        onClick={() => {
          setMenuOpen((v) => !v);
          if (!menuOpen) void refreshSessions();
        }}
        disabled={pending}
        className={`flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-slate-100 disabled:opacity-50 ${menuOpen ? 'bg-slate-700 text-slate-100' : ''}`}
        title={`Conversations — showing ${title}`}
        aria-label="Conversations"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
      >
        <History className="w-4 h-4" />
      </button>
      {menuOpen && (
        <div
          role="menu"
          className="absolute right-0 top-full mt-1 z-30 w-80 max-w-[85vw] max-h-80 overflow-y-auto rounded-xl border border-slate-700 bg-slate-800 shadow-xl py-1.5"
        >
          <div className="px-3 pt-0.5 pb-1.5 text-xs text-slate-400 truncate">
            Showing <span className="font-medium text-slate-200">{title}</span>
          </div>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenuOpen(false);
              onStartNew();
            }}
            className="w-full flex items-center gap-2.5 px-3 py-1.5 text-left text-[13px] text-slate-200 hover:bg-slate-700/60"
          >
            <MessageSquarePlus className="w-3.5 h-3.5 text-slate-400" /> New conversation
          </button>
          {capabilities?.branches && (
            <button
              type="button"
              role="menuitem"
              disabled={rendered?.thinking || pending}
              title={rendered?.thinking ? 'Wait for Claude to finish' : 'A copy of this conversation to continue separately; this one stays as it is'}
              onClick={() => {
                setMenuOpen(false);
                void forkConversation();
              }}
              className="w-full flex items-center gap-2.5 px-3 py-1.5 text-left text-[13px] text-slate-200 hover:bg-slate-700/60 disabled:opacity-60 disabled:hover:bg-transparent"
            >
              <GitFork className="w-3.5 h-3.5 text-slate-400" /> Fork this conversation
            </button>
          )}
          {capabilities?.sideQuestions && (
            <button
              type="button"
              role="menuitem"
              title="Ask something without adding it to the conversation (/btw)"
              onClick={() => {
                setMenuOpen(false);
                openSide('');
              }}
              className="w-full flex items-center gap-2.5 px-3 py-1.5 text-left text-[13px] text-slate-200 hover:bg-slate-700/60"
            >
              <MessagesSquare className="w-3.5 h-3.5 text-slate-400" /> Side question
            </button>
          )}
          {!isMirror && coder === 'claude' && (
            // The shell must be free to take the conversation: a running
            // command (or another claude) is what the server refuses with.
            // (A Codex thread moves to the shell by the Run button — the PTY
            // kickoff resumes the job's pinned thread — so nothing is offered here.)
            <button
              type="button"
              role="menuitem"
              disabled={terminalState.isRunning}
              onClick={() => {
                setMenuOpen(false);
                onHandToTerminal();
              }}
              title={terminalState.isRunning ? 'Free the shell first — it is running something else' : 'Stop this chat and resume the same conversation in the terminal'}
              className="w-full flex items-center gap-2.5 px-3 py-1.5 text-left text-[13px] text-slate-200 hover:bg-slate-700/60 disabled:opacity-60 disabled:hover:bg-transparent"
            >
              <TerminalIcon className="w-3.5 h-3.5 text-slate-400" /> Continue in the terminal
            </button>
          )}
          {loadingSessions && sessions.length === 0 && (
            <div className="px-3 py-2 text-xs text-slate-400 flex items-center gap-2">
              <Loader2 className="w-3 h-3 animate-spin" /> Loading…
            </div>
          )}
          {sessions.map((session) => {
            const isCurrent = session.sessionId === claudeSessionId;
            // Held by another chat, or by a terminal's claude — a resume here
            // would only be refused, so the row says who has it instead.
            const heldByChat = !!session.liveInstanceId && session.liveInstanceId !== attachment.instanceId;
            const heldByTerminal = !!session.liveTerminalId && !(isMirror && isCurrent);
            const disabled = isCurrent || heldByChat || heldByTerminal || pending;
            return (
              <button
                key={session.sessionId}
                type="button"
                role="menuitem"
                disabled={disabled}
                onClick={() => {
                  setMenuOpen(false);
                  onResume(session.sessionId);
                }}
                className={`w-full px-3 py-1.5 text-left hover:bg-slate-700/60 disabled:hover:bg-transparent ${isCurrent ? 'bg-slate-700/50' : ''} ${disabled && !isCurrent ? 'opacity-60' : ''}`}
              >
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="truncate text-[13px] text-slate-200 flex-1">{session.title}</span>
                  {isCurrent && <Radio className="w-3 h-3 text-violet-300 shrink-0" />}
                </div>
                <div className="flex items-center gap-1.5 text-xs text-slate-400 min-w-0">
                  <span className="shrink-0">{formatClaudeSessionAge(session.updatedAt)}</span>
                  {session.isJobConversation && <span className="shrink-0">· this job's</span>}
                  {heldByTerminal && <span className="text-amber-300 shrink-0">· in a terminal</span>}
                  {heldByChat && <span className="text-amber-300 shrink-0">· open elsewhere</span>}
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );

  return (
    <div className="h-full flex flex-col bg-slate-900 min-h-0" data-terminal-id={terminalId}>
      {/* The conversation menu moves the conversation (start, resume, hand to the terminal): not for a viewer the job is
          read-only to (remoteBrowser/jobAccess). */}
      {controlsSlot && !readOnlyJob && createPortal(menu, controlsSlot)}
      {(error || forkError) && (
        <div className="flex items-start gap-2 px-3 py-2 text-xs text-rose-300 bg-rose-900/40 border-b border-rose-700/40" role="alert">
          <span className="min-w-0 flex-1">{error ?? forkError}</span>
          <button type="button" onClick={error ? onDismissError : () => setForkError(null)} aria-label="Dismiss" className="text-rose-300 hover:text-rose-200">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      <div className="relative flex-1 min-h-0 [container-type:inline-size]">
        <ClaudeCodeViewport
          key={attachment.instanceId}
          instanceId={attachment.instanceId}
          // The pane, not the process: a job switch unmounts this view and a
          // reattach replaces the instance, and neither should eat a draft.
          draftKey={`${ownerId}:${terminalId}`}
          jobId={jobId}
          isActive
          composer={composer}
          onTakeOver={isMirror ? onTakeOver : undefined}
          switching={pending}
          onRestart={() => onReattach(claudeSessionId)}
          onRestartWith={(settings) => onReattach(claudeSessionId, settings)}
          ownerId={ownerId}
          onTurnComplete={refreshSessions}
          onStateChange={setRendered}
          onSwitchCoder={coderSwitch ? (to) => coderSwitch.onSwitch(to) : undefined}
          // Find goes in the same row as the conversation menu.
          controlsSlot={controlsSlot}
          onOpenConversation={!isMirror && coder === 'claude' && !readOnlyJob ? openConversation : undefined}
          onSideQuestion={!isMirror && coder === 'claude' && !readOnlyJob ? openSide : undefined}
        />
        {side && capabilities?.sideQuestions && (
          <ClaudeSideQuestionPanel
            key={`${attachment.instanceId}:${side.n}`}
            parentInstanceId={attachment.instanceId}
            question={side.question}
            onClose={() => setSide(null)}
          />
        )}
      </div>
    </div>
  );
};

export default ClaudeCodePane;
