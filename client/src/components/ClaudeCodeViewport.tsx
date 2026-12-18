/**
 * ClaudeCodeViewport — GUI chat surface for one Claude Code conversation.
 *
 * Consumes the structured event stream from `window.server.claudeCode` and
 * renders it natively: markdown assistant text, collapsible tool cards, and an
 * input pinned to the bottom. It is the chat *view* of a terminal pane — same
 * conversation as the terminal, different rendering — so it draws no header
 * of its own: the pane's header is above it.
 *
 * The composer writes to the process this pane owns. When a terminal's
 * `claude` owns the conversation instead (a mirror), there is no process here
 * to write to: the chat is read-only, and a footer offers to take the
 * conversation over — explicitly, because doing so stops the terminal's claude
 * and cancels a step in flight. `composer` says which of these the pane is in
 * (see `chatComposerFor`); the model/mode chips belong to a process and appear
 * once the pane has one.
 *
 * ## Where the history comes from
 *
 * A resumed conversation does not replay itself: `claude --resume <id>` emits
 * only the new turn. The server therefore seeds the conversation so far into
 * the session's replay buffer before the process starts (closed by a
 * `runhq:history` marker), so this component has **one** ordered stream to
 * render — history then live — and never has to merge two sources that overlap.
 *
 * Events streamed while the connect round-trip is in flight are buffered and
 * flushed on top of the replayed state, so nothing is dropped in the gap.
 *
 * NOTE: token-level syntax highlighting (Shiki) is a documented follow-up — it
 * needs a new client dependency (and therefore an image rebuild), so this ships
 * clean CSS-styled code blocks via react-markdown.
 */
import React, { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle, ArrowDown, ArrowUp, Bot, Check, ChevronDown, FileText, ImageIcon, Loader2, Lock, Paperclip, Plus, RotateCw, Search, ShieldAlert, ShieldCheck, Square, TerminalSquare, User, X,
} from 'lucide-react';
import { useJobAccess } from './remoteBrowser/jobAccess';
import { CODER_KIND_LABEL, CODEX_SANDBOX_MODES, codexSandboxOption } from '@runhq/server-protocol';
import {
  attachClaudeReplay,
  initialClaudeState,
  formatClaudeElapsed,
  CLAUDE_PERMISSION_MODES,
  CLAUDE_EFFORT_LEVELS,
  permissionModeOption,
  isDangerousPermissionMode,
  modelDisplayName,
  isCurrentModel,
  effortLabel,
  type ClaudeEffortLevel,
  type ClaudeRenderState,
  type ClaudeBackgroundTask,
  type ClaudeTurn,
  type ClaudeImageBlock,
  type ClaudeEarlierHistory,
  isSignInCommand,
  isSignOutCommand,
  CLAUDE_CHAT_COMMANDS,
  CODEX_CHAT_COMMANDS,
  localComposerCommands,
  mirrorFooterFor,
  claudeQuestionCard,
  promptHistoryOf,
  queuedTurnUuid,
  recallQueued,
  sideQuestionOf,
  SIDE_QUESTION_COMMAND,
  type ClaudeApprovalDecision,
  waitingBackgroundTasks,
  type ClaudeRewindRestore,
  messageIndexOf,
  messageRailOf,
  activeMessageIndex,
  type ClaudeRailMark,
  type ConversationOutlineEntry,
  type ChatComposerMode,
  type ClaudeReplaySource,
  useJobReplyStore,
  groupReplies,
  messageTime,
  messageCopyText,
  claudeTodoList,
  isSuggestionSwipe,
  type SwipePoint,
  useServerStatusStore,
} from '@runhq/ui';
import { ComposerMenu } from './ClaudeComposerMenu';
import { ClaudeQuestionBlock } from './ClaudeQuestionBlock';
import { ClaudeLoginPanel } from './ClaudeLoginPanel';
import { ClaudeUsageLimitCard } from './ClaudeUsageLimitCard';
import { PoolCapacityCard } from './PoolCapacityCard';
import { CreditFixButton } from './billing/CreditFixButton';
import { creditRefusalFromText } from '../lib/outOfCredit';
import { purchasesInApp, withoutPurchaseWording } from '@runhq/ui/platform/purchases';
import { TeamBrowserTurnOnCard } from './remoteBrowser/TeamBrowserTurnOnCard';
import { CodexLoginPanel } from './CodexLoginPanel';
import { ClaudeImageLightbox, ClaudeImageStrip } from './ClaudeChatImage';
import { ClaudeTurnBlocks } from './claudeCode/ClaudeTurnBlocks';
import { ClaudeMessageRail } from './claudeCode/ClaudeMessageRail';
import { ClaudeBackgroundWork } from './claudeCode/ClaudeBackgroundWork';
import { ClaudeTaskOutputPanel } from './claudeCode/ClaudeTaskOutputPanel';
import { ClaudeAgentPanel } from './claudeCode/ClaudeAgentPanel';
import { ClaudeTodoChecklist } from './claudeCode/ClaudeTodoChecklist';
import { ClaudeGoalIndicator } from './claudeCode/ClaudeGoalIndicator';
import { ClaudeApprovalCard } from './claudeCode/ClaudeApprovalCard';
import { JobAgentApprovals } from './agentApprovals/AgentApprovalsInbox';
import { ClaudeMessageActions } from './claudeCode/ClaudeMessageActions';
import { ClaudeMessageFooter } from './claudeCode/ClaudeMessageFooter';
import { ClaudeRewindDialog } from './claudeCode/ClaudeRewindDialog';
import { useChatFind } from './claudeCode/useChatFind';
import { TerminalSearchBar } from './TerminalSearchBar';
import { describeMatches, isFindShortcut, isMacPlatform, isValidSearchQuery } from './terminalSearch';
import { prepareImageAttachment } from '../lib/claudeImageAttachment';
import { useAutoGrowTextarea } from '../hooks/useAutoGrowTextarea';
import { useComposerDraft, useDraft, type DraftKind } from '../hooks/useComposerDraft';
import { useFieldDictation } from '../hooks/useDictation';
import { DictateButton } from './DictateButton';
import { usePromptHistory } from '../hooks/usePromptHistory';
import { useComposerCompletion } from '../hooks/useComposerCompletion';
import { ComposerCompletionMenu } from './chat/ComposerCompletionMenu';
import { PromptHistorySearch, usePromptHistorySearch } from './chat/PromptHistorySearch';
import { caretOnFirstRow } from '../lib/textareaCaretRow';
import { useSoftKeyboard } from '../hooks/useSoftKeyboard';
import { useJobPromptFocusStore } from '../stores/jobPromptFocusStore';
import { CHAT_MESSAGE_TYPE, CHAT_PROSE_TYPE, chatProseComponents } from './chat/chatProse';
import { ChatMarkdown } from './chat/ChatMarkdown';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from './users/crmControls';

/**
 * The pane is a CSS container: the layout below answers to the pane's own
 * width, not the window's, because the same conversation is drawn in a split
 * pane on a desktop and edge to edge on a phone, and a window breakpoint tells
 * those two apart wrongly in both directions.
 */
const PANE = '[container-type:inline-size]';
/**
 * The conversation's content column. Every row — a message, an activity line,
 * the working indicator, the composer — starts at the same left edge: the
 * gutter plus, on a wide pane, the avatar column, so the prose and the input
 * read as one surface rather than a list above a differently sized box.
 *
 * The avatar column exists only from 40rem of pane width (the `@container`
 * variant on the three constants below — Tailwind's scanner needs the
 * literal, so it is spelled out each time rather than composed). On a
 * phone it cost 34px of a ~400px line for a 24px circle, and — because the
 * composer is indented to the same edge — pushed everything the user reads
 * and types off centre: 46px of inset on the left against 12px on the right.
 * Narrower than that, the person's turns are still told apart by their solid
 * panel; the model's are the prose.
 */
const GUTTER = 'px-3 [@container(min-width:40rem)]:px-5';
/** Avatar (w-6 = 24px) + its gap (gap-2.5 = 10px), wide panes only. */
const TEXT_INDENT = '[@container(min-width:40rem)]:pl-[34px]';
/** The avatar column itself — see `TEXT_INDENT`. */
const AVATAR_COLUMN = 'hidden [@container(min-width:40rem)]:block shrink-0 w-6';
interface ConversationMessageProps {
  /** The turns drawn as one message (see `groupReplies`). */
  turns: ClaudeTurn[];
  /** Queued, not in the conversation yet. */
  muted: boolean;
  caption?: string;
  /** Rewind / fork are offered on the person's messages. */
  branchable: boolean;
  openAsks: readonly string[];
  answering: boolean;
  readOnly: boolean;
  /** Where the person's messages register for the jump rail. */
  userTurnEls: React.MutableRefObject<Map<string, HTMLElement>>;
  onImageLoad: () => void;
  onOpenImage: (image: ClaudeImageBlock) => void;
  onAnswer: (toolUseId: string, answer: { answers?: Record<string, string[]>; dismiss?: boolean }) => Promise<void>;
  onRewind: (turn: ClaudeTurn) => void;
  /** Absent while a fork is not possible. */
  onFork?: (turn: ClaudeTurn) => Promise<void>;
  forkUnavailable?: string;
  /** The ⋯ menu opened or closed: the conversation holds still while one is open (see stickToBottom). */
  onMessageMenuOpenChange: (open: boolean) => void;
}

/**
 * One message of the conversation. Memoized, and every prop is stable while
 * the person types: the composer's text lives in the viewport, so without
 * this each keystroke drew every message again, a cost that grew with the
 * conversation until typing lagged behind the keys in a long job.
 */
const ConversationMessage = React.memo(function ConversationMessage({
  turns, muted, caption, branchable, openAsks, answering, readOnly, userTurnEls,
  onImageLoad, onOpenImage, onAnswer, onRewind, onFork, forkUnavailable, onMessageMenuOpenChange,
}: ConversationMessageProps) {
  const first = turns[0];
  const isUser = first.role === 'user';
  // Rewind / fork name the message by the uuid the CLI filed it under.
  const branchPoint = isUser && !muted && branchable && first.uuid ? first : null;
  const footer = useMemo(() => {
    if (muted) return null;
    const at = messageTime(turns);
    const text = messageCopyText(turns);
    return at === undefined && !text ? null : { at, text };
  }, [muted, turns]);
  return (
    <div
      // A message in the conversation is a place the jump rail can go; one
      // still queued is not in the conversation yet.
      ref={isUser && !muted ? (node) => {
        if (node) userTurnEls.current.set(first.id, node);
        else userTurnEls.current.delete(first.id);
      } : undefined}
      data-message-row
      className="group flex gap-2.5"
    >
      <div className={AVATAR_COLUMN}>
        {isUser
          ? <div className="w-6 h-6 rounded-full bg-slate-700 flex items-center justify-center"><User className="w-3.5 h-3.5 text-slate-300" /></div>
          : <div className="w-6 h-6 rounded-full bg-violet-900/60 flex items-center justify-center"><Bot className="w-3.5 h-3.5 text-violet-300" /></div>}
      </div>
      <div className="min-w-0 flex-1 flex flex-col">
      <div
        // `gap`, not `space-y`, so a block's own margin (a tool line pulling
        // up to the one before it) is not out-specified by the column.
        className={`min-w-0 flex flex-col gap-2 ${isUser ? CHAT_MESSAGE_TYPE : CHAT_PROSE_TYPE} break-words ${muted ? 'text-slate-400' : isUser ? 'text-slate-100' : 'text-slate-200'} ${
          // The person's words are messages; Claude's are prose. A solid panel
          // is the one thing that tells them apart beyond the avatar.
          isUser ? 'rounded-xl bg-slate-800 px-4 py-3 ring-1 ring-inset ring-slate-700' : ''
        }`}
      >
        {/* The turns' pictures, prose and tool lines — the renderer a chat
            room's trace shares (claudeCode/ClaudeTurnBlocks). Reasoning is
            not shown here: the terminal shows it only as a transient
            spinner, the working indicator below does that job, and a
            permanently folded "Thinking" row would be an expander with
            nothing a reader here wants behind it. */}
        {turns.map((turn) => (
          <ClaudeTurnBlocks
            key={turn.id}
            turn={turn}
            onImageLoad={onImageLoad}
            onOpenImage={onOpenImage}
            renderTool={(tool, i) => {
              // The question tool is the one call a reader can act on, so it
              // is the one that is not a quiet line — while it is open. Once
              // settled it collapses back into that register itself.
              const question = claudeQuestionCard(tool, openAsks.includes(tool.id));
              if (!question) return null;
              return (
                <ClaudeQuestionBlock
                  key={tool.id || i}
                  card={question}
                  busy={answering}
                  // Answering is instructing: another member's browser job shows its question, never takes an answer.
                  readOnly={readOnly}
                  onAnswer={(answers) => void onAnswer(tool.id, { answers })}
                  onSkip={() => void onAnswer(tool.id, { dismiss: true })}
                />
              );
            }}
          />
        ))}
        {caption && <div className="text-[12px] text-slate-400 italic">{caption}</div>}
      </div>
      {/* A queued message is not in the conversation yet: no time, no Copy.
          The footer (h-6) hangs into the list's `space-y-5` gap below the
          row, so it adds 8px between messages, not its whole height. */}
      {footer && (
        <div className="mt-1 -mb-5">
          <ClaudeMessageFooter at={footer.at} text={footer.text} />
        </div>
      )}
      </div>
      {branchPoint && (
        <div className="shrink-0 pt-2">
          <ClaudeMessageActions
            onRewind={() => onRewind(branchPoint)}
            onFork={onFork ? () => void onFork(branchPoint) : undefined}
            forkUnavailable={forkUnavailable}
            onOpenChange={onMessageMenuOpenChange}
          />
        </div>
      )}
    </div>
  );
});

