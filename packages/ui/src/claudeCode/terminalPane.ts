/**
 * The coder terminal's conversation control — what its one switch offers.
 *
 * The chat is not a tab. It is a view of the job's **coder terminal** — the
 * pane the job's agent does its work in — reached from a single control in
 * that pane's header. Every other terminal in the job is just a shell and
 * gets no control. What the control offers depends on which coder the job
 * runs and what the terminal is doing right now:
 *
 *   - the coder is Claude Code and a `claude` runs here with its conversation
 *     known                                            → **watch** it (a live
 *     read-only mirror; taking over is a further, explicit step)
 *   - Claude Code, but the running `claude` cannot be identified → say so
 *   - Claude Code, shell at a prompt                    → **start** a chat here
 *     (the job's own conversation when nobody holds it, else a fresh one)
 *   - the shell is busy with something else             → nothing offered
 *   - the coder is Codex and a `codex` TUI runs here with its thread known
 *                                                       → **watch** it, exactly
 *     as a `claude`: a read-only mirror of the rollout the TUI writes; taking
 *     it over stops the TUI and continues the thread here
 *   - Codex, but the running `codex` cannot be identified → say so
 *   - Codex, shell at a prompt                          → **start** a chat here
 *     (the job's own thread when it has one, else a fresh one — one
 *     `codex exec` per turn, no TUI)
 *
 * Pure, so the web and native panes share exactly one reading of the state.
 */

import type { ClaudeAttachmentKind } from './reducer';

/** The coders a job can run its agent as. Both have a chat backend: Claude Code as a stream-json process, Codex as one `codex exec` per turn. */
export type CoderKind = 'claude' | 'codex';

/** The job's coder terminal: which pane, which coder. */
export interface CoderTerminal {
  /** The terminal session label the coder runs in — the identity the engine addresses it by. */
  label: string;
  kind: CoderKind;
}

export type TerminalClaudeActivity = 'idle' | 'working' | 'unknown';

/** The Claude-relevant part of a terminal's state, as the server reports it. */
export interface TerminalClaudeSummary {
  claudeSessionId: string;
  name: string | null;
  activity: TerminalClaudeActivity;
}

/** The Codex-relevant part of a terminal's state: the thread a `codex` TUI running here is on. */
export interface TerminalCodexSummary {
  threadId: string;
}

export interface TerminalPaneState {
  isRunning: boolean;
  currentCommand: string | null;
  claude: TerminalClaudeSummary | null;
  claudeUnidentified: boolean;
  codex: TerminalCodexSummary | null;
  codexUnidentified: boolean;
}

/** A chat session bound to this terminal pane. */
export interface ClaudeAttachment {
  instanceId: string;
  /** The conversation id — a `claude` session, or a Codex thread (null until codex names one). */
  claudeSessionId: string | null;
  kind: ClaudeAttachmentKind;
  /** Which coder is behind the session. Absent on an older server's payload: Claude. */
  coder?: CoderKind;
}

export type ChatOffer =
  /** Open a live, read-only mirror of the conversation the terminal's coder is on (a Codex thread id for Codex). */
  | { kind: 'watch'; claudeSessionId: string }
  /** Start a conversation in this pane (the shell is free). */
  | { kind: 'start' }
  /** A coder runs here whose conversation cannot be identified. */
  | { kind: 'unidentified'; coder: CoderKind }
  /** The shell is busy with something else; no chat can be offered. */
  | null;

/** The conversation the terminal's `coder` is on, as the probe reported it — and whether one runs there unidentified. */
function coderInTerminal(state: TerminalPaneState, coder: CoderKind): { conversationId: string | null; unidentified: boolean } {
  return coder === 'codex'
    ? { conversationId: state.codex?.threadId ?? null, unidentified: state.codexUnidentified }
    : { conversationId: state.claude?.claudeSessionId ?? null, unidentified: state.claudeUnidentified };
}

/** What flipping the coder terminal to the Formatted view would do, given the coder and the terminal's state. */
export function chatOfferFor(state: TerminalPaneState, coder: CoderKind): ChatOffer {
  const here = coderInTerminal(state, coder);
  if (here.conversationId) return { kind: 'watch', claudeSessionId: here.conversationId };
  if (here.unidentified) return { kind: 'unidentified', coder };
  if (state.isRunning) return null;
  return { kind: 'start' };
}

const CODER_NAMES: Record<CoderKind, string> = { claude: 'claude', codex: 'codex' };

