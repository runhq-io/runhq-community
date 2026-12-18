/**
 * useCoderPaneSwitch — which view the job's coder pane shows, Formatted
 * (`chat`) or Terminal, and what the job's [⋯] menu does to it.
 *
 * Every job opens on Formatted. It moves on exactly two things: this person's
 * press on the menu row, and this person's own hand-back (which the host
 * records as `ownChoice`) — both about this job alone, and never because
 * someone else opened or closed a chat.
 *
 * Opening the chat is not cosmetic (it mirrors or spawns a real coder
 * process), so while the answer is not known the pane paints NEITHER view
 * (`settling`), and gives up for the terminal after
 * {@link CODER_PANE_SETTLE_DEADLINE_MS}.
 *
 * The host owns the attachment (server state, the same for everyone viewing
 * the job) and every action that moves a process; this only reports which
 * view to paint and asks the host to open a chat when this person wants one.
 * The pane publishes itself by job (coderPaneControl) for the menu to read.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CODER_PANE_SETTLE_DEADLINE_MS,
  chatOfferBlocker,
  chatOfferFor,
  conversationHome,
  type ChatOffer,
  type ClaudeAttachment,
  type CoderKind,
  type CoderPaneViewStatus,
  type TerminalPaneState,
} from './terminalPane';
import { useCoderPaneControlStore } from './coderPaneControl';
import type { CoderPaneView } from './coderPaneView';

/** What the host brings to the switch of its coder pane. */
export interface CoderPaneSwitchInput<S extends TerminalPaneState = TerminalPaneState> {
  /** Which coder the job runs in this terminal. */
  coder: CoderKind;
  /** The job this pane belongs to — what the header's [⋯] menu finds it by. */
  jobId: string;
  /** This person's explicit choice for this job; without one the pane opens on Formatted. */
  ownChoice: 'chat' | 'terminal' | null;
  /** Where the job was created to run its coder; `undefined` while the job is not loaded. */
  launchMode: 'chat' | 'terminal' | null | undefined;
  /** The chat session bound to this pane, if any — shared by everyone viewing the job. */
  attachment: ClaudeAttachment | null;
  /** A switch of this pane is in progress. */
  pending: boolean;
  /** This person chose a view from the menu — remember it for this job. */
  onViewChosen: (view: 'chat' | 'terminal') => void;
  /** The menu moved the pane's view: bring the pane forward, if another tab is in front of it. */
  onReveal?: () => void;
  /**
   * Open the chat by default, without a press. The returned promise settles
   * when the attempt is over, however it ended: "done, and nothing opened" has
   * to be observable, because the pane paints nothing until it is.
   */
  onAutoOpenChat: (offer: Exclude<ChatOffer, null>, state: S) => Promise<void> | void;
  /** Nothing is attached and the person wants the chat: watch the terminal's conversation, or start one here. */
  onOpenChat: (offer: Exclude<ChatOffer, null>, state: S) => void;
}

export interface CoderPaneSwitch {
  /** The view to paint: `settling` means neither (a quiet placeholder). */
  viewStatus: CoderPaneViewStatus;
  /** The Formatted view is on screen. */
  chatShown: boolean;
  settling: boolean;
  /** What pressing Formatted would do with nothing attached. */
  offer: ChatOffer;
  /** Why Formatted cannot be pressed with nothing attached, or null. */
  blocker: string | null;
  /** Formatted cannot be chosen now. */
  chatDisabled: boolean;
  /** Terminal cannot be chosen now. */
  terminalDisabled: boolean;
  /**
   * Choose Formatted. `remember: false` is the host moving this person there
   * for a reason of its own (text waiting for the composer) — the view moves,
   * but it is not recorded as their choice.
   */
  chooseChat: (options?: { remember?: boolean }) => void;
  /** Choose Terminal: this person's view only — the attachment stays for everyone else. */
  chooseTerminal: () => void;
}

/**
 * @param coderChat  the host's coder-pane facts, or undefined for a pane that
 *                   is not the job's coder terminal (always `terminal`).
 * @param terminalState the terminal's live state.
 * @param stateKnown whether that state has actually arrived (until then the
 *                   conversation's home is `unknown`).
 */