/**
 * The composer's control row fits the PANE, never the viewport: a phone and
 * a half-width desktop pane are the same problem. One row holds Attach, the
 * permission-mode chip, the coder chip, the model chip, Dictate and Send.
 * The buttons keep their size; the chips are what adapts, in two steps:
 *
 *  - Below 25rem the coder chip shows the coder's short name ("Claude"
 *    for Claude Code). At 360px (the most common Android width) the row has
 *    322px and the three chips with their full labels and the buttons want
 *    355px; the short name gives back the difference. The chip stays at
 *    every width because it is the job's ONLY coder switch — the job
 *    header's ⋯ menu no longer repeats it.
 *  - Below 40rem — the avatar column's threshold, and the width the row
 *    used to read off the viewport — the mode chip shows its short label
 *    and the model chip drops the effort.
 *
 * And a net under both: the model chip — the one label of any length —
 * yields width (it truncates) when it still overruns the row. It is the
 * only chip that does: 25rem leaves room for the widest mode and coder
 * labels beside a model chip at its floor, and one yielding chip means one
 * ellipsis, on the longest label. See `ComposerMenu`'s `yields`.
 */
const CODER_LONG = 'hidden [@container(min-width:25rem)]:inline';
const CODER_SHORT = '[@container(min-width:25rem)]:hidden';
const WIDE_ROW_ONLY = 'hidden [@container(min-width:40rem)]:inline';
const NARROW_ROW_ONLY = '[@container(min-width:40rem)]:hidden';
/**
 * The reading column. Messages and the composer share it, centred in the
 * pane: at the reply's 15px serif (see `CHAT_PROSE_TYPE`) 44rem leaves a
 * paragraph line of ~95 characters beside the avatar column — wide enough
 * for a table or a command, narrow enough that a paragraph is still read
 * line by line rather than scanned. On a narrow pane it is simply the pane.
 */
const COLUMN = 'mx-auto w-full max-w-[44rem]';

/** Nothing known before what is drawn — a conversation not yet read, or read to its start. */
/**
 * Does this key open the chat's find bar? The terminal's shortcut
 * (Ctrl+Shift+F, ⌘F on a Mac) — and, off a Mac, plain Ctrl+F: the chat is
 * text, not a shell that owns the chord, and Ctrl+F is where a reader's hand
 * goes. On a Mac Ctrl+F stays the text fields' move-forward.
 */
function isChatFindShortcut(e: KeyboardEvent): boolean {
  const mac = isMacPlatform();
  if (isFindShortcut(e, mac)) return true;
  return !mac && e.type === 'keydown' && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === 'f';
}

/** The Find button — the pane control row's icon button (TerminalViewport). */
const FIND_BUTTON =
  'flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-slate-100';

const NO_EARLIER_HISTORY: ClaudeEarlierHistory = { pending: false, error: null, older: false };
/** How near the top a reader is when the conversation before what is drawn is read. */
const LOAD_OLDER_WITHIN_PX = 400;

/**
 * Which account panel a composer input is asking for — or null when it is an
 * ordinary message. One decision, so the typed command and the hint row that
 * suggests it can never disagree about what a word means.
 */
function accountCommand(text: string): 'switch' | 'signout' | null {
  if (isSignInCommand(text)) return 'switch';
  if (isSignOutCommand(text)) return 'signout';
  return null;
}

export interface ClaudeCodeViewportProps {
  /** The RunHQ instance holding the live `claude` process (or the mirror). */
  instanceId: string;
  isActive: boolean;
  /**
   * Whether this pane owns the process it would write to, or is watching a
   * conversation a terminal drives. Defaults to this pane's own process.
   */
  composer?: ChatComposerMode;
  /** Mirror only: stop the terminal's claude and continue the conversation here. */
  onTakeOver?: () => void;
  /** A take-over (or any other switch of this pane) is in flight. */
  switching?: boolean;
  /** Reattach after the process died (or after a sign-in) — resume the same conversation in a fresh one. */
  onRestart?: () => void;
  /**
   * A turn finished (the CLI emitted its `result`). The conversation's
   * transcript file only exists after the first turn, so this is when a
   * listing of conversations can first show this one.
   */
  onTurnComplete?: () => void;
  /** The rendered state, after every change — for a pane header that names the conversation. */
  onStateChange?: (state: ClaudeRenderState) => void;
  /** The channel — where an attached file is stored so the model can read it. */
  ownerId?: string;
  /**
   * Re-attach this conversation with a spawn-time setting changed. Effort is
   * the one setting the CLI cannot change live, so the pane restarts the
   * process (the conversation is kept) and says so.
   */
  onRestartWith?: (settings: { effort?: ClaudeEffortLevel; model?: string; permissionMode?: string }) => void;
  /**
   * Switch the job to the other coder — offered as a chip in the composer's
   * control row, where a model picker sits in a chat input. Absent where the
   * conversation has no job to switch.
   */
  onSwitchCoder?: (to: 'claude' | 'codex') => void;
  /**
   * What the composer's unsent text is kept under while this view is not on
   * screen — the pane the conversation is in, so switching jobs (which
   * unmounts this view) or a new process for the same pane gives it back.
   * Defaults to the instance.
   */
  draftKey?: string;
  /**
   * The job this conversation is the coder of, when it is one: text handed to
   * the job from elsewhere (`?reply=`, stores/jobReplyStore) arrives in this
   * composer.
   */
  jobId?: string;
  /**
   * Where the conversation is read from, when not a live session: an ended
   * job's transcript (`jobTranscriptSource`). Default: the live session
   * `instanceId` names, through `window.server.claudeCode`. Must be stable
   * across renders — a new one re-reads the conversation.
   */
  source?: ClaudeReplaySource;
  /**
   * In place of the composer: a conversation that cannot be written to from
   * here (an ended job's past) says what it is and what can be done instead.
   */
  footer?: React.ReactNode;
  /**
   * The pane's control row, where the Find button goes beside the pane's own
   * controls. Without one the button floats at the conversation's top right.
   */
  controlsSlot?: HTMLElement | null;
  /**
   * Open another conversation in this pane: a fork just made from this one
   * (its id), or a new one (null — a fork from the first message has nothing
   * before it). Absent: forking is not offered.
   */
  onOpenConversation?: (claudeSessionId: string | null) => void;
  /** `/btw <question>`: ask it on the side (see ClaudeSideQuestionPanel). Absent: `/btw` is sent as typed. */
  onSideQuestion?: (question: string) => void;
}

/**
 * An image the composer will send as a content block, or a file it uploaded and
 * will mention by path.
 */
type Attachment =
  | { kind: 'image'; name: string; mediaType: string; data: string }
  | { kind: 'file'; name: string; path: string };

function isAttachment(x: unknown): x is Attachment {
  if (typeof x !== 'object' || x === null) return false;
  const a = x as Record<string, unknown>;
  if (typeof a.name !== 'string') return false;
  if (a.kind === 'image') return typeof a.mediaType === 'string' && typeof a.data === 'string';
  if (a.kind === 'file') return typeof a.path === 'string';
  return false;
}

/**
 * What is attached to the unsent message is part of the draft, kept beside its
 * text: leaving the job and coming back finds both, and a send clears both.
 */
const ATTACHMENTS_DRAFT: DraftKind<Attachment[]> = {
  prefix: 'runhq:composerAttachments:',
  empty: [],
  isEmpty: (list) => list.length === 0,
  encode: (list) => JSON.stringify(list),
  decode: (raw) => {
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) && parsed.every(isAttachment) ? parsed : null;
    } catch {
      return null;
    }
  },
  // Pictures are file contents: IndexedDB, not sessionStorage's shared quota.
  persist: 'files',
};

/** The pane owns its process: everything the composer offers is available. */
const PROCESS_COMPOSER: ChatComposerMode = { delivery: 'process' };

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;

/**
 * How often, at most, typing in the composer is reported to the server. The
 * first key of a burst is what flips the job's icon; the rest of the burst
 * adds nothing a monitor polling every few seconds could see.
 */
const TYPING_SIGNAL_INTERVAL_MS = 1000;

/**
 * The name a sent message travels under (a v4 UUID): the server delivers a
 * name once however often a lost answer makes us ask, and the conversation
 * carries it as the message's uuid. `randomUUID` is secure-context only.
 */
function newMessageId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Whether the conversation holds the message sent under `messageId` — sent, or queued for the coder. */
function holdsMessage(state: ClaudeRenderState, messageId: string): boolean {
  const named = (turn: ClaudeTurn) => turn.role === 'user' && queuedTurnUuid(turn) === messageId;
  return state.turns.some(named) || state.queued.some(named);
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('Could not read file'));
    reader.readAsDataURL(file);
  });
}