/** The one line the switch shows for an offer it cannot act on, or null when it can. */
export function chatOfferBlocker(offer: ChatOffer): string | null {
  if (offer === null) return 'Free the shell first — it is running something else';
  switch (offer.kind) {
    case 'unidentified':
      return `Couldn't identify which conversation this ${CODER_NAMES[offer.coder]} is having`;
    default:
      return null;
  }
}

/**
 * The header's activity pill: what to say about the terminal at a glance.
 *
 * `home: 'chat'` is the one reading that does not come from the PTY: the
 * job's claude is a chat-owned process that runs OUTSIDE the terminal, so
 * the shell is idle and empty by construction. Someone looking at the
 * Terminal side must be told the work is on the other side, or the empty
 * shell reads as "nothing is happening". The shared attachment does not say
 * whether that process is still live, so the pill does not claim it is.
 */
export type TerminalPill =
  | { kind: 'coder'; name: CoderKind; working: boolean; home?: 'chat' }
  | { kind: 'process'; name: string }
  | null;

export function terminalPillFor(state: TerminalPaneState, attachment: ClaudeAttachment | null = null): TerminalPill {
  if (state.claude) return { kind: 'coder', name: 'claude', working: state.claude.activity === 'working' };
  if (state.claudeUnidentified) return { kind: 'coder', name: 'claude', working: false };
  // A `codex` TUI runs under its node launcher: the foreground reads `node`.
  if (state.codex || state.codexUnidentified) return { kind: 'coder', name: 'codex', working: false };
  if (attachment?.kind === 'process') return { kind: 'coder', name: attachment.coder ?? 'claude', working: false, home: 'chat' };
  if (state.isRunning && state.currentCommand) return { kind: 'process', name: state.currentCommand };
  return null;
}

/**
 * Who the composer writes to — and whether it can write at all.
 *
 * A pane that owns its process types straight into it. A pane watching a
 * conversation a terminal drives has no process of its own: the chat is a
 * read-only view until the person takes the conversation over, which stops
 * the terminal's `claude` and attaches a process to the same conversation
 * (see server terminalTakeover.ts). Taking over is explicit — one button, one
 * consequence named — so the model and permission chips that appear afterwards
 * are chips for a process this pane really has.
 *
 *   - `process`  the full composer, settings and all.
 *   - `terminal` the mirror: composer disabled, footer offers to take over.
 *     `terminalReleased` is the terminal having already let go (its claude
 *     exited): the same take-over, with nothing to stop and nothing to warn
 *     about.
 *   - `blocked`  neither typing nor taking over is offered: a `claude` runs in
 *     that terminal on some OTHER conversation, or on one we could not
 *     identify. A take-over would stop THAT claude and attach to ITS
 *     conversation, which is not what the person is looking at.
 */
export type ChatComposerMode =
  | { delivery: 'process' }
  | { delivery: 'terminal'; terminalReleased: boolean }
  | {
      delivery: 'blocked';
      /** Which situation, for a host that words it itself: the terminal is on another conversation, or on one we could not identify. */
      cause: 'moved-on' | 'unidentified';
      reason: string;
    };

export function chatComposerFor(state: TerminalPaneState, attachment: ClaudeAttachment): ChatComposerMode {
  if (attachment.kind !== 'mirror') return { delivery: 'process' };
  const coder = attachment.coder ?? 'claude';
  const here = coderInTerminal(state, coder);
  if (here.conversationId && here.conversationId !== attachment.claudeSessionId) {
    return { delivery: 'blocked', cause: 'moved-on', reason: 'This terminal has moved on to another conversation.' };
  }
  if (!here.conversationId && here.unidentified) {
    return {
      delivery: 'blocked',
      cause: 'unidentified',
      reason: `${coder === 'codex' ? 'Codex' : 'Claude'} is running in this terminal, but we couldn't tell which conversation it is having.`,
    };
  }
  return { delivery: 'terminal', terminalReleased: !here.conversationId };
}

/**
 * What the mirror's footer offers, or null when there is no footer (the pane
 * owns its process, or nothing can be offered). The terminal owns the
 * conversation; the only way to type into it from here is to take it over,
 * which stops the terminal's claude — and cancels a turn in flight, which is
 * the one consequence the person must see before pressing.
 *
 * `turnInFlight` is read from the CONVERSATION (`thinking`), not from the
 * terminal's process probe: the probe reports `unknown` whenever the CLI's
 * registry has not been refreshed, and a warning that is only sometimes right
 * is worse than none.
 */