export function useCoderPaneSwitch<S extends TerminalPaneState>(
  coderChat: CoderPaneSwitchInput<S> | undefined,
  terminalState: S,
  stateKnown: boolean,
): CoderPaneSwitch {
  const [heldView, setHeldView] = useState<'chat' | 'terminal' | null>(null);
  // How far the pane's own open-the-chat attempt has got. `settling` — the
  // window in which neither view may be painted — ends when this reaches
  // `settled` (or the deadline below fires).
  const [autoOpen, setAutoOpen] = useState<'idle' | 'asking' | 'settled'>('idle');
  const [settleTimedOut, setSettleTimedOut] = useState(false);
  // A Formatted press with nothing attached asks the host to open one; the
  // pane flips when that lands, because it is this pane's own request — not
  // someone else's attachment appearing.
  const [chatRequest, setChatRequest] = useState<'none' | 'sent' | 'opening'>('none');
  const attachment = coderChat?.attachment ?? null;
  const home = conversationHome(attachment, stateKnown ? terminalState : null);
  const landing: CoderPaneView = coderChat?.ownChoice ?? 'chat';
  // Chat is where this person is, but nothing is attached to show. Nothing is
  // painted while the pane's own attempt to open one is in flight; a job born
  // in chat launches its process outside the PTY, so there the wait is for
  // that process (up to the deadline) rather than for an attempt from here.
  // Once nothing can be opened, the terminal is the only honest surface — a
  // STAND-IN, not a landing: the held view stays `chat`, so a conversation
  // that becomes showable later fills the view this person asked for.
  const chatWithNothingToShow = (): CoderPaneViewStatus => {
    if (settleTimedOut) return 'terminal';
    if (coderChat?.pending || chatRequest !== 'none') return 'settling';
    const waitingForItsProcess = coderChat?.launchMode === 'chat' && home === 'none';
    return autoOpen === 'settled' && !waitingForItsProcess ? 'terminal' : 'settling';
  };
  const view = heldView ?? landing;
  let viewStatus: CoderPaneViewStatus;
  if (!coderChat) viewStatus = 'terminal';
  else if (view === 'chat' && !attachment) viewStatus = chatWithNothingToShow();
  else viewStatus = view;
  // Hold the landing: from here on only this person moves the view.
  useEffect(() => {
    if (coderChat && !heldView) setHeldView(landing);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!coderChat, heldView, landing]);

  // This person's own choice for the job CHANGED under a mounted pane: a press
  // here has already moved the view, so this is their own hand-back landing
  // (the host records it once the conversation is in the shell). The initial
  // value is the landing rule's business, not a move.
  const ownChoice = coderChat?.ownChoice ?? null;
  const ownChoiceSeenRef = useRef(ownChoice);
  useEffect(() => {
    if (ownChoiceSeenRef.current === ownChoice) return;
    ownChoiceSeenRef.current = ownChoice;
    if (ownChoice) setHeldView(ownChoice);
  }, [ownChoice]);
  // The chat this pane asked for has landed — or the attempt ended without one.
  useEffect(() => {
    if (chatRequest === 'none') return;
    if (attachment) {
      setHeldView('chat');
      setChatRequest('none');
    } else if (coderChat?.pending) {
      setChatRequest('opening');
    } else if (chatRequest === 'opening') {
      setChatRequest('none');
    }
  }, [chatRequest, attachment, coderChat?.pending]);

  const chatShown = viewStatus === 'chat';
  const settling = viewStatus === 'settling';
  // What choosing Formatted would do right now. Derived from the terminal's
  // live state so every host reads it identically.
  const offer = coderChat ? chatOfferFor(terminalState, coderChat.coder) : null;
  const blocker = chatOfferBlocker(offer);

  // Open the chat this person is on (or lands on) when nothing is attached to
  // show. Asked once per distinct situation (offer kind + conversation), so a
  // refusal cannot loop — and the outcome is recorded either way, because the
  // pane paints nothing until it knows (see `viewStatus` above). "Nothing to
  // open" is an answer too.
  const wantsChat = view === 'chat';
  const autoAskedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!coderChat || !stateKnown) return;
    if (coderChat.attachment) {
      // Attached (by this pane or by someone else): nothing to open. And a
      // chat that later goes away — the conversation handed back to the
      // shell, say — is a NEW situation for a person who still wants the
      // chat, so the "asked once" guard is reset here rather than left
      // pointing at the situation before the attachment, and so is the
      // outcome of the last attempt.
      autoAskedRef.current = null;
      setAutoOpen('idle');
      return;
    }
    if (coderChat.pending) return;
    if (!wantsChat) return;
    const key = offer ? `${offer.kind}:${offer.kind === 'watch' ? offer.claudeSessionId : 'idle'}` : 'none';
    if (autoAskedRef.current === key) return;
    autoAskedRef.current = key;
    if (!offer || (offer.kind !== 'watch' && offer.kind !== 'start')) {
      setAutoOpen('settled');
      return;
    }
    setAutoOpen('asking');
    void Promise.resolve(coderChat.onAutoOpenChat(offer, terminalState)).then(
      () => setAutoOpen('settled'),
      () => setAutoOpen('settled'),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stateKnown, coderChat?.attachment, coderChat?.pending, wantsChat, offer?.kind, offer?.kind === 'watch' ? offer.claudeSessionId : null, terminalState.isRunning]);

  // Never leave a person looking at nothing. A terminal state or a chat
  // that never arrives has to end in the terminal, not in a permanent wait.
  useEffect(() => {
    if (viewStatus !== 'settling') return;
    const timer = setTimeout(() => setSettleTimedOut(true), CODER_PANE_SETTLE_DEADLINE_MS);
    return () => clearTimeout(timer);
  }, [viewStatus]);

  const pending = !!coderChat?.pending;
  const chatDisabled = !coderChat || settling || pending || (!chatShown && !attachment && blocker !== null);
  const terminalDisabled = !coderChat || settling || pending;

  // Read through a ref so the press handlers stay stable across renders while
  // always acting on what is on screen now.
  const latest = useRef({ coderChat, chatShown, offer, blocker, terminalState });
  latest.current = { coderChat, chatShown, offer, blocker, terminalState };

  const chooseChat = useCallback((options?: { remember?: boolean }) => {
    const { coderChat: cc, chatShown: shown, offer: o, blocker: b, terminalState: ts } = latest.current;
    if (!cc || shown) return;
    if (options?.remember !== false) cc.onViewChosen('chat');
    // A chat already bound to this terminal is shown as-is — opening another
    // would put a second instance on the same conversation. Only an empty
    // pane opens one, and moves over once it has landed.
    if (cc.attachment) {
      setHeldView('chat');
      return;
    }
    if (!o || b !== null) return;
    setChatRequest('sent');
    cc.onOpenChat(o, ts);
  }, []);

  const chooseTerminal = useCallback(() => {
    const { coderChat: cc, chatShown: shown } = latest.current;
    if (!cc || !shown) return;
    // This person's view only. The attachment stays for everyone else looking
    // at the chat; moving the conversation itself into the shell is the chat
    // pane's explicit "Continue in the terminal".
    setChatRequest('none');
    setHeldView('terminal');
    cc.onViewChosen('terminal');
  }, []);

  // The header's [⋯] menu reaches the pane through this.
  const show = useCallback((target: CoderPaneView) => {
    latest.current.coderChat?.onReveal?.();
    if (target === 'chat') chooseChat();
    else chooseTerminal();
  }, [chooseChat, chooseTerminal]);
  const jobId = coderChat?.jobId;
  const { publish, withdraw } = useCoderPaneControlStore.getState();
  useEffect(() => {
    if (jobId) publish(jobId, { view: viewStatus, chatDisabled, terminalDisabled, blocker, show });
  }, [jobId, viewStatus, chatDisabled, terminalDisabled, blocker, show, publish]);
  useEffect(() => {
    if (!jobId) return;
    return () => withdraw(jobId, show);
  }, [jobId, show, withdraw]);

  return { viewStatus, chatShown, settling, offer, blocker, chatDisabled, terminalDisabled, chooseChat, chooseTerminal };
}