export const ClaudeCodeViewport: React.FC<ClaudeCodeViewportProps> = ({
  instanceId,
  composer = PROCESS_COMPOSER,
  onTakeOver,
  switching = false,
  onRestart,
  onTurnComplete,
  onStateChange,
  ownerId,
  onRestartWith,
  onSwitchCoder,
  draftKey,
  jobId,
  source,
  footer: replacedComposer,
  controlsSlot,
  onOpenConversation,
  onSideQuestion,
}) => {
  const [state, setState] = useState<ClaudeRenderState>(initialClaudeState);
  /** The conversation as last rendered, for a send to look itself up in after an await. */
  const stateRef = useRef(state);
  stateRef.current = state;
  // How the coder behind this conversation is named — Claude Code or Codex.
  const coderLabel = CODER_KIND_LABEL[state.coder];
  /** What the terminal's TUI is called in a sentence about it. */
  const terminalCoderName = state.coder === 'codex' ? 'Codex' : 'Claude';
  const [connected, setConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  const [input, setInput] = useComposerDraft(draftKey ?? instanceId);
  const [sending, setSending] = useState(false);
  const [attachments, setAttachments] = useDraft(ATTACHMENTS_DRAFT, draftKey ?? instanceId);
  const [attachError, setAttachError] = useState<string | null>(null);
  /** The picture currently expanded — from a turn or from the composer. */
  const [lightbox, setLightbox] = useState<{ mediaType: string; data: string | null; caption: string | null } | null>(null);
  /** Opens a message's picture in the lightbox (stable, so message rows stay memoized). */
  const openImage = useCallback((image: ClaudeImageBlock) => setLightbox({ mediaType: image.mediaType, data: image.data, caption: null }), []);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  // Bypass is armed in two steps; the first opens this confirmation.
  const [confirmBypass, setConfirmBypass] = useState(false);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const access = useJobAccess();
  useAutoGrowTextarea(composerRef, input);
  // Typing here is the person at work on this job — the signal a terminal
  // coder sends from every keystroke (xterm.onKey → terminal:user_input),
  // sent from the composer for a chat coder, so the job shows as working on
  // the chat from the first key rather than only once the message is sent.
  // Leading-edge throttled per conversation: the first key goes at once.
  const typingSignalRef = useRef<{ instanceId: string; at: number } | null>(null);
  const signalTyping = useCallback(() => {
    const now = Date.now();
    const last = typingSignalRef.current;
    if (last && last.instanceId === instanceId && now - last.at < TYPING_SIGNAL_INTERVAL_MS) return;
    typingSignalRef.current = { instanceId, at: now };
    window.server?.claudeCode?.signalUserInput?.(instanceId);
  }, [instanceId]);

  // On a touchscreen Enter is the on-screen keyboard's newline key; the
  // send button is how a message goes. See useSoftKeyboard.
  const softKeyboard = useSoftKeyboard();
  // Spoken words are the person at work here as much as typed ones, so they
  // carry the same signal. They are heard by this chat's own coder's speech
  // engine — Claude Code's voice in a Claude chat, Codex's in a Codex one.
  const dictation = useFieldDictation({ value: input, onChange: setInput, onTranscript: signalTyping, fieldRef: composerRef, engine: state.coder });
  const abortDictation = dictation.abort;
  const finishDictation = dictation.finish;
  // Someone speaking into the composer is words on their way, like typed ones.
  const dictating = dictation.listening;

  const scrollRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  // Find in the conversation (Ctrl+F / ⌘F, or the Find button). Searched
  // again whenever what is drawn changes; see useChatFind.
  const find = useChatFind(scrollRef, state);
  const onFindKey = useCallback((e: React.KeyboardEvent) => {
    if (!isChatFindShortcut(e.nativeEvent)) return;
    e.preventDefault();
    e.stopPropagation();
    find.openFind();
  }, [find.openFind]);
  // Read through a ref so a new callback identity does not re-run the attach
  // effect below (which would disconnect and replay the whole conversation).
  const onTurnCompleteRef = useRef(onTurnComplete);
  useEffect(() => {
    onTurnCompleteRef.current = onTurnComplete;
  }, [onTurnComplete]);
  const onStateChangeRef = useRef(onStateChange);
  useEffect(() => {
    onStateChangeRef.current = onStateChange;
  }, [onStateChange]);
  useEffect(() => {
    onStateChangeRef.current?.(state);
  }, [state]);

  // Which read of the replay this is. The replay is the whole conversation
  // (history + everything since the process started) and the live stream only
  // what follows it, so a read is owed again whenever the stream may have had
  // a hole: the socket came back (events broadcast while it was down reached
  // nobody), or the read itself failed — a pane opened in a reconnect's gap
  // has no socket to ask, and until it asks again it has nothing to show.
  const [attachRead, setAttachRead] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(
    () => window.server?.connection?.onConnected?.(() => setAttachRead((n) => n + 1)),
    [],
  );
  const retryLoad = useCallback(() => setAttachRead((n) => n + 1), []);
  // The instance whose conversation is on screen. A re-read of the SAME one
  // keeps it there until the replay replaces it — a reconnect must not blank
  // a conversation the person is reading; a different instance starts empty.
  const shownInstanceRef = useRef<string | null>(null);

  // Where the history above the first page stands (see attachClaudeReplay).
  const [earlierHistory, setEarlierHistory] = useState<ClaudeEarlierHistory>(NO_EARLIER_HISTORY);
  const retryEarlierRef = useRef<() => void>(() => {});
  const loadOlderRef = useRef<() => void>(() => {});
  const loadThroughRef = useRef<(offset: number) => Promise<boolean>>(async () => false);
  /** The person's messages from before what is drawn (see attachClaudeReplay's outline), for the jump rail. */
  const [outline, setOutline] = useState<ConversationOutlineEntry[]>([]);
  /** A rail pick still being read in: its place in the rail (which keeps its length as pages arrive) and the turn it will be. */
  const pendingJumpRef = useRef<{ index: number; turnId: string | null } | null>(null);
  /** The conversation goes back further than is drawn, and nothing is reading it yet: reaching the top reads it. */
  const olderOnRequestRef = useRef(false);
  olderOnRequestRef.current = earlierHistory.older && !earlierHistory.pending && !earlierHistory.error;
  /**
   * The instance whose replay has been DRAWN here. A read of anything else
   * starts from nothing on screen and is paged; a re-read of this one (a
   * reconnect, Retry) is read whole so it cannot pull the reader's place out
   * from under them. Set on the replay landing, not on the attempt: a first
   * read that failed has drawn nothing, and its retry is still a first read.
   */
  const drawnInstanceRef = useRef<string | null>(null);
  /**
   * Earlier history is on its way to the screen (in a transition). Until it
   * commits, live events join that transition: drawn urgently, they would
   * carry the history with them (the state they hold already includes it)
   * and defeat the low priority it was given.
   */
  const prependingRef = useRef(false);
  /**
   * The message the reader is looking at, and its offset from the top of the
   * scroller, from before earlier history went in above it — what keeps
   * their place (see the layout effect below).
   */
  const readingAnchorRef = useRef<{ el: Element; offset: number } | null>(null);
  const captureReadingAnchor = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const top = scroller.getBoundingClientRect().top;
    const rows = scroller.querySelectorAll('[data-message-row]');
    for (const el of rows) {
      const rect = el.getBoundingClientRect();
      if (rect.bottom > top) {
        readingAnchorRef.current = { el, offset: rect.top - top };
        return;
      }
    }
    readingAnchorRef.current = null;
  }, []);

  // Attach: subscribe FIRST so nothing streamed during the connect round-trip
  // is lost, then fold in the replay buffer (conversation history + everything
  // since this process started), then flush what arrived in between.
  //
  // A conversation newly opened here is read newest page first: its last
  // exchange is what the person came to read, and a long job's whole replay
  // (megabytes) took seconds to arrive and draw. The pages before it follow
  // in the background. A re-read of the conversation already on screen reads
  // it whole — it replaces what the person may be scrolled into, and a tail
  // alone would pull that out from under them.
  useEffect(() => {
    if (shownInstanceRef.current !== instanceId) {
      shownInstanceRef.current = instanceId;
      // A different conversation: nothing of it is drawn, so its first read
      // is paged. Only a re-read of THIS instance (a reconnect, Retry) keeps
      // what the replay already drew, and is read whole.
      drawnInstanceRef.current = null;
      setState(initialClaudeState);
      // A re-read of the same conversation keeps the rail's outline until the
      // read sends its own (see attachClaudeReplay's onOutline).
      setOutline([]);
      setLoading(true);
    }
    setConnected(false);
    setLoadError(null);
    setEarlierHistory(NO_EARLIER_HISTORY);
    pendingJumpRef.current = null;
    prependingRef.current = false;
    readingAnchorRef.current = null;

    const cc = source ?? window.server?.claudeCode;
    if (!cc) return;

    const attachment = attachClaudeReplay(cc, instanceId, {
      onState: (next, cause) => {
        if (cause === 'earlier' || (cause === 'live' && prependingRef.current)) {
          // History arriving above the conversation is not what the person is
          // waiting on: drawn at low priority so typing and scrolling stay
          // responsive while a long one fills in.
          if (!prependingRef.current) {
            prependingRef.current = true;
            captureReadingAnchor();
          }
          startTransition(() => setState(next));
          return;
        }
        setState(next);
        if (cause === 'replay') {
          drawnInstanceRef.current = instanceId;
          setConnected(true);
          setLoading(false);
        }
      },
      onError: (message) => {
        setLoadError(message);
        setLoading(false);
      },
      onLiveEvent: (event) => {
        if (event.type === 'result') onTurnCompleteRef.current?.();
      },
      // That there IS earlier history is drawn with the first page (it
      // replaces the "trimmed" notice). Everything after rides in the same
      // low-priority lane as the history it reports on, so the "loading
      // earlier" row goes when the messages it stood for appear.
      onEarlier: (history) => {
        if (history.pending && !history.error) setEarlierHistory(history);
        else startTransition(() => setEarlierHistory(history));
      },
      // In the same low-priority lane as the history that shrinks it, so an
      // entry leaves the outline in the commit that draws its message.
      onOutline: (entries) => startTransition(() => setOutline(entries)),
    }, { paged: drawnInstanceRef.current !== instanceId });
    retryEarlierRef.current = attachment.retryEarlier;
    loadOlderRef.current = attachment.loadOlder;
    loadThroughRef.current = attachment.loadThrough;

    return () => {
      attachment.detach();
      // A read source has no session to leave.
      if (!source) window.server?.claudeCode?.disconnect(instanceId);
    };
  }, [instanceId, attachRead, source]);

  // Keep the reader's place when earlier history lands above it. A reader at
  // the bottom stays there (stickToBottom); one scrolled up into the
  // conversation would otherwise see it jump by the height of everything
  // added. The message they were looking at is put back where it was, which
  // is right whether or not the browser anchored the scroll itself (Chrome
  // and Firefox do, Safari does not) and whatever else the same commit drew
  // below it.
  useLayoutEffect(() => {
    if (!prependingRef.current) return;
    prependingRef.current = false;
    const anchor = readingAnchorRef.current;
    readingAnchorRef.current = null;
    const scroller = scrollRef.current;
    if (!scroller || !anchor || atBottomRef.current || !anchor.el.isConnected) return;
    const offset = anchor.el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    scroller.scrollTop += offset - anchor.offset;
  }, [state.turns]);

  // Auto-scroll to bottom on new content unless the user scrolled up — or a
  // message's ⋯ menu is open: that menu is fixed where its button was and
  // closes on any scroll, so following a reply as it is written shut it with
  // the reply's next line (the ⋯ on the message above it "did nothing"). The
  // reader is busy with that message; the conversation catches up when the
  // menu closes.
  const openMessageMenusRef = useRef(0);
  const stickToBottom = useCallback(() => {
    if (atBottomRef.current && openMessageMenusRef.current === 0 && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, []);
  const onMessageMenuOpenChange = useCallback((open: boolean) => {
    openMessageMenusRef.current += open ? 1 : -1;
    stickToBottom();
  }, [stickToBottom]);
  useEffect(() => {
    stickToBottom();
  }, [state.turns, state.queued, state.thinking, stickToBottom]);
  // …and on whatever else changes the conversation's size: much of what is
  // drawn below the turns, or grows after its turn is in, is no turn at all —
  // a Mermaid diagram drawing itself, an approval card (its Allow / Deny),
  // a background shell's output, the composer growing a line and shrinking
  // the scroller. Watching the size itself keeps the pin for all of them.
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const followContentSize = useCallback((content: HTMLDivElement | null) => {
    resizeObserverRef.current?.disconnect();
    resizeObserverRef.current = null;
    if (!content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => stickToBottom());
    observer.observe(content);
    if (content.parentElement) observer.observe(content.parentElement);
    resizeObserverRef.current = observer;
  }, [stickToBottom]);

  /**
   * The jump rail (`ClaudeMessageRail`): the person's messages, which one is
   * being read, and a way to go to any of them. The user turns register
   * their elements as they render; which one is being read is measured off
   * those elements — on scroll, and whenever the conversation changes shape.
   */
  const messageMarks = useMemo(() => messageIndexOf(state.turns), [state.turns]);
  // The conversation as it is drawn: one entry per message (see renderMessage).
  const messages = useMemo(() => groupReplies(state.turns), [state.turns]);
  const messageMarksRef = useRef(messageMarks);
  messageMarksRef.current = messageMarks;
  const userTurnEls = useRef(new Map<string, HTMLElement>());
  const [activeMark, setActiveMark] = useState(-1);
  const measureFrame = useRef<number | null>(null);
  const measureActiveMark = useCallback(() => {
    measureFrame.current = null;
    const el = scrollRef.current;
    if (!el) return;
    const origin = el.getBoundingClientRect().top;
    const tops = messageMarksRef.current.map((mark) => {
      const turn = userTurnEls.current.get(mark.turnId);
      return turn ? turn.getBoundingClientRect().top - origin : null;
    });
    setActiveMark(activeMessageIndex(tops, {
      // A third of the way down: the message whose answer fills the view has
      // usually scrolled its own top off it by then.
      readingLine: el.clientHeight / 3,
      viewportBottom: el.clientHeight,
      atEnd: el.scrollHeight - el.scrollTop - el.clientHeight < 40,
    }));
  }, []);
  useEffect(() => {
    measureActiveMark();
  }, [messageMarks, measureActiveMark]);
  useEffect(() => () => {
    if (measureFrame.current !== null) cancelAnimationFrame(measureFrame.current);
  }, []);

  const jumpToMessage = useCallback((turnId: string) => {
    const el = scrollRef.current;
    const turn = userTurnEls.current.get(turnId);
    if (!el || !turn) return false;
    // The message's top a little below the pane's, so its panel reads as the
    // start of what follows rather than as cut off.
    const top = el.scrollTop + turn.getBoundingClientRect().top - el.getBoundingClientRect().top - 16;
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({ top, behavior: reduceMotion ? 'auto' : 'smooth' });
    return true;
  }, []);

  // The rail lists every message: the outline's, not read in yet, above the
  // drawn ones. Going to one not drawn reads the conversation down to it,
  // then goes there once it is drawn.
  const railMarks = useMemo(() => messageRailOf(outline, messageMarks), [outline, messageMarks]);
  const railMarksRef = useRef<ClaudeRailMark[]>(railMarks);
  railMarksRef.current = railMarks;
  const jumpToRailMark = useCallback((index: number) => {
    const mark = railMarksRef.current[index];
    if (!mark) return;
    if (mark.offset === null) {
      pendingJumpRef.current = null;
      if (mark.turnId) jumpToMessage(mark.turnId);
      return;
    }
    const pending = { index, turnId: mark.turnId };
    pendingJumpRef.current = pending;
    void loadThroughRef.current(mark.offset).then((drawn) => {
      if (!drawn && pendingJumpRef.current === pending) pendingJumpRef.current = null;
    });
  }, [jumpToMessage]);
  // After the commit that drew it (its element is registered by then).
  useEffect(() => {
    const pending = pendingJumpRef.current;
    if (!pending) return;
    const mark = railMarks[pending.index];
    const turnId = pending.turnId ?? (mark?.offset === null ? mark.turnId : null);
    if (turnId && jumpToMessage(turnId)) pendingJumpRef.current = null;
  }, [railMarks, jumpToMessage]);

  // The conversation from before what is drawn is read when the reader nears
  // its top — a little before it, so the page is usually there by the time
  // they are. Checked on scroll, and whenever there comes to be more to read:
  // a conversation too short to scroll is at its top already.
  const loadOlderAtTop = useCallback(() => {
    const el = scrollRef.current;
    if (el && olderOnRequestRef.current && el.scrollTop < LOAD_OLDER_WITHIN_PX) loadOlderRef.current();
  }, []);
  useEffect(() => {
    loadOlderAtTop();
  }, [earlierHistory, loadOlderAtTop]);

  // Scrolled away from the newest output: the jump-to-bottom arrow shows, as
  // it does over the Terminal view. State only on a CHANGE of side — scroll
  // events fire per frame, and the pin itself lives in `atBottomRef`.
  const [scrolledUp, setScrolledUp] = useState(false);
  // Where the last scroll event left the scroller — to tell the reader
  // scrolling up from the conversation growing under a pinned reader.
  const lastScrollTopRef = useRef(0);
  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Only the reader going UP lets go of the bottom. A scroll event is
    // dispatched a frame after the scroll that caused it, and output that
    // streamed in meanwhile already counts in `scrollHeight`: measured then,
    // our own move to the bottom reads as "40+px short" and used to drop the
    // pin, leaving the rest of the reply below the fold.
    const scrolledUpward = el.scrollTop < lastScrollTopRef.current;
    lastScrollTopRef.current = el.scrollTop;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40
      || (atBottomRef.current && !scrolledUpward);
    atBottomRef.current = atBottom;
    // The reader moved while earlier history was on its way: their place is
    // where they are now.
    if (prependingRef.current) captureReadingAnchor();
    setScrolledUp(!atBottom);
    if (measureFrame.current === null) measureFrame.current = requestAnimationFrame(measureActiveMark);
    loadOlderAtTop();
  }, [measureActiveMark, captureReadingAnchor, loadOlderAtTop]);
  const jumpToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Instant, not smooth: the point is to be at the newest output now, and a
    // long transcript would make a smooth scroll a slow one.
    el.scrollTop = el.scrollHeight;
    atBottomRef.current = true;
    setScrolledUp(false);
  }, []);

  /**
   * The account panel the user asked for, if any.
   *
   * `/login` and `/logout` are TUI commands the stream-json session rejects
   * outright ("/login isn't available in this environment"), and the people on
   * this surface have no terminal to run them in — so the chat answers them
   * itself. Which one was typed decides what the panel opens on: switching
   * accounts, or signing the workspace out.
   */
  const [accountPanel, setAccountPanel] = useState<null | 'switch' | 'signout'>(null);

  /** The commands the chat answers itself, offered in the `/` menu with the coder's own. */
  const sideQuestions = !!onSideQuestion && state.kind === 'process' && state.capabilities?.sideQuestions === true;
  const localCommands = useMemo(() => [
    ...localComposerCommands(state.coder === 'codex' ? CODEX_CHAT_COMMANDS : CLAUDE_CHAT_COMMANDS),
    ...(sideQuestions ? [SIDE_QUESTION_COMMAND] : []),
  ], [state.coder, sideQuestions]);

  /**
   * The question this surface is blocked on, if any.
   *
   * There is only ever one in practice (the CLI asks, then waits), and the
   * composer needs a single answer to route typed prose into — so the newest
   * open ask is *the* question, and everything else about it is read off the
   * tool block that carries it.
   */
  const openAskId = state.openAsks.length > 0 ? state.openAsks[state.openAsks.length - 1] : null;
  // ↑ / ↓ recall what was said in this conversation, as in the terminal — but
  // not while a question is open: what is typed then is its answer (see
  // `send`), and an old prompt is not one.
  const promptHistory = useMemo(() => promptHistoryOf(state.turns, state.queued), [state.turns, state.queued]);
  const history = usePromptHistory(composerRef, promptHistory, input, setInput, !openAskId);
  const historySearch = usePromptHistorySearch(composerRef, setInput, !openAskId);
  const [answering, setAnswering] = useState(false);

  /** Deliver an answer (or a dismissal) to the ask the CLI is blocked on. */
  const answerQuestion = useCallback(
    async (toolUseId: string, answer: { answers?: Record<string, string[]>; response?: string; dismiss?: boolean }) => {
      setAnswering(true);
      try {
        const result = await window.server?.claudeCode?.answerQuestion(instanceId, { toolUseId, ...answer });
        if (result && result.success === false) setAttachError(result.error || 'That answer could not be sent.');
      } finally {
        setAnswering(false);
      }
    },
    [instanceId],
  );

  const send = useCallback(async () => {
    if ((!input.trim() && attachments.length === 0 && !dictating) || sending || !connected) return;
    // Mid-dictation, Send is Stop then Send: the words still in flight land
    // first, and the whole of what was said goes — never just what had been
    // heard when the button was pressed.
    const spoken = await finishDictation();
    // A Send pressed while the last words land: the first press sends.
    if (spoken === null) return;
    const text = spoken.trim();
    if (!text && attachments.length === 0) return;
    const command = attachments.length === 0 ? accountCommand(text) : null;
    if (command) {
      setInput('');
      setAccountPanel(command);
      return;
    }
    // A side question never enters the conversation — not even while a
    // question or an approval holds the turn (that is when one is asked).
    const side = attachments.length === 0 && sideQuestions ? sideQuestionOf(text) : null;
    if (side !== null && onSideQuestion) {
      setInput('');
      onSideQuestion(side);
      return;
    }
    // A question is on screen and the CLI's turn is blocked on it: a plain
    // message would sit in the CLI's input queue behind a turn that can never
    // finish. The CLI takes free text as an answer, so that is what typing
    // here means while one is open — which is also the honest reading of what
    // the person is doing.
    if (openAskId && attachments.length === 0) {
      setInput('');
      atBottomRef.current = true;
      await answerQuestion(openAskId, { response: text });
      return;
    }
    setSending(true);
    setInput('');
    const attached = attachments;
    setAttachments([]);
    atBottomRef.current = true;
    try {
      // A file was already written into the workspace, so it travels as a line
      // naming the path — which is exactly what the model needs to Read it. An
      // image travels as a content block: the CLI reads it directly.
      const inline = attached.filter((a): a is Extract<Attachment, { kind: 'image' }> => a.kind === 'image');
      const pathLines = attached.flatMap((a) => (a.kind === 'file' ? [`Attached file: ${a.path}`] : []));
      const fullText = [text, ...pathLines].filter(Boolean).join('\n');
      // Named, so a send whose answer is lost is asked about again rather
      // than taken for "not sent" (see claudeCode.send).
      const messageId = newMessageId();
      const result = inline.length === 0
        ? await window.server?.claudeCode?.send(instanceId, fullText, { messageId })
        : await window.server?.claudeCode?.send(instanceId, [
          ...(fullText ? [{ type: 'text' as const, text: fullText }] : []),
          ...inline.map((img) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: img.mediaType, data: img.data } })),
        ], { messageId });
      // No answer ever came, but the conversation shows it arrived: it was sent.
      if (result && result.success === false && !(result.unconfirmed && holdsMessage(stateRef.current, messageId))) {
        // The server said it was not delivered — or, unconfirmed, nothing
        // says it was: give the words back rather than lose them, and say
        // which, so a message that did arrive is not sent a second time.
        setAttachError(result.unconfirmed
          ? 'Couldn’t confirm it was sent — check the conversation before sending again.'
          : result.error || 'The message could not be sent.');
        setInput(text);
        setAttachments(attached);
      }
    } finally {
      setSending(false);
    }
  }, [input, attachments, dictating, sending, connected, instanceId, openAskId, answerQuestion, finishDictation, onSideQuestion, sideQuestions]);

  /** Answer a held tool call from its card (typed text answers it too — see `send`). */
  const decideApproval = useCallback(async (toolUseId: string, decision: ClaudeApprovalDecision) => {
    setAnswering(true);
    try {
      const result = await window.server?.claudeCode?.approve(instanceId, toolUseId, decision);
      if (result && result.success === false) setAttachError(result.error || 'That answer could not be sent.');
    } finally {
      setAnswering(false);
    }
  }, [instanceId]);

  /** Write a file into the workspace and return the path the model can read it at. */
  const uploadToWorkspace = useCallback(async (name: string, base64: string): Promise<string | null> => {
    if (!ownerId) {
      setAttachError('Files cannot be attached here.');
      return null;
    }
    const safeName = name.replace(/[^\w.-]+/g, '_');
    const relative = `attachments/${Date.now()}-${safeName}`;
    const result = await window.server?.files?.writeAgentFile?.(ownerId, relative, base64, 'base64');
    if (!result?.success) {
      setAttachError(result?.error || 'Could not upload the file.');
      return null;
    }
    const root = await window.server?.files?.getServerPath?.(ownerId);
    return root?.path ? `${root.path.replace(/\/$/, '')}/${relative}` : relative;
  }, [ownerId]);

  const attachImage = useCallback(async (file: File) => {
    setAttachError(null);
    if (!file.type.startsWith('image/')) return setAttachError('That is not an image.');
    if (file.size > MAX_IMAGE_BYTES) return setAttachError('Images must be under 5 MB.');
    // Downscaled here, where the original still exists — see
    // `claudeImageAttachment`: what is sent is what the transcript, the replay
    // buffer and every reconnect have to carry from then on.
    const prepared = await prepareImageAttachment(file);
    setAttachments((prev) => [...prev, { kind: 'image', name: file.name, mediaType: prepared.mediaType, data: prepared.data }]);
  }, []);

  const attachFile = useCallback(async (file: File) => {
    setAttachError(null);
    if (file.size > MAX_FILE_BYTES) return setAttachError('Files must be under 20 MB.');
    const dataUrl = await readAsDataUrl(file);
    const path = await uploadToWorkspace(file.name, dataUrl.slice(dataUrl.indexOf(',') + 1));
    if (!path) return;
    setAttachments((prev) => [...prev, { kind: 'file', name: file.name, path }]);
  }, [uploadToWorkspace]);

  const changePermissionMode = useCallback(async (mode: string) => {
    setSettingsBusy(true);
    setSettingsError(null);
    try {
      const res = await window.server?.claudeCode?.setPermissionMode(instanceId, mode);
      if (!res?.success) setSettingsError(res?.error || 'Claude refused the mode change');
    } finally {
      setSettingsBusy(false);
      setConfirmBypass(false);
    }
  }, [instanceId]);

  const changeModel = useCallback(async (model: string) => {
    // A newer CLI was installed after this process started: its models are on
    // offer, and only a process of that CLI can switch to one. Restart on it.
    if (state.settings.modelsNeedRestart && onRestartWith) {
      onRestartWith({ effort: state.settings.effort ?? undefined, model, permissionMode: state.settings.permissionMode ?? undefined });
      return;
    }
    setSettingsBusy(true);
    setSettingsError(null);
    try {
      const res = await window.server?.claudeCode?.setModel(instanceId, model);
      if (!res?.success) setSettingsError(res?.error || 'Claude refused the model change');
    } finally {
      setSettingsBusy(false);
    }
  }, [instanceId, state.settings.modelsNeedRestart, state.settings.effort, state.settings.permissionMode, onRestartWith]);

  // Codex only: effort changes in place (every turn is a fresh exec).
  // Claude's is a spawn-time flag — the pane re-attaches (`onRestartWith`).
  const changeEffort = useCallback(async (effort: string) => {
    setSettingsBusy(true);
    setSettingsError(null);
    try {
      const res = await window.server?.claudeCode?.setEffort?.(instanceId, effort);
      if (!res?.success) setSettingsError(res?.error || 'Codex refused the effort change');
    } finally {
      setSettingsBusy(false);
    }
  }, [instanceId]);

  const interrupt = useCallback(() => {
    window.server?.claudeCode?.interrupt(instanceId);
  }, [instanceId]);

  /**
   * ↑ on a queue takes it back, as in the terminal: every message still
   * waiting for the coder returns to the composer — words ahead of whatever is
   * typed, pictures as attachments — to amend and send again. The server asks
   * the coder to drop each one, and only what it actually dropped comes back:
   * a message the turn took up meanwhile is in the conversation and stays
   * there, so nothing is ever both sent and in the composer.
   */
  const [withdrawing, setWithdrawing] = useState(false);
  /** Set when the composer's text was replaced by a recall: the caret goes to its end. */
  const caretToEndRef = useRef(false);
  const takeBackQueued = useCallback(async () => {
    const waiting = state.queued;
    if (waiting.length === 0 || withdrawing) return;
    setWithdrawing(true);
    try {
      const results = await Promise.all(
        waiting.map((turn) => window.server?.claudeCode?.withdraw(instanceId, queuedTurnUuid(turn))),
      );
      const taken = waiting.filter((_, i) => results[i]?.withdrawn === true);
      if (taken.length === 0) {
        const failure = results.find((r) => r && r.success === false);
        if (failure) setAttachError(failure.error || 'The queued message could not be taken back.');
        return;
      }
      abortDictation();
      const { images } = recallQueued(taken, '');
      caretToEndRef.current = true;
      setInput((current) => recallQueued(taken, current).text);
      setAttachments((prev) => [
        ...images.map((img, i): Attachment => ({ kind: 'image', name: `Queued image ${i + 1}`, mediaType: img.mediaType, data: img.data })),
        ...prev,
      ]);
    } finally {
      setWithdrawing(false);
    }
  }, [state.queued, withdrawing, instanceId, abortDictation, setInput]);
  useLayoutEffect(() => {
    if (!caretToEndRef.current) return;
    caretToEndRef.current = false;
    const el = composerRef.current;
    if (el) el.setSelectionRange(el.value.length, el.value.length);
  }, [input]);

  /**
   * Text written for this job somewhere else — a notification's "Answer" in
   * the RunHQ app (`?reply=`, see stores/jobReplyStore) — lands here as draft:
   * after anything already typed, caret at its end, the composer focused (the
   * person came here to send it, so raising the keyboard is the point). It is
   * NEVER sent for them. Taken from the store, so it lands once, in one
   * composer, even when this effect runs twice.
   */
  const offeredReply = useJobReplyStore((s) => (jobId ? s.replies[jobId] : undefined));
  /** A reply just landed: focus the composer as soon as it can take focus (see below). */
  const focusForReplyRef = useRef(false);
  useEffect(() => {
    if (!jobId || offeredReply === undefined) return;
    const text = useJobReplyStore.getState().take(jobId);
    if (!text) return;
    abortDictation();
    caretToEndRef.current = true;
    setInput((current) => (current.trim() ? `${current.replace(/\s+$/, '')}\n\n${text}` : text));
    focusForReplyRef.current = true;
  }, [jobId, offeredReply, abortDictation, setInput]);

  /**
   * Where the keyboard lives, as the terminal's prompt is: Esc and Enter only
   * reach the composer. Send and Stop swap places as a turn starts and ends,
   * so a click on one leaves focus on nothing — hand it back to the composer.
   * Not where the keyboard is on screen: focusing would raise it.
   */
  const [composerFocused, setComposerFocused] = useState(false);
  const refocusComposer = useCallback(() => {
    if (!softKeyboard) composerRef.current?.focus();
  }, [softKeyboard]);

  /**
   * The mirror's footer — the terminal drives this conversation; take it over
   * here — or null when this pane owns its process. Whether a turn is in
   * flight is read from the conversation, not the terminal's process probe.
   */
  const footer = mirrorFooterFor(composer, state.thinking);
  /** Nothing here can be typed into until the conversation is taken over. */
  const readOnly = footer !== null;
  /**
   * A turn this pane may stop: running, owned here, and not blocked on a
   * question (that waits for the person; "Skip" is how it is closed). The
   * Stop button and Esc both act on exactly this.
   */
  const canInterrupt = state.thinking && !openAskId && !readOnly;
  /** ↑ would take the queue back into the composer (see `takeBackQueued`). */
  const canTakeBackQueued = state.queued.length > 0 && !state.exited && !readOnly && !openAskId && connected;
  const composerDisabled = !connected || state.exited || readOnly;
  /** The coder's checklist, as the turns on screen leave it. */
  const todoList = useMemo(() => claudeTodoList(state.turns), [state.turns]);
  /** The background task open in its panel — a command's output, an agent's work (kept after it ends, to read what it left). */
  const [openTask, setOpenTask] = useState<ClaudeBackgroundTask | null>(null);
  /** The server answers claude:task_output / claude:stop_task; an older image refuses them as unknown. */
  const serverControlsTasks = useServerStatusStore((s) => s.features.backgroundTaskControl === true);
  /** …and claude:agent_transcript (an agent's work). */
  const serverReadsAgents = useServerStatusStore((s) => s.features.agentTranscript === true);
  const openTaskKinds = useMemo(
    () => [...(serverControlsTasks ? (['command'] as const) : []), ...(serverReadsAgents ? (['agent'] as const) : [])],
    [serverControlsTasks, serverReadsAgents],
  );
  /** The open task as the CLI lists it now (its current step), or as last seen once it has ended. */
  const openTaskLive = openTask ? state.backgroundTasks.find((t) => t.id === openTask.id) ?? null : null;
  const { openAsks, askAgents } = state;
  const waitingTasks = useMemo(() => waitingBackgroundTasks({ openAsks, askAgents }), [openAsks, askAgents]);
  const canStopTasks = serverControlsTasks && !composerDisabled && state.kind === 'process';
  /** The CLI's own `/goal clear`, sent like any message. */
  const clearGoal = useCallback(async () => {
    const result = await window.server?.claudeCode?.send(instanceId, '/goal clear', { messageId: newMessageId() });
    if (result && result.success === false) setAttachError(result.error || 'Could not clear the goal.');
  }, [instanceId]);
  /** The composer's box: what the `/`, `@` and Ctrl+R panels sit over. */
  const composerBoxRef = useRef<HTMLDivElement>(null);
  // `/` and `@` menus. Only a live Claude process has a command list and a
  // file index to ask (`codex exec` has neither), so a Codex chat offers
  // just the commands the chat answers itself.
  const liveClaude = state.coder === 'claude' && state.kind === 'process';
  const completion = useComposerCompletion(composerRef, input, dictation.edit, {
    instanceId,
    enabled: !composerDisabled,
    localCommands,
    coderCommands: liveClaude,
    files: liveClaude,
  });

  // ── The conversation's past: rewind to before a message, fork from one ──
  /** The person's message a rewind is being chosen for. */
  const [rewindTurn, setRewindTurn] = useState<ClaudeTurn | null>(null);
  const [forking, setForking] = useState(false);
  /** This pane drives a live process that can branch (a mirror, a past job, a Codex thread cannot). */
  const branchable = state.kind === 'process' && state.capabilities?.branches === true && !readOnly && !access.readOnly && connected && !state.exited;
  /** A message taken back puts its words (and pictures still held) into the composer, to send again or change. */
  const putBack = useCallback((turn: ClaudeTurn) => {
    abortDictation();
    const { text, images } = recallQueued([turn], '');
    caretToEndRef.current = true;
    setInput(text);
    setAttachments(images.flatMap((img, i): Attachment[] => (img.data ? [{ kind: 'image', name: `Image ${i + 1}`, mediaType: img.mediaType, data: img.data }] : [])));
  }, [abortDictation, setInput, setAttachments]);
  const onRewound = useCallback((turn: ClaudeTurn, restore: ClaudeRewindRestore) => {
    setRewindTurn(null);
    if (restore === 'code') return;
    // The process was ended at the point; a new one continues from there.
    putBack(turn);
    onRestart?.();
  }, [putBack, onRestart]);
  const forkFrom = useCallback(async (turn: ClaudeTurn) => {
    if (!onOpenConversation || !turn.uuid || forking) return;
    setForking(true);
    try {
      const result = await window.server?.claudeCode?.fork(instanceId, turn.uuid);
      if (!result?.success) {
        setAttachError(result?.error || 'Could not fork the conversation.');
        return;
      }
      putBack(turn);
      onOpenConversation(result.empty ? null : result.claudeSessionId ?? null);
    } finally {
      setForking(false);
    }
  }, [onOpenConversation, forking, instanceId, putBack]);
  /**
   * The coder's guess at the next message (see `ClaudeRenderState.suggestion`),
   * offered as the placeholder of an empty composer and taken with Tab, as in
   * the terminal — or, on a touchscreen, by swiping right across the composer
   * (see `isSuggestionSwipe`).
   */
  const suggestion = !composerDisabled && !openAskId && attachments.length === 0 ? state.suggestion : null;
  /** Where the current touch on the composer began, for the swipe that takes the suggestion. */
  const swipeStartRef = useRef<SwipePoint | null>(null);
  // The reply's focus waits for the composer: on a job just opened it is still
  // disabled while the conversation connects, and a disabled field takes none.
  useEffect(() => {
    if (!focusForReplyRef.current || composerDisabled) return;
    focusForReplyRef.current = false;
    composerRef.current?.focus();
  }, [composerDisabled, input]);
  // The account gate below replaces the whole chat, composer included.
  const composerHidden = state.authRequired || accountPanel !== null;
  // Switched to this job from the keyboard (Alt+Up/Down): the cursor lands
  // here as soon as the composer can take it — on a job just opened it is
  // disabled until the conversation connects — so typing can start at once.
  const promptFocusRequested = useJobPromptFocusStore((s) => !!jobId && s.jobId === jobId);
  useEffect(() => {
    if (!promptFocusRequested || composerDisabled || composerHidden || !jobId) return;
    const el = composerRef.current;
    if (!el || !useJobPromptFocusStore.getState().take(jobId)) return;
    el.focus();
  }, [promptFocusRequested, composerDisabled, composerHidden, jobId]);
  // A field that can no longer be sent from — or is not on screen — must not
  // keep the microphone open.
  useEffect(() => {
    if (composerDisabled || composerHidden) abortDictation();
  }, [composerDisabled, composerHidden, abortDictation]);

  // --- Account gate: the panel replaces the chat until the workspace has a
  // login the coder accepts (`onRestart` re-attaches once it does), or for as
  // long as the user is dealing with the account they asked about. Each coder
  // has its own sign-in — `claude auth login` or `codex login --device-auth`
  // — behind the same gate. ---
  if (state.authRequired || accountPanel) {
    const panelProps = {
      detail: state.authMessage,
      intent: accountPanel ?? ('auth' as const),
      // Claude's process met the gate, so a sign-in restarts it (the process
      // that resumes the conversation re-sends what was refused). A Codex
      // session is still alive and HOLDING what was sent while signed out (on
      // a new workspace, the job's kickoff): restarting it would throw that
      // away. The server opens its gate itself when a sign-in completes here;
      // asking it to re-check covers a sign-in made anywhere else (`codex
      // login` in a terminal) — "Already signed in? Try again".
      onSignedIn: () => {
        setAccountPanel(null);
        if (state.coder === 'codex' && !state.exited) void window.server?.claudeCode?.recheckSignIn?.(instanceId);
        else onRestart?.();
      },
      // Only a panel the user opened has somewhere to go back to: a session
      // that could not authenticate cannot run until it has a login.
      onCancel: accountPanel && !state.authRequired ? () => setAccountPanel(null) : undefined,
    };
    if (ownerId) {
      return state.coder === 'codex'
        ? <CodexLoginPanel scope={{ channelId: ownerId }} {...panelProps} />
        : <ClaudeLoginPanel scope={{ channelId: ownerId }} {...panelProps} />;
    }
    // No channel to sign in for (a surface that renders a bare instance):
    // say what is wrong and offer the re-check.
    return (
      <div className="w-full h-full flex flex-col items-center justify-center bg-slate-900 text-center px-6">
        <Bot className="w-8 h-8 text-violet-300 mb-3" />
        <h3 className="text-[15px] font-semibold text-slate-100 mb-1">Sign in to {state.coder === 'codex' ? 'Codex' : 'Claude'} to start</h3>
        <p className="text-[13px] text-slate-400 max-w-sm mb-4">{state.authMessage ?? `This workspace is not signed in to a ${coderLabel} account yet.`}</p>
        {onRestart && (
          <button type="button" onClick={onRestart} className={SECONDARY_BUTTON}>
            <RotateCw className="w-3.5 h-3.5" /> Try again
          </button>
        )}
      </div>
    );
  }

  /**
   * One message in the conversation, or one waiting to join it: a person's
   * turn, or one REPLY — every consecutive assistant turn of it. A reply that
   * uses tools arrives as one turn per API round trip, so "read a file, run a
   * command, answer" is three turns; drawn as three rows, every tool line sat
   * a row-gap from the next and the reply read as a stack of fragments. Drawn
   * as one column, the blocks of all its turns are siblings (ClaudeTurnBlocks
   * renders a fragment), so the column alone decides their spacing: a run of
   * tool lines packs tight, prose keeps its gap (see ToolLine). `muted` and
   * `caption` are how a queued message reads as not-yet-part-of-it.
   */
  const forkTurn = onOpenConversation && !state.thinking && !forking ? forkFrom : undefined;
  const forkUnavailable = onOpenConversation ? `Wait for ${terminalCoderName} to finish` : undefined;
  const renderMessage = (turns: ClaudeTurn[], { muted = false, caption }: { muted?: boolean; caption?: string } = {}) => (
    <ConversationMessage
      key={turns[0].id}
      turns={turns}
      muted={muted}
      caption={caption}
      branchable={branchable}
      openAsks={state.openAsks}
      answering={answering}
      readOnly={access.readOnly}
      userTurnEls={userTurnEls}
      onImageLoad={stickToBottom}
      onOpenImage={openImage}
      onAnswer={answerQuestion}
      onRewind={setRewindTurn}
      onFork={forkTurn}
      forkUnavailable={forkUnavailable}
      onMessageMenuOpenChange={onMessageMenuOpenChange}
    />
  );

  return (
    // The conversation reads on the theme's own page: its inks are warm
    // already (@runhq/ui/tokens → themes), so it needs no palette of its own.
    <div className={`${PANE} w-full h-full flex flex-col bg-slate-900`} onKeyDown={onFindKey}>
      {/* The frame the jump rail floats in: the conversation's area, not the
          composer's. */}
      <div className="relative flex-1 min-h-0 flex flex-col">
      {/* The rail lives in the pane's gutter, which only a wide pane has room
          for (see `GUTTER`); a single message has nowhere else to jump. */}
      {railMarks.length > 1 && (
        <div className="hidden [@container(min-width:40rem)]:block">
          <ClaudeMessageRail marks={railMarks} active={activeMark < 0 ? -1 : outline.length + activeMark} onJump={jumpToRailMark} />
        </div>
      )}
      {/* `selectable-content` re-enables selection: #root turns it off app-wide
          for chrome, and a conversation you cannot copy a line out of is not a
          conversation.
          The vertical padding is the content's, not the scroller's: padding is
          a floor `min-h-0` cannot take away. When the phone keyboard leaves the
          composer every pixel and this area collapses to 0, a padded scroller
          stayed 32px tall, spilled out of the frame and — the frame being
          positioned — painted over the composer: the conversation showed
          through the message box. */}
      {/* Focusable (not tabbable) so a click into the conversation puts the
          find shortcut in reach. */}
      <div ref={scrollRef} onScroll={onScroll} tabIndex={-1} className={`selectable-content flex-1 min-h-0 overflow-y-auto outline-none ${GUTTER}`}>
      <div ref={followContentSize} className={`${COLUMN} min-h-full flex flex-col space-y-5 py-4`}>
        {earlierHistory.error ? (
          <div className="flex items-center justify-center gap-2 text-xs text-slate-400">
            <AlertTriangle className="w-3 h-3 shrink-0 text-amber-300/90" />
            <span>Couldn't load earlier messages — {earlierHistory.error.replace(/\.$/, '')}.</span>
            <button type="button" onClick={() => retryEarlierRef.current()} className="inline-flex items-center gap-1 font-medium text-blue-300 hover:text-blue-200">
              <RotateCw className="w-3 h-3" /> Retry
            </button>
          </div>
        ) : earlierHistory.pending ? (
          // What came before the drawn messages is on its way.
          <div className="flex items-center justify-center gap-2 text-xs text-slate-400">
            <Loader2 className="w-3 h-3 animate-spin" /> Loading earlier messages…
          </div>
        ) : earlierHistory.older ? (
          // Read when the reader nears the top (see loadOlderAtTop); the
          // button is for whoever gets here faster than that.
          <div className="flex justify-center">
            <button type="button" onClick={() => loadOlderRef.current()} className="text-xs font-medium text-blue-300 hover:text-blue-200">
              Load earlier messages
            </button>
          </div>
        ) : state.trimmed && (
          // Nothing on file to read the rest from.
          <div className="text-xs text-slate-400 text-center">
            Earlier messages trimmed — the full conversation is still in {terminalCoderName}'s context
          </div>
        )}

        {loading && state.turns.length === 0 && (
          <div className="flex items-center justify-center gap-2 text-slate-400 text-[13px] py-4">
            <Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading this conversation…
          </div>
        )}

        {loadError && (
          <div role="alert" className="flex items-center justify-center gap-2 text-xs text-amber-300/90 py-2">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span className="min-w-0">Couldn't load this conversation — {loadError.replace(/\.$/, '')}.</span>
            <button type="button" onClick={retryLoad} className="inline-flex items-center gap-1 font-medium text-blue-300 hover:text-blue-200">
              <RotateCw className="w-3 h-3" /> Retry
            </button>
          </div>
        )}

        {!loading && !loadError && state.turns.length === 0 && state.queued.length === 0 && !state.thinking && (
          <div className="flex-1 flex items-center justify-center text-slate-400 text-sm">
            Ask {coderLabel} anything about this project.
          </div>
        )}

        {messages.map((turns) => {
          const turn = turns[0];
          if (turn.role === 'notice') {
            // Lines the CLI wrote, not a message from anyone — the interrupt
            // marker, a background task ending. Status lines, no avatar; one
            // row per line so several delivered together stay readable.
            const lines = turn.blocks.flatMap((b) => (b.kind === 'text' && b.text.trim() ? [b.text.trim().replace(/^\[|\]$/g, '')] : []));
            if (turn.command === 'recap') {
              // `/recap`'s answer: where the session stands, in a sentence or
              // two — read as what it is, not as one more status line.
              return (
                <div key={turn.id} data-message-row data-testid="claude-recap" className={`${TEXT_INDENT} rounded-lg border border-slate-700/70 bg-slate-800/40 px-3 py-2`}>
                  <div className="mb-0.5 text-[11px] font-medium uppercase tracking-wide text-slate-500">Recap</div>
                  <div className={`${CHAT_PROSE_TYPE} text-slate-200`}>
                    <ChatMarkdown authored="model" components={chatProseComponents}>{lines.join('\n\n')}</ChatMarkdown>
                  </div>
                </div>
              );
            }
            return (
              <div key={turn.id} data-message-row className={`${TEXT_INDENT} space-y-1 text-[12px] text-slate-400 italic`}>
                {lines.map((line, i) => (
                  <div key={i} className="flex items-start gap-2">
                    <Square className="w-2.5 h-2.5 shrink-0 mt-[3px]" />
                    <span className="min-w-0 break-words">{line}</span>
                  </div>
                ))}
              </div>
            );
          }
          return renderMessage(turns);
        })}

        {rewindTurn?.uuid && (
          <ClaudeRewindDialog
            instanceId={instanceId}
            userMessageId={rewindTurn.uuid}
            canRewindCode={state.capabilities?.rewindCode === true}
            onClose={() => setRewindTurn(null)}
            onRewound={(restore) => onRewound(rewindTurn, restore)}
          />
        )}

        {/* Tool calls held for the person: what they would do, and Allow / Deny. */}
        {Object.values(state.approvals).map((approval) => (
          <div key={approval.toolUseId} className={TEXT_INDENT}>
            <ClaudeApprovalCard
              approval={approval}
              busy={answering}
              readOnly={access.readOnly || readOnly}
              agentName={approval.agentId ? state.backgroundTasks.find((t) => t.id === approval.agentId)?.description || null : null}
              onDecide={(decision) => void decideApproval(approval.toolUseId, decision)}
            />
          </div>
        ))}

        {/* The job's approval gates the server holds (network, deploy, push, sandbox): same card, same place. */}
        {jobId && !(access.readOnly || readOnly) && <JobAgentApprovals jobId={jobId} className={TEXT_INDENT} />}

        {/* A turn blocked on a question is not working — it is waiting for the
            person, and the question above already says so. A spinner reading
            "Claude is working…" over an unanswered question is the exact lie
            this change exists to remove. */}
        {state.thinking && !openAskId && (
          <div className={`flex items-center gap-2 text-slate-400 text-[13px] ${TEXT_INDENT}`} data-testid="coder-working">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            {state.retry
              ? `Retrying (${state.retry.attempt}/${state.retry.maxRetries}) — ${state.retry.error}${state.retry.status ? ` (${state.retry.status})` : ''}`
              : `${terminalCoderName} is working…`}
            {/* The terminal's own hint, while the key would reach the composer. */}
            {canInterrupt && composerFocused && !composerDisabled && !softKeyboard && <span className="text-slate-500">· esc to interrupt</span>}
          </div>
        )}

        {/* What was sent from here and the CLI has not taken up yet: below the
            work in progress, the way the terminal shows its queue, and dimmed
            because it is not part of the conversation yet. It moves up into
            the conversation the moment the CLI echoes it. */}
        {state.queued.map((turn) => renderMessage([turn], {
          muted: true,
          caption: state.exited
            ? 'Not delivered'
            // The terminal's own hint, while the key would reach the composer.
            : canTakeBackQueued && composerFocused && !softKeyboard ? 'Queued · ↑ to edit' : 'Queued',
        }))}

        {/* Claude refused the turn for a usage limit: the way on (another
            account, or adding one) instead of the CLI's bare "You've hit your
            limit". The server holds the message and sends it again itself. */}
        {state.usageLimit && (state.usageLimit.message
          ? <PoolCapacityCard instanceId={instanceId} message={state.usageLimit.message} held={state.usageLimit.held} />
          : <ClaudeUsageLimitCard instanceId={instanceId} hit={state.usageLimit.hit} held={state.usageLimit.held} />
        )}

        {/* The job asks the team to turn the team browser on (`runhq browser
            turn-on`): the way to the switch, and "Not now", while it waits. */}
        {jobId && <TeamBrowserTurnOnCard jobId={jobId} readOnly={access.readOnly} />}

        {state.error && (() => {
          // Out of AI credit on the RunHQ pool: not a crash — say why, and the one fix.
          const refusal = creditRefusalFromText(state.error);
          return refusal ? (
            <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[13px] text-amber-100">
              {/* The backend's sentence names the purchase that fixes it: not in the Mac App Store build. */}
              <span className="min-w-0 flex-1 break-words">{purchasesInApp() ? refusal.message : 'Out of AI credit.'}</span>
              {refusal.fix && <CreditFixButton fix={refusal.fix} className={PRIMARY_BUTTON} />}
            </div>
          ) : (
            <div className="flex items-start gap-2 rounded-lg bg-rose-900/40 px-3 py-2 text-[13px] text-rose-300">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span className="min-w-0 break-words">{withoutPurchaseWording(state.error)}</span>
            </div>
          );
        })()}

        {state.exited && (
          <div className="flex items-center gap-3 rounded-lg border border-slate-700 bg-slate-800/50 px-3 py-2 text-[13px] text-slate-400">
            <span>
              Session ended{state.exitCode != null ? ` (exit ${state.exitCode})` : ''}.
              {state.claudeSessionId ? ' The conversation is saved.' : ''}
            </span>
            {onRestart && (
              <button type="button" onClick={onRestart} className="ml-auto flex items-center gap-1.5 font-medium text-blue-300 hover:text-blue-200">
                <RotateCw className="w-3.5 h-3.5" /> Continue
              </button>
            )}
          </div>
        )}
      </div>
      </div>
      {/* Find in the conversation — the Terminal view's find bar, over the
          same corner. */}
      {find.open && (
        <TerminalSearchBar
          label="Find in conversation"
          regexForcesCase={false}
          query={find.query}
          options={find.options}
          status={describeMatches(find.query, find.results)}
          invalidQuery={find.query.length > 0 && !isValidSearchQuery(find.query, find.options)}
          onQueryChange={find.setQuery}
          onOptionsChange={find.setOptions}
          onFindNext={find.findNext}
          onFindPrevious={find.findPrevious}
          onClose={find.close}
          focusToken={find.focusToken}
        />
      )}
      {(() => {
        // The way in on touch, and the shortcut's discoverable half: in the
        // pane's control row when it has one, else over the conversation's corner.
        const button = (
          <button
            type="button"
            onClick={find.open ? find.close : find.openFind}
            aria-label="Find in conversation"
            aria-pressed={find.open}
            title={`Find in conversation (${isMacPlatform() ? '⌘F' : 'Ctrl+F'})`}
            className={`${FIND_BUTTON} ${find.open ? 'bg-slate-700 text-slate-100' : ''}`}
          >
            <Search className="w-4 h-4" />
          </button>
        );
        if (controlsSlot) return createPortal(button, controlsSlot);
        return controlsSlot === undefined && !find.open
          ? <div className="absolute top-2 right-3 z-10 rounded-lg bg-slate-900/80">{button}</div>
          : null;
      })()}
      {/* Back to the newest output — the same arrow, place and colour as the
          Terminal view's, so the two views of one pane answer alike. */}
      {scrolledUp && (
        <button
          type="button"
          onClick={jumpToBottom}
          className="absolute bottom-4 right-4 z-10 flex h-9 w-9 items-center justify-center rounded-full border border-slate-600 bg-slate-800 text-slate-200 shadow-lg transition-colors hover:bg-slate-700"
          title="Scroll to bottom"
          aria-label="Scroll to bottom"
        >
          <ArrowDown className="w-4 h-4" />
        </button>
      )}
      </div>

      {/* Composer — pinned to the bottom regardless of scroll. A mirror keeps
          it, disabled, under a footer that offers to take the conversation
          over; the one case with nothing to offer is a terminal whose claude
          is on some other conversation. */}
      {replacedComposer ? (
        <div className={`shrink-0 border-t border-slate-700/60 bg-slate-800/40 ${GUTTER} py-2.5`} data-testid="coder-composer-replaced">
          <div className={`${COLUMN} ${TEXT_INDENT}`}>{replacedComposer}</div>
        </div>
      ) : access.readOnly ? (
        /* Another member's browser job: read it, never instruct it — but anyone may stop its turn
           (remoteBrowser/jobAccess.ts). A job this viewer may only read ("See everyone's jobs"): the same, and
           its turn is not theirs to stop either (stopping is the team's right to instruct, which they lack). */
        <div className={`shrink-0 border-t border-slate-700/60 bg-slate-800/40 ${GUTTER} py-3`} data-testid="coder-read-only">
          <div className={`${COLUMN} ${TEXT_INDENT} flex items-center gap-2 text-xs text-slate-400`}>
            <Lock className="w-3.5 h-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1">
              {access.reason === 'reader'
                ? 'You can read this job. Instructing it is for the people it belongs to, and members allowed to instruct agents.'
                : access.memberName
                  ? `This job uses ${access.memberName}’s browser: only ${access.memberName} can instruct it.`
                  : 'This job uses its member’s browser: only they can instruct it.'}
            </span>
            {canInterrupt && access.reason === 'browser' && (
              <button
                type="button"
                onClick={interrupt}
                title="Stop"
                aria-label="Stop"
                className="shrink-0 flex items-center gap-1.5 rounded-md px-2 py-1 text-slate-200 bg-slate-700 hover:bg-slate-600"
              >
                <Square className="w-3 h-3 fill-current" />
                Stop
              </button>
            )}
          </div>
        </div>
      ) : composer.delivery === 'blocked' ? (
        <div className={`shrink-0 border-t border-slate-700/60 bg-slate-800/40 ${GUTTER} py-3`}>
          <div className={`${COLUMN} ${TEXT_INDENT} flex items-start gap-2 text-xs text-slate-400`}>
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-300" />
            <span className="min-w-0">{composer.reason}</span>
          </div>
        </div>
      ) : (
      /* The composer SHRINKS. It is the last item of a column whose height is
          the pane's, and on a phone the soft keyboard takes most of that height
          away (the shell subtracts it as `--keyboard-inset`). The transcript
          above is `flex-1 min-h-0` — flex-basis 0 — so it absorbs every spare
          pixel and, being already 0, gives none back: a composer that could not
          shrink simply overflowed the pane's bottom edge, and the part that
          fell off was the control row. Attach and Send went under the keyboard
          the moment the typed message passed two lines.
          Shrinkable here, `shrink-0` on every piece that must stay whole, and
          the only thing left to give is the textarea's height — which is what a
          textarea can afford to lose, because it scrolls. */
      <div className={`min-h-0 flex flex-col border-t border-slate-700/60 bg-slate-800/40 ${GUTTER} py-2.5`}>
      <div className={`${COLUMN} ${TEXT_INDENT} min-h-0 flex flex-col`}>
        {/* The terminal owns this conversation. One line, one button, and —
            only when it matters — the one consequence: a step in flight is
            cancelled by the take-over. */}
        {footer && (
          <div className="mb-2 shrink-0 flex items-center gap-3 text-xs">
            <span className="text-slate-400 min-w-0">
              {footer.terminalReleased ? `${terminalCoderName} has exited in the terminal.` : 'The terminal is driving this conversation.'}
              {footer.turnInFlight && <span className="text-amber-300"> Taking over cancels the step in progress.</span>}
            </span>
            <button
              type="button"
              onClick={onTakeOver}
              disabled={switching || !onTakeOver}
              title={footer.terminalReleased ? 'Continue the same conversation here' : `Stop ${terminalCoderName} in the terminal and continue the same conversation here`}
              className={`ml-auto ${PRIMARY_BUTTON}`}
            >
              {switching ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : footer.terminalReleased ? 'Continue here' : 'Take over here'}
            </button>
          </div>
        )}
        {(attachError || settingsError || dictation.error) && (
          <div className="mb-1.5 shrink-0 flex items-start gap-2 text-xs text-rose-300" role="alert">
            <span className="min-w-0 flex-1">{attachError ?? settingsError ?? dictation.error}</span>
            <button type="button" aria-label="Dismiss" onClick={() => { setAttachError(null); setSettingsError(null); dictation.clearError(); }} className="text-rose-300 hover:text-rose-200"><X className="w-3 h-3" /></button>
          </div>
        )}
        {state.goal && (
          <ClaudeGoalIndicator goal={state.goal} onClear={composerDisabled ? undefined : clearGoal} className="mb-1.5 shrink-0" />
        )}
        {todoList && <ClaudeTodoChecklist list={todoList} className="mb-1.5 shrink-0" />}
        {completion.menu && <ComposerCompletionMenu anchorRef={composerBoxRef} {...completion.menu} />}
        {historySearch.open && <PromptHistorySearch anchorRef={composerBoxRef} history={promptHistory} onDone={historySearch.done} />}
        {state.backgroundTasks.length > 0 && (
          <ClaudeBackgroundWork
            instanceId={instanceId}
            tasks={state.backgroundTasks}
            waiting={waitingTasks}
            onOpen={openTaskKinds.length > 0 ? setOpenTask : undefined}
            openKinds={openTaskKinds}
            canStop={canStopTasks}
            className="mb-1.5 shrink-0"
          />
        )}
        {openTask && (openTask.kind === 'agent' ? (
          <ClaudeAgentPanel
            instanceId={instanceId}
            task={openTaskLive ?? openTask}
            running={openTaskLive !== null}
            canStop={canStopTasks}
            onClose={() => setOpenTask(null)}
          />
        ) : (
          <ClaudeTaskOutputPanel
            instanceId={instanceId}
            task={openTask}
            running={openTaskLive !== null}
            canStop={canStopTasks}
            onClose={() => setOpenTask(null)}
          />
        ))}
        {/* Same column as the messages: indented past the avatar gutter, so the
            input sits under the prose it continues. One bordered control: the
            text on top, a row of quiet controls beneath. The container border
            is the only focus treatment (the textarea's ring is suppressed). */}
        <div ref={composerBoxRef} className="min-h-0 flex flex-col rounded-xl border border-slate-600 bg-slate-900 transition-colors focus-within:border-blue-300">
          {attachments.length > 0 && (
            <div className="shrink-0 px-3 pt-2 space-y-1.5">
              {/* The same strip the sent turn draws, so what you are about to
                  send looks like what you sent. A picture shows itself:
                  attaching a screenshot you cannot see is the same guess this
                  whole change removes. */}
              <ClaudeImageStrip
                size="composer"
                items={attachments.flatMap((a, i) =>
                  a.kind === 'image'
                    ? [{
                        image: { kind: 'image' as const, mediaType: a.mediaType, data: a.data, bytes: null },
                        name: a.name,
                        onOpen: () => setLightbox({ mediaType: a.mediaType, data: a.data, caption: a.name }),
                        onRemove: () => setAttachments((prev) => prev.filter((_, j) => j !== i)),
                      }]
                    : [],
                )}
              />
              {/* A file was uploaded and travels as a path, so there is nothing
                  to show — it stays a chip. */}
              {attachments.some((a) => a.kind === 'file') && (
                <div className="flex flex-wrap items-start gap-1.5">
                  {attachments.map((a, i) =>
                    a.kind === 'file' ? (
                      <span key={i} className="flex items-center gap-1 max-w-[220px] rounded-md bg-slate-800 border border-slate-700 px-2 py-0.5 text-xs text-slate-300">
                        <FileText className="w-3 h-3 text-slate-500 shrink-0" />
                        <span className="truncate">{a.name}</span>
                        <button
                          type="button"
                          aria-label={`Remove ${a.name}`}
                          onClick={() => setAttachments((prev) => prev.filter((_, j) => j !== i))}
                          className="text-slate-500 hover:text-white"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    ) : null,
                  )}
                </div>
              )}
            </div>
          )}
          <textarea
            ref={composerRef}
            value={input}
            onChange={(e) => {
              dictation.edit(e.target.value);
              signalTyping();
            }}
            {...completion.inputProps}
            onKeyDown={(e) => {
              // An open `/` or `@` menu has the arrows, Enter, Tab and Esc.
              if (completion.onKeyDown(e)) return;
              if (historySearch.onKeyDown(e)) return;
              // ↑ with messages queued takes them back before it walks the
              // history, as in the terminal — only where ↑ has nowhere to go
              // inside the text, and only from a composer that owns its
              // process (a mirror's queue is the terminal's own).
              if (
                e.key === 'ArrowUp' && canTakeBackQueued
                && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.nativeEvent.isComposing
                && e.currentTarget.selectionStart === e.currentTarget.selectionEnd && caretOnFirstRow(e.currentTarget)
              ) {
                e.preventDefault();
                void takeBackQueued();
                return;
              }
              // A recalled prompt replaces the text, like any other edit.
              if (history.onKeyDown(e)) {
                dictation.abort();
                return;
              }
              // Tab in an empty composer takes the suggested next message,
              // to edit or send — Claude Code's own prompt suggestion.
              if (e.key === 'Tab' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && suggestion && input === '') {
                e.preventDefault();
                dictation.edit(suggestion);
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey && !softKeyboard) {
                e.preventDefault();
                void send();
                return;
              }
              // Esc stops the turn, as it does in the terminal — whatever is
              // typed stays, like the CLI's prompt. An IME uses Esc to cancel
              // the word being composed (Hangul, kana); that one is not ours.
              // (Safari ends a composition before its keydown: keyCode 229.)
              if (e.key === 'Escape' && canInterrupt && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                interrupt();
              }
            }}
            onPaste={(e) => {
              const item = Array.from(e.clipboardData?.items ?? []).find((it) => it.type.startsWith('image/'));
              const file = item?.getAsFile();
              if (file) {
                e.preventDefault();
                void attachImage(file);
              }
            }}
            onTouchStart={(e) => {
              const touch = e.touches.length === 1 ? e.touches[0] : null;
              swipeStartRef.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
            }}
            onTouchEnd={(e) => {
              const start = swipeStartRef.current;
              swipeStartRef.current = null;
              const touch = e.changedTouches[0];
              if (!start || !touch || !suggestion || input !== '') return;
              if (!isSuggestionSwipe(start, { x: touch.clientX, y: touch.clientY })) return;
              e.preventDefault();
              dictation.edit(suggestion);
            }}
            onFocus={() => setComposerFocused(true)}
            onBlur={() => setComposerFocused(false)}
            rows={2}
            disabled={composerDisabled}
            aria-label={`Message ${coderLabel}`}
            placeholder={
              state.exited
                ? 'Session ended'
                : !connected
                  ? 'Connecting…'
                  : readOnly
                    ? `Take over to message ${coderLabel} here`
                    : openAskId && state.approvals[openAskId]
                      ? `Or tell ${terminalCoderName} what to do instead`
                      : openAskId
                      ? 'Answer in your own words, or tap an option above'
                      : suggestion ?? `Message ${coderLabel}…`
            }
            title={softKeyboard ? undefined : `${suggestion ? 'Tab to use the suggestion, ' : ''}Enter to send, Shift+Enter for a newline, Ctrl+R to search earlier messages`}
            aria-description={suggestion ? (softKeyboard ? 'Swipe right to use the suggestion' : 'Tab to use the suggestion') : undefined}
            className={`block w-full resize-none bg-transparent px-3 pt-2 pb-1 ${CHAT_MESSAGE_TYPE} text-slate-100 placeholder-slate-500 focus:outline-none focus-visible:ring-0 focus-visible:ring-offset-0 max-h-48 disabled:opacity-50`}
          />
          {/* The control row. Everything here recedes until used: muted text,
              no borders, the send button the only filled element. */}
          <div className="shrink-0 flex items-center gap-1 px-1.5 pb-1.5 min-w-0">
            {/* Multiple, because the turn draws them as a row — picking three
                screenshots should be one trip through the file dialog. */}
            <input ref={imageInputRef} type="file" accept="image/*" multiple className="hidden" onChange={(e) => { for (const f of Array.from(e.target.files ?? [])) void attachImage(f); e.target.value = ''; }} />
            <input ref={fileInputRef} type="file" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) void attachFile(f); e.target.value = ''; }} />
            <ComposerMenu
              align="left"
              disabled={composerDisabled}
              trigger={<span className="flex items-center justify-center w-7 h-7 rounded-full text-slate-400 hover:text-slate-100 hover:bg-slate-800" title="Attach" aria-label="Attach"><Plus className="w-4 h-4" /></span>}
              items={[
                {
                  key: 'image',
                  label: 'Photo or image',
                  hint: 'Sent to Claude with your message',
                  icon: <ImageIcon className="w-3.5 h-3.5" />,
                  onSelect: () => imageInputRef.current?.click(),
                },
                { key: 'file', label: 'File', hint: ownerId ? 'Uploaded to the workspace and mentioned by path' : 'Not available here', icon: <Paperclip className="w-3.5 h-3.5" />, disabled: !ownerId, onSelect: () => fileInputRef.current?.click() },
              ]}
            />
            {/* Permission mode and the model/effort menu are control requests to
                a process THIS pane owns. A mirror has none to send them to
                (they are the TUI's own, changed with its own keys), so they are
                not offered rather than offered dead — they appear with the
                process the take-over creates. */}
            {/* What the coder may do. Claude: its permission mode, changed live
                by a control request. Codex: its sandbox mode — `exec` never asks,
                so the sandbox is the whole permission story — applied from the
                next message. Same chip, each coder's own vocabulary. */}
            {composer.delivery === 'process' && (() => {
              const codex = state.coder === 'codex';
              const mode = codex ? codexSandboxOption(state.settings.permissionMode) : permissionModeOption(state.settings.permissionMode);
              const dangerous = mode.dangerous === true;
              const options = codex ? CODEX_SANDBOX_MODES : CLAUDE_PERMISSION_MODES;
              const confirmLabel = codex ? 'Yes — full access for this conversation' : 'Yes — bypass for this session';
              const confirmHint = codex
                ? 'Codex will run every command and edit without a sandbox, from your next message on.'
                : 'Claude will run every command and edit without asking, until this session ends.';
              return (
                <ComposerMenu
                  align="left"
                  disabled={!connected || state.exited || settingsBusy}
                  onClose={() => setConfirmBypass(false)}
                  trigger={
                    <span
                      className={`flex items-center gap-1 h-7 px-2 rounded-full text-xs ${dangerous ? 'bg-rose-900/50 text-rose-300 hover:bg-rose-900/70' : 'text-slate-400 hover:text-slate-100 hover:bg-slate-800'}`}
                      title={`${mode.label} — ${mode.description}`}
                      aria-label={`${codex ? 'Sandbox' : 'Permission mode'}: ${mode.label}`}
                    >
                      {dangerous ? <ShieldAlert className="w-3.5 h-3.5 shrink-0" /> : <ShieldCheck className="w-3.5 h-3.5 shrink-0" />}
                      <span className={WIDE_ROW_ONLY}>{mode.label}</span>
                      <span className={NARROW_ROW_ONLY}>{mode.short}</span>
                      <ChevronDown className="w-3 h-3 opacity-60 shrink-0" />
                    </span>
                  }
                  items={options.map((m) => ({
                    key: m.value,
                    label: m.dangerous && confirmBypass ? confirmLabel : m.label,
                    hint: m.dangerous && confirmBypass ? confirmHint : m.description,
                    icon: m.dangerous ? <ShieldAlert className="w-3.5 h-3.5 text-rose-300" /> : <ShieldCheck className="w-3.5 h-3.5" />,
                    selected: m.value === mode.value,
                    danger: m.dangerous === true,
                    keepOpen: m.dangerous === true && !confirmBypass,
                    onSelect: () => {
                      if (m.dangerous && !confirmBypass) {
                        setConfirmBypass(true);
                        return;
                      }
                      void changePermissionMode(m.value);
                    },
                  }))}
                />
              );
            })()}
            <div className="flex-1" />
            {/* The job's coder, and the switch to the other one — a property
                of the job the message goes to, so it sits in the composer's
                control row where a model picker sits in a chat input. The
                switch dialog's only way in (see `CODER_LONG`). */}
            {onSwitchCoder && (
              <ComposerMenu
                align="right"
                disabled={!connected}
                trigger={
                  <span
                    className="flex items-center gap-1 h-7 px-2 rounded-full text-xs text-slate-400 hover:text-slate-100 hover:bg-slate-800 min-w-0"
                    title={`This job runs ${coderLabel}. Switch coder…`}
                    aria-label={`Coder: ${coderLabel}`}
                    data-testid="composer-coder"
                  >
                    <span className={`truncate ${CODER_LONG}`}>{coderLabel}</span>
                    <span className={`truncate ${CODER_SHORT}`}>{terminalCoderName}</span>
                    <ChevronDown className="w-3 h-3 opacity-60 shrink-0" />
                  </span>
                }
                items={(['claude', 'codex'] as const).map((kind) => ({
                  key: `coder-${kind}`,
                  label: CODER_KIND_LABEL[kind],
                  hint: kind === state.coder ? 'Running this job now' : `Stop ${coderLabel} and continue this job with ${CODER_KIND_LABEL[kind]}`,
                  selected: kind === state.coder,
                  disabled: kind === state.coder,
                  onSelect: () => onSwitchCoder(kind),
                }))}
              />
            )}
            {composer.delivery === 'process' && (() => {
              const codex = state.coder === 'codex';
              const name = modelDisplayName(state.settings.models, state.settings.model ?? state.model);
              const effort = state.settings.effort;
              const currentModel = state.settings.models.find((m) => isCurrentModel(m, state.settings.model ?? state.model));
              // Claude's levels are the CLI's five; Codex's come per model from its catalog.
              const effortLevels = (currentModel?.supportedEffortLevels ?? (codex ? [] : CLAUDE_EFFORT_LEVELS)) as readonly string[];
              // Codex changes effort in place; Claude re-attaches.
              const effortLive = codex;
              const effortNote = codex
                ? 'Effort applies from your next message.'
                : onRestartWith ? 'Changing effort restarts Claude; the conversation is kept.' : 'Effort is set when the session starts.';
              return (
                <ComposerMenu
                  align="right"
                  yields
                  disabled={!connected || state.exited || settingsBusy}
                  trigger={
                    <span
                      className="flex items-center gap-1 h-7 px-2 rounded-full text-xs text-slate-400 hover:text-slate-100 hover:bg-slate-800 min-w-0"
                      title={`${name} · ${effortLabel(effort)}`}
                      aria-label={`Model: ${name}, ${effortLabel(effort)}`}
                    >
                      {settingsBusy ? <Loader2 className="w-3 h-3 animate-spin shrink-0" /> : null}
                      <span className="truncate">{name}</span>
                      {effort && <span className={`${WIDE_ROW_ONLY} shrink-0 text-slate-500`}>{effortLabel(effort)}</span>}
                      <ChevronDown className="w-3 h-3 opacity-60 shrink-0" />
                    </span>
                  }
                  sections={[
                    {
                      title: 'Model',
                      items: (state.settings.models.length > 0
                        ? state.settings.models
                        : [{ value: 'default', resolvedModel: '', displayName: 'Default', description: codex ? 'Codex has not reported its model list yet — run it once in a terminal' : 'The CLI has not reported its model list yet' }]
                      ).map((m) => ({
                        key: m.value,
                        label: m.displayName.replace(/\s*\(recommended\)$/i, ''),
                        hint: m.description,
                        selected: isCurrentModel(m, state.settings.model ?? state.model),
                        onSelect: () => void changeModel(m.value),
                      })),
                    },
                    {
                      title: 'Effort',
                      note: effortNote,
                      items: effortLevels.map((level) => ({
                        key: `effort-${level}`,
                        label: effortLabel(level).replace(/^./, (c) => c.toUpperCase()),
                        selected: effort === level,
                        disabled: !effortLive && !onRestartWith,
                        // Claude: the re-attach is a fresh spawn — carry the
                        // model and mode the user set live, so only effort
                        // changes. The level already running is not a change;
                        // it would restart Claude for nothing.
                        onSelect: () => {
                          if (level === effort) return;
                          if (effortLive) {
                            void changeEffort(level);
                            return;
                          }
                          onRestartWith?.({
                            effort: level as ClaudeEffortLevel,
                            model: state.settings.model ?? undefined,
                            permissionMode: state.settings.permissionMode ?? undefined,
                          });
                        },
                      })),
                    },
                  ]}
                />
              );
            })()}
            {/* Dictation writes into the composer, whatever the pane sends
                through, so it is offered everywhere the composer is. Where
                nothing can hear the person the button stays, disabled, saying
                why — a control that vanishes reads as a bug. */}
            <DictateButton dictation={dictation} fieldRef={composerRef} disabled={composerDisabled} />
            {/* Blocked on a question, the useful button is Send: what they
                type IS the answer. Stopping the turn is still one tap away —
                "Skip" on the question closes it and lets Claude carry on.
                Likewise once something is typed or attached while Claude
                works: those are words waiting to go (the CLI queues them for
                the next tool boundary), and the one button is for sending
                them — on a phone there is no Enter to reach for. Stop is the
                button of an empty composer — and one being dictated into is
                not empty: its words are on their way. */}
            {canInterrupt && !input.trim() && attachments.length === 0 && !dictating ? (
              <button
                type="button"
                onClick={() => {
                  interrupt();
                  refocusComposer();
                }}
                title="Stop"
                aria-label="Stop"
                aria-keyshortcuts="Escape"
                className="shrink-0 flex items-center justify-center w-7 h-7 rounded-full text-slate-200 bg-slate-700 hover:bg-slate-600"
              >
                <Square className="w-3 h-3 fill-current" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  void send();
                  refocusComposer();
                }}
                disabled={(!input.trim() && attachments.length === 0 && !dictating) || composerDisabled || sending || answering}
                title="Send"
                aria-label="Send"
                className="shrink-0 flex items-center justify-center w-7 h-7 rounded-full text-slate-950 bg-blue-300 hover:bg-blue-200 disabled:bg-slate-700 disabled:text-slate-400 disabled:cursor-not-allowed"
              >
                {/* Spins from the press: while the dictation's last words land, then while it sends. */}
                {sending || dictation.finishing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ArrowUp className="w-4 h-4" />}
              </button>
            )}
          </div>
        </div>
      </div>
      </div>
      )}
      {lightbox && (
        <ClaudeImageLightbox image={lightbox} caption={lightbox.caption} onClose={() => setLightbox(null)} />
      )}
    </div>
  );
};

export default ClaudeCodeViewport;