export interface MirrorFooter {
  /** The terminal's claude is gone: the conversation is free to continue here. */
  terminalReleased: boolean;
  /** A turn is running in the terminal right now. */
  turnInFlight: boolean;
}

export function mirrorFooterFor(composer: ChatComposerMode, thinking: boolean): MirrorFooter | null {
  if (composer.delivery !== 'terminal') return null;
  return {
    terminalReleased: composer.terminalReleased,
    turnInFlight: !composer.terminalReleased && thinking,
  };
}

/**
 * Whether the coder pane should open on Chat by itself.
 *
 * The chat exists for people who are not at home in a terminal, so a Claude
 * Code coder pane defaults to it — but only when there is a conversation to
 * show. Landing on a chat that says "couldn't identify" would be a worse
 * first look than the terminal, and starting a *new* conversation on a job
 * whose coder has not launched yet would race the job's own kickoff. So:
 *
 *   - `watch`      the coder's claude is running and identified → mirror it
 *   - `resume-job` the shell is idle and the job's own conversation exists
 *                  and nobody holds it → attach to it
 *   - null         anything else: stay on Terminal until the user chooses
 *                  (or until the coder starts, when this is asked again)
 *
 * This decides only what, if anything, can be opened; `pending` and an
 * existing attachment mean there is nothing to decide.
 */
export type AutoOpenDecision = 'watch' | 'resume-job' | null;

export function autoOpenDecision(args: {
  coder: CoderKind;
  attachment: ClaudeAttachment | null;
  pending: boolean;
  offer: ChatOffer;
  /** The job's own conversation exists and no terminal or chat holds it. */
  jobConversationFree: boolean | null;
}): AutoOpenDecision {
  if (args.attachment || args.pending) return null;
  if (args.offer?.kind === 'watch') return 'watch';
  if (args.coder === 'codex') {
    // A free shell opens the job's own thread — the server resolves which
    // (the one the PTY kickoff would resume), so the pane does not need the
    // conversation list.
    return args.offer?.kind === 'start' ? 'resume-job' : null;
  }
  if (args.offer?.kind === 'start' && args.jobConversationFree === true) return 'resume-job';
  return null;
}

/** The conversation a fresh chat in this pane should open: the job's own when it is idle, else a new one. */
export function defaultConversationFor(
  sessions: Array<{ sessionId: string; isJobConversation?: boolean; liveInstanceId?: string | null; liveTerminalId?: string | null }>,
): string | null {
  const own = sessions.find((s) => s.isJobConversation && !s.liveInstanceId && !s.liveTerminalId);
  return own?.sessionId ?? null;
}

/**
 * Where the job's conversation lives right now. It is read from the attachment (a
 * chat instance bound to the terminal, the same for everyone viewing the job)
 * and the terminal's own report; `terminalState` is null until that report
 * has arrived.
 *
 *   - `chat`      a chat-owned `claude` process runs OUTSIDE the PTY (live or
 *                 exited). The shell behind it is idle and empty by
 *                 construction — a Terminal view here shows nothing.
 *   - `terminal`  a coder TUI (`claude` or `codex`) runs in the PTY and owns the conversation
 *                 (a mirror attachment is a read-only tail of exactly that).
 *                 BOTH views show the work.
 *   - `none`      nothing is running anywhere.
 *   - `unknown`   the terminal has not said yet.
 */
export type ConversationHome = 'chat' | 'terminal' | 'none' | 'unknown';

export function conversationHome(
  attachment: ClaudeAttachment | null | undefined,
  terminalState: TerminalPaneState | null,
): ConversationHome {
  if (attachment?.kind === 'process') return 'chat';
  if (terminalState == null) return 'unknown';
  if (terminalState.claude || terminalState.claudeUnidentified || attachment?.kind === 'mirror') return 'terminal';
  if (terminalState.codex || terminalState.codexUnidentified) return 'terminal';
  return 'none';
}

/**
 * What the coder pane paints. Every job opens on `chat` (Formatted) unless this
 * person asked for the terminal on this job; see useCoderPaneSwitch.
 *
 * `settling` is the honest "not decided yet": opening the chat is not cosmetic
 * — it mirrors or spawns a real coder process — so the pane paints neither view
 * while that attempt is out, and gives up after
 * {@link CODER_PANE_SETTLE_DEADLINE_MS}.
 */
export type CoderPaneViewStatus = 'settling' | 'chat' | 'terminal';

/** How long the pane will show nothing before falling back to the terminal. */
export const CODER_PANE_SETTLE_DEADLINE_MS = 5_000;
