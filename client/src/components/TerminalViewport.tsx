import React, { useRef, useEffect, useState, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { Terminal as TerminalIcon, Trash2, ArrowDown, RotateCw, Search, Loader2 } from 'lucide-react';
import {
  PtySizeSync,
  measuredTerminalSize,
  terminalPillFor,
  useCoderPaneSwitch,
  type TerminalSize,
  type ChatOffer,
  type ClaudeAttachment,
  type ClaudeEffortLevel,
  type CoderKind,
  type TerminalPaneState,
} from '@runhq/ui';
import { ClaudeCodePane } from './ClaudeCodePane';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import '@xterm/xterm/css/xterm.css';
import { RUNHQ_FONT_SIZE } from '../constants';
import { uploadImageToTerminal } from './terminalImage';
import { isPointerTrackingReport } from './terminalInputFilters';
import { TerminalTextInput } from './terminalTextInput';
import { attachWebglRenderer } from './terminalWebgl';
import { paletteOf, terminalSearchDecorationsFrom, terminalThemeFrom, TERMINAL_MINIMUM_CONTRAST_RATIO } from './terminalTheme';
import { useTheme } from '../lib/theme';
import { TerminalAccessoryBar } from './TerminalAccessoryBar';
import { TerminalSearchBar } from './TerminalSearchBar';
import {
  DEFAULT_TERMINAL_SEARCH_OPTIONS,
  NO_TERMINAL_SEARCH_RESULTS,
  TERMINAL_SEARCH_HIGHLIGHT_LIMIT,
  describeMatches,
  effectiveSearchOptions,
  isFindShortcut,
  isMacPlatform,
  isValidSearchQuery,
  type TerminalSearchOptions,
  type TerminalSearchResults,
} from './terminalSearch';
import { useIsTouch } from '../hooks/useIsTouch';
import { useJobAccess } from './remoteBrowser/jobAccess';
import { useJobPromptFocusStore } from '../stores/jobPromptFocusStore';

/**
 * How long to wait after a keystroke before searching.
 *
 * Every search with decorations walks the whole scrollback once to collect
 * matches to highlight (capped at TERMINAL_SEARCH_HIGHLIGHT_LIMIT), and this
 * terminal keeps 50k lines. One pass per keystroke on a full buffer is a
 * visible hitch; one pass per pause is not. Explicit next/previous flush the
 * pending timer instead of waiting for it.
 */
const SEARCH_DEBOUNCE_MS = 120;

/**
 * The agent-conversation side of the job's **coder terminal** — the pane the
 * job's agent works in. Present only on that pane: it opens on the formatted
 * conversation, drawn in place of the terminal body, and the job's [⋯] menu
 * moves it to the terminal and back. Every other terminal is a plain shell.
 *
 * "Formatted" means "this job's agent conversation, rendered" — the same
 * session the terminal shows raw, laid out as messages. (Internally the view
 * is still `'chat'`; it is not a label.) Both coders have a chat backend:
 * Claude Code as a stream-json process, Codex as one `codex exec` per turn on
 * the job's thread.
 *
 * The parent owns the attachment (it is server state, shared across panes and
 * devices) and every action that moves the process; the pane only reports
 * what the terminal is doing and which view is showing.
 */
export interface CoderChatProps {
  /** The channel the terminal belongs to. */
  ownerId: string;
  /** The job this is the coder terminal of — where a reply handed to the job lands, and whose [⋯] menu moves this pane. */
  jobId: string;
  /** Which coder the job runs in this terminal. */
  coder: CoderKind;
  /** Offer the other coder from the chat composer — the job's coder switch. Absent where the pane has no job. */
  coderSwitch?: { onSwitch: (to: CoderKind) => void };
  /**
   * `ownChoice` is this person's choice for this job, recorded from the menu or
   * by their own hand-back; without one the pane opens on Formatted.
   * `launchMode` is where the job was created to run its coder. The attachment
   * below is not this person's: it is channel state, the same for everyone
   * viewing the job. Nobody else's action moves this person's view.
   */
  ownChoice: 'chat' | 'terminal' | null;
  launchMode: 'chat' | 'terminal' | null | undefined;
  /** This person chose a view from the job's menu — remember it for this job. */
  onViewChosen: (view: 'chat' | 'terminal') => void;
  /** The menu moved this pane's view: bring it forward, if another tab is in front of it. */
  onReveal?: () => void;
  /**
   * Open the chat by default, without a click: a mirror when the coder's
   * claude is running, the job's own conversation when the shell is idle and
   * that conversation exists and is free — and nothing otherwise. The parent
   * decides the second case (it can list conversations); the pane only asks.
   *
   * The returned promise settles when the attempt is over, however it ended.
   * The pane shows NEITHER view until then — see `useCoderPaneSwitch` — so
   * "done, and nothing opened" has to be observable, not inferred from a flag
   * that flickers.
   */
  onAutoOpenChat: (offer: Exclude<ChatOffer, null>, state: TerminalPaneState) => Promise<void> | void;
  /** The chat session bound to this pane, if any — shared by everyone viewing the job. */
  attachment: ClaudeAttachment | null;
  /** A switch is in progress. */
  pending: boolean;
  error: string | null;
  onDismissError: () => void;
  /** Nothing is attached and the person wants the chat: watch the terminal's conversation, or start one here. */
  onOpenChat: (offer: Exclude<ChatOffer, null>, state: TerminalPaneState) => void;
  /**
   * Process only: stop the chat's process and continue the same conversation
   * in this terminal's shell. An explicit conversation action from the chat
   * pane's menu — not the job menu's Show terminal, which only moves
   * this person's view and leaves the conversation where it is.
   */
  onHandToTerminal: () => void;
  /** Mirror → process: stop the terminal's claude and continue the same conversation in the chat. */
  onTakeOver: () => void;
  onStartNew: () => void;
  onResume: (claudeSessionId: string) => void;
  onReattach: (claudeSessionId: string | null, settings?: { effort?: ClaudeEffortLevel; model?: string; permissionMode?: string }) => void;
}

interface TerminalViewportProps {
  terminalId: string;
  isActive: boolean;
  startupCommand?: string | null;
  /** Set on the job's coder terminal only. */
  coderChat?: CoderChatProps;
  /**
   * Where the pane's controls go when its host already has a bar — the job's
   * tool tab bar, whose tab names this terminal. The pane then draws no header
   * of its own: the activity pill and the terminal actions sit
   * in that one bar instead of stacking a second and third row under it.
   *
   *   - `undefined` — no host bar: the pane draws its own header.
   *   - `null`      — hosted, but not showing right now (another tab is
   *                   active, or the bar has not mounted): no controls at all.
   */
  headerSlot?: HTMLElement | null;
}

interface TerminalOutput {
  instanceId: string;
  data: string;
}

interface TerminalState extends TerminalPaneState {
  cwd: string;
}

const EMPTY_TERMINAL_STATE: TerminalState = {
  cwd: '~',
  isRunning: false,
  currentCommand: null,
  claude: null,
  claudeUnidentified: false,
  codex: null,
  codexUnidentified: false,
};

/** The server's state payload, whichever route it arrived by, as our state. */
function toTerminalState(raw: Partial<TerminalState> | null | undefined): TerminalState {
  if (!raw) return EMPTY_TERMINAL_STATE;
  return {
    cwd: raw.cwd || '~',
    isRunning: raw.isRunning || false,
    currentCommand: raw.currentCommand || null,
    claude: raw.claude ?? null,
    claudeUnidentified: raw.claudeUnidentified === true,
    codex: raw.codex ?? null,
    codexUnidentified: raw.codexUnidentified === true,
  };
}

/**
 * TerminalViewport displays a terminal session.
 *
 * Key architecture principles:
 * 1. Terminal sessions are OWNED BY THE SERVER (agent), not the client
 * 2. Multiple clients can view the same terminal session simultaneously
 * 3. When a client connects, it receives buffered output to reconstruct state
 * 4. The xterm instance is kept alive when hidden (tab switch) to avoid re-init
 */

/** The pane bar's icon buttons — Re-run, Find, Clear: one size, one quiet look. */
const ICON_BUTTON =
  'flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-slate-100';

export const TerminalViewport: React.FC<TerminalViewportProps> = ({
  terminalId,
  isActive: isPaneActive,
  startupCommand,
  coderChat,
  headerSlot,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  // Another member's browser job is read-only here (remoteBrowser/jobAccess.ts): its output shows, and nothing this
  // viewer does reaches the PTY — no input, no paste, no resize (the server refuses them all anyway).
  const { readOnly } = useJobAccess();
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  /** The terminal's actions on the server, or none for a read-only viewer. */
  const terminalApi = () => (readOnlyRef.current ? undefined : window.server?.terminal);
  // Which size this viewer reports, and which its xterm takes: its own,
  // measured, goes to the server; the xterm takes only the PTY's (the
  // snapshot's, then each `terminal:resized`, in stream order) — see PtySizeSync.
  // One per terminal: another terminal is another PTY.
  const ptySize = React.useMemo(() => new PtySizeSync({
    report: ({ cols, rows }) => {
      const api = terminalApi();
      if (!api) return false;
      console.log('[TerminalViewport] Sending resize:', cols, 'x', rows);
      api.resize(terminalId, cols, rows).catch((err: Error) => {
        console.debug('[TerminalViewport] resize failed:', err);
      });
      return true;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- terminalApi reads a ref
  }), [terminalId]);
  // While the screen snapshot from a connect is still being written (xterm
  // parses asynchronously), live output and PTY resizes that arrive are
  // queued here and applied in order once it has landed. Applying them
  // earlier would either interleave bytes into the snapshot or resize the
  // terminal under a half-parsed screen.
  const snapshotWriteInFlightRef = useRef(false);
  const deferredWhileSnapshotRef = useRef<Array<{ kind: 'output'; data: string } | { kind: 'resized'; cols: number; rows: number }>>([]);
  const fitAddonRef = useRef<FitAddon | null>(null);
  /**
   * This viewer's own size — what its container fits, as the fit addon
   * measures it. Never the xterm's `cols`/`rows`: those are the shared PTY's.
   * `null`: not measurable right now.
   */
  const measureOwnSize = (): TerminalSize | null => {
    try {
      return measuredTerminalSize(fitAddonRef.current?.proposeDimensions());
    } catch {
      return null; // No renderer to measure with yet.
    }
  };
  const reportOwnSize = (own: TerminalSize) => ptySize.reportOwn(own);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const isReadyRef = useRef(false);
  const hasConnectedRef = useRef(false);

  // One-shot transform applied to the next single soft-keyboard character,
  // used by the accessory bar's sticky-Ctrl modifier. When set, the next
  // 1-char onData payload is transformed (e.g. 'c' -> '\x03') instead of being
  // sent verbatim, then the transform is cleared and onConsumed() fires.
  const consumeNextCharRef = useRef<{
    transform: (char: string) => string;
    onConsumed?: () => void;
  } | null>(null);

  // Soft-keyboard text input bridge, attached on touch devices only. It owns
  // every path that turns typing into bytes there — see terminalTextInput.ts.
  const textInputRef = useRef<TerminalTextInput | null>(null);
  // Read inside the xterm init effect, which must not re-run (that tears down
  // and rebuilds the whole session) just because the pointer type changed.
  const isTouchRef = useRef(false);

  const [terminalState, setTerminalState] = useState<TerminalState>(EMPTY_TERMINAL_STATE);
  const [isInitialized, setIsInitialized] = useState(false);
  // Where the chat view puts its conversation menu — inside `controls` below.
  const [chatControlsSlot, setChatControlsSlot] = useState<HTMLSpanElement | null>(null);

  // The terminal is drawn in the app's palette (terminalTheme.ts), so a theme
  // change has to reach the canvas, which no class change can.
  const [themeId] = useTheme();
  useEffect(() => {
    const terminal = terminalRef.current;
    const container = containerRef.current;
    if (!terminal || !container) return;
    terminal.options.theme = terminalThemeFrom(paletteOf(container));
  }, [themeId, isInitialized]);
  // State, not only the ref: the chat-by-default effect must re-run once the
  // session's state has actually arrived, which a ref cannot trigger.
  const [stateKnown, setStateKnown] = useState(false);

  // ---------------------------------------------------------------------------
  // Which view the coder pane shows — a landing, then held; see
  // useCoderPaneSwitch (@runhq/ui), shared with the native job screen.
  // ---------------------------------------------------------------------------
  const paneSwitch = useCoderPaneSwitch(coderChat, terminalState, stateKnown);
  const { viewStatus, chatShown, settling } = paneSwitch;
  const attachment = coderChat?.attachment ?? null;
  // The chat, when attached, covers the terminal body. The xterm instance stays
  // mounted underneath (re-initialising it is what tab switches avoid) but is
  // not the active surface: it must not take focus or fit against a hidden box.
  // While the pane is still settling it is hidden the same way — the wrong view
  // must never be on screen, not even for the frame before the answer lands.
  const isActive = isPaneActive && viewStatus === 'terminal';
  /** The job this is the coder terminal of — read by the activation effect, which must not re-run on it. */
  const coderJobIdRef = useRef<string | null>(null);
  coderJobIdRef.current = coderChat?.jobId ?? null;
  const [reconnectTrigger, setReconnectTrigger] = useState(0);
  const [isScrolledUp, setIsScrolledUp] = useState(false);
  const isTouch = useIsTouch();
  // Mirrored into a ref for the xterm init effect, which reads it when the
  // terminal is built and must not re-run (that rebuilds the whole session)
  // just because the pointer type changed.
  useEffect(() => {
    isTouchRef.current = isTouch;
  }, [isTouch]);
  const isScrolledUpRef = useRef(false);
  const viewportRef = useRef<HTMLElement | null>(null);
  // RAF-based write batching: accumulate rapid output chunks and flush once
  // per animation frame instead of issuing hundreds of individual term.write()
  // calls per second. This dramatically reduces scroll-fighting during streaming.
  const pendingWriteRef = useRef('');
  const rafIdRef = useRef<number | null>(null);
  // Guard flag: prevents viewport scroll handler from racing with wheel/key handlers.
  // When a wheel-up or PageUp fires, the viewport scroll event fires immediately
  // after (from xterm updating scrollTop) and can produce inconsistent state.
  // This flag blocks that race for one animation frame.
  const ignoreViewportScrollRef = useRef(false);
  const setScrolledUpState = useCallback((scrolledUp: boolean) => {
    if (scrolledUp !== isScrolledUpRef.current) {
      isScrolledUpRef.current = scrolledUp;
      setIsScrolledUp(scrolledUp);
    }
  }, []);

  const checkIfAtBottom = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return true;
    return viewport.scrollHeight - (viewport.scrollTop + viewport.clientHeight) <= 5;
  }, []);

  // Safe write helper - checks terminal is truly ready before writing
  const safeWrite = useCallback((data: string, callback?: () => void) => {
    const term = terminalRef.current;
    if (!term || !isReadyRef.current) {
      return false;
    }
    try {
      const core = (term as any)._core;
      if (!core?.viewport || !core?._renderService) {
        return false;
      }
      term.write(data, callback);
      return true;
    } catch (e) {
      console.debug('[TerminalViewport] write failed:', e);
      return false;
    }
  }, []);

  const armNextChar = useCallback(
    (transform: (char: string) => string, onConsumed?: () => void) => {
      consumeNextCharRef.current = { transform, onConsumed };
    },
    []
  );

  const disarmNextChar = useCallback(() => {
    consumeNextCharRef.current = null;
  }, []);

  /**
   * Close the soft-keyboard text run: anything still pending goes to the PTY
   * and the bridge stops modelling the line. For every route that puts bytes
   * on the line without passing through the bridge.
   */
  const endTextRun = useCallback(() => {
    textInputRef.current?.endRun();
  }, []);

  /**
   * Deliver input bytes to the PTY, applying the accessory bar's one-shot
   * sticky-Ctrl transform if one is armed.
   *
   * Every path that produces input bytes funnels through here — xterm's own
   * onData and, on touch devices, the soft-keyboard text bridge — so the
   * modifier lands on whichever of them the next character arrives on. It used
   * to live inside onData, which stopped seeing typed characters once the
   * bridge began withholding them from xterm.
   */
  const deliverInput = useCallback(
    (data: string) => {
      const pending = consumeNextCharRef.current;
      if (pending && data.length === 1) {
        consumeNextCharRef.current = null;
        const transformed = pending.transform(data);
        terminalApi()?.sendInput(terminalId, transformed).catch(console.error);
        // Sticky-Ctrl dispatches a transformed soft-keyboard char, bypassing
        // xterm's onKey — so unlike the verbatim path below (which leaves
        // engagement signalling to onKey), we signal explicitly.
        terminalApi()?.signalUserInput(terminalId);
        pending.onConsumed?.();
        // What reached the line is a control byte, not the character the
        // bridge put in its field, so the run it was tracking is void.
        textInputRef.current?.abandonRun();
        return;
      }
      terminalApi()?.sendInput(terminalId, data).catch(console.error);
    },
    [terminalId]
  );

  // ---- Find in terminal -----------------------------------------------
  // The query, the toggles and the last reported counts live here because the
  // search addon is the only thing that can answer them, and only this
  // component holds it. TerminalSearchBar is purely presentational.
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchFocusToken, setSearchFocusToken] = useState(0);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchOptions, setSearchOptions] = useState<TerminalSearchOptions>(
    DEFAULT_TERMINAL_SEARCH_OPTIONS
  );
  const [searchResults, setSearchResults] = useState<TerminalSearchResults>(
    NO_TERMINAL_SEARCH_RESULTS
  );
  const searchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchResultsSubRef = useRef<{ dispose(): void } | null>(null);

  /**
   * Give the terminal a fresh search addon.
   *
   * Called once at startup, and again after Terminal.clear(). The re-attach is
   * not ceremony: the addon memoizes the buffer as strings and drops that cache
   * only on line feeds, cursor moves, resizes or a 15s idle — none of which
   * clear() fires. Searching a just-cleared terminal would otherwise match text
   * that is no longer on screen and select blank rows. The cache is private
   * with no public way to invalidate it; a new addon simply has none.
   *
   * Stable (empty deps) because the xterm init effect closes over it, and that
   * effect must not re-run — it owns the whole terminal session.
   */
  const attachSearchAddon = useCallback((terminal: Terminal) => {
    searchResultsSubRef.current?.dispose();
    searchAddonRef.current?.dispose();

    // The highlight limit is the addon's own cap on how many matches it will
    // decorate; describeMatches renders "1000+" rather than an exact total once
    // it is hit, so the two must agree.
    const addon = new SearchAddon({ highlightLimit: TERMINAL_SEARCH_HIGHLIGHT_LIMIT });
    terminal.loadAddon(addon);
    searchResultsSubRef.current = addon.onDidChangeResults(({ resultIndex, resultCount }) => {
      // The addon re-runs its scan 200ms after every burst of output, so this
      // fires steadily on a busy terminal. Keep the previous object when
      // nothing changed — a fresh one would re-render the bar at that rate.
      setSearchResults((prev) =>
        prev.resultIndex === resultIndex && prev.resultCount === resultCount
          ? prev
          : { resultIndex, resultCount }
      );
    });
    searchAddonRef.current = addon;
  }, []);

  const cancelPendingSearch = useCallback(() => {
    if (searchDebounceRef.current) {
      clearTimeout(searchDebounceRef.current);
      searchDebounceRef.current = null;
    }
  }, []);

  /**
   * Open the find bar, or re-focus it if it is already open.
   *
   * Stable (empty deps) because the xterm init effect closes over it, and that
   * effect must not re-run — re-running it tears down and rebuilds the whole
   * terminal session.
   */
  const openSearch = useCallback(() => {
    setSearchOpen(true);
    setSearchFocusToken((token) => token + 1);
  }, []);

  const closeSearch = useCallback(() => {
    cancelPendingSearch();
    setSearchOpen(false);
    setSearchResults(NO_TERMINAL_SEARCH_RESULTS);
    // Dropping the decorations also drops the addon's cached term, which is
    // what stops it re-running a whole-buffer scan 200ms after every burst of
    // output for the rest of the session.
    searchAddonRef.current?.clearDecorations();
    terminalRef.current?.clearSelection();
    terminalRef.current?.focus();
  }, [cancelPendingSearch]);

  /**
   * Run one search against the addon.
   *
   * `incremental` is the as-you-type mode: it keeps the current match while it
   * still matches the growing term instead of jumping to the next one on every
   * keystroke. It only affects findNext — xterm's addon ignores it going
   * backwards, so previous is always a real step.
   */
  const runSearch = useCallback(
    (
      query: string,
      options: TerminalSearchOptions,
      direction: 'next' | 'previous',
      incremental: boolean
    ) => {
      const addon = searchAddonRef.current;
      if (!addon) return;

      // Nothing to search for, or a regex that will not compile: clear rather
      // than hand the addon a term it would throw on.
      if (query.length === 0 || !isValidSearchQuery(query, options)) {
        addon.clearDecorations();
        terminalRef.current?.clearSelection();
        setSearchResults(NO_TERMINAL_SEARCH_RESULTS);
        return;
      }

      const searchOpts = {
        ...effectiveSearchOptions(options),
        // Read at search time, so a search after a theme change is drawn in the new palette.
        decorations: containerRef.current ? terminalSearchDecorationsFrom(paletteOf(containerRef.current)) : undefined,
        incremental,
      };
      try {
        if (direction === 'next') {
          addon.findNext(query, searchOpts);
        } else {
          addon.findPrevious(query, { ...searchOpts, incremental: false });
        }
      } catch (e) {
        console.debug('[TerminalViewport] search failed:', e);
      }
    },
    []
  );

  // The connect/reconnect effect has to restart a search after it clears the
  // buffer, but it must NOT depend on the query — re-running that effect on a
  // keystroke would re-enter the connect handshake. A ref carries the current
  // search across without becoming a dependency.
  const searchStateRef = useRef({
    open: searchOpen,
    query: searchQuery,
    options: searchOptions,
  });
  searchStateRef.current = { open: searchOpen, query: searchQuery, options: searchOptions };

  /**
   * Re-establish search against a buffer that was just emptied.
   *
   * Both callers reach `Terminal.clear()`, which leaves the addon's line cache
   * describing rows that no longer exist (see attachSearchAddon), so the addon
   * is replaced rather than reused. Re-running the query afterwards is what
   * re-arms the addon's own live re-highlighting: it only tracks new output
   * while it holds a cached term, and a fresh addon holds none.
   */
  const restartSearchOnClearedBuffer = useCallback(
    (terminal: Terminal) => {
      attachSearchAddon(terminal);
      setSearchResults(NO_TERMINAL_SEARCH_RESULTS);
      const { open, query, options } = searchStateRef.current;
      if (open) {
        cancelPendingSearch();
        runSearch(query, options, 'next', true);
      }
    },
    [attachSearchAddon, cancelPendingSearch, runSearch]
  );

  const handleFindNext = useCallback(() => {
    cancelPendingSearch();
    runSearch(searchQuery, searchOptions, 'next', false);
  }, [cancelPendingSearch, runSearch, searchQuery, searchOptions]);

  const handleFindPrevious = useCallback(() => {
    cancelPendingSearch();
    runSearch(searchQuery, searchOptions, 'previous', false);
  }, [cancelPendingSearch, runSearch, searchQuery, searchOptions]);

  // Search as the query or the toggles change, once typing pauses. The cleanup
  // is what cancels the previous keystroke's timer.
  useEffect(() => {
    if (!searchOpen) return;
    searchDebounceRef.current = setTimeout(() => {
      searchDebounceRef.current = null;
      runSearch(searchQuery, searchOptions, 'next', true);
    }, SEARCH_DEBOUNCE_MS);
    return cancelPendingSearch;
  }, [searchOpen, searchQuery, searchOptions, runSearch, cancelPendingSearch]);

  const handleScrollPages = useCallback((delta: number) => {
    const term = terminalRef.current;
    if (!term) return;
    term.scrollPages(delta);
    setScrolledUpState(!checkIfAtBottom());
  }, [setScrolledUpState, checkIfAtBottom]);

  const handleScrollToBottom = useCallback(() => {
    terminalRef.current?.scrollToBottom();
    setScrolledUpState(false);
  }, [setScrolledUpState]);

  // Initialize xterm instance - only depends on terminalId
  // The terminal stays alive when switching tabs (hidden but not destroyed)
  useEffect(() => {
    if (!containerRef.current) return;

    let terminal: Terminal | null = null;
    let fitAddon: FitAddon | null = null;
    let webglRenderer: { dispose(): void } | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let cancelled = false;
    let retryCount = 0;
    let pasteHandler: ((e: ClipboardEvent) => void) | null = null;
    let viewportEl: HTMLElement | null = null;
    let handleViewportScroll: (() => void) | null = null;

    let dimensionObserver: ResizeObserver | null = null;
    let textInput: TerminalTextInput | null = null;
    let textInputBufferSub: { dispose(): void } | null = null;

    const initTerminal = async () => {
      if (cancelled || !containerRef.current) return;

      const container = containerRef.current;
      if (container.offsetWidth <= 0 || container.offsetHeight <= 0) {
        retryCount++;
        if (retryCount < 50) {
          setTimeout(initTerminal, 10);
        } else {
          // Container still has zero dimensions (likely display:none).
          // Use a ResizeObserver to retry when it becomes visible.
          console.log('[TerminalViewport] Container has zero dimensions, waiting for resize...');
          dimensionObserver = new ResizeObserver((entries) => {
            for (const entry of entries) {
              if (entry.contentRect.width > 0 && entry.contentRect.height > 0) {
                console.log('[TerminalViewport] Container now has dimensions, retrying init');
                dimensionObserver?.disconnect();
                dimensionObserver = null;
                retryCount = 0;
                initTerminal();
                break;
              }
            }
          });
          dimensionObserver.observe(container);
        }
        return;
      }

      // Wait for fonts to load before initializing terminal
      // This ensures fit() calculates correct character cell dimensions
      try {
        await document.fonts.ready;
        // Also explicitly load the terminal font to ensure it's available
        await document.fonts.load('13px "JetBrains Mono"').catch(() => {
          // Font might not exist, fallback fonts will be used
        });
      } catch (e) {
        // Fonts API not available, continue anyway
      }

      if (cancelled) return;

      terminal = new Terminal({
        theme: terminalThemeFrom(paletteOf(container)),
        minimumContrastRatio: TERMINAL_MINIMUM_CONTRAST_RATIO,
        fontFamily: 'JetBrains Mono, Menlo, Monaco, Consolas, monospace',
        fontSize: RUNHQ_FONT_SIZE,
        lineHeight: 1.4,
        cursorBlink: false,
        cursorStyle: 'block',
        scrollback: 50000,
        allowProposedApi: true,
        disableStdin: readOnlyRef.current,
      });

      fitAddon = new FitAddon();
      terminal.loadAddon(fitAddon);

      attachSearchAddon(terminal);

      webglRenderer = attachWebglRenderer(terminal);

      try {
        terminal.open(container);
      } catch (e) {
        console.error('[TerminalViewport] Failed to open terminal:', e);
        return;
      }

      // Enable clipboard support
      // Ctrl+Shift+C to copy, Ctrl+Shift+V to paste (standard terminal shortcuts)
      // Also Ctrl+C copies if there's a selection (otherwise sends SIGINT)
      // On Mac, Cmd+C/Cmd+V work as well
      terminal.attachCustomKeyEventHandler((event) => {
        if (!terminal) return true; // Guard against null terminal
        const isMac = isMacPlatform();

        // Cmd+F (Mac) / Ctrl+Shift+F - Find in terminal.
        // preventDefault is the whole point on Mac: xterm does not map Cmd
        // chords to bytes, so without it the browser answers Cmd+F with its own
        // find bar, which can only search the DOM and an xterm canvas has no
        // DOM text in it. stopPropagation because we have fully handled the key
        // and nothing above should see it too.
        if (isFindShortcut(event, isMac)) {
          event.preventDefault();
          event.stopPropagation();
          openSearch();
          return false;
        }

        // Ctrl+Shift+C or Cmd+C (Mac) - Copy
        if ((event.ctrlKey && event.shiftKey && event.key === 'C') || (isMac && event.metaKey && event.key === 'c')) {
          const selection = terminal.getSelection();
          if (selection) {
            navigator.clipboard.writeText(selection);
          }
          return false; // Prevent default
        }
        // Ctrl+C - Copy if selection exists, otherwise let it through as SIGINT
        if (event.ctrlKey && !event.shiftKey && event.key === 'c' && event.type === 'keydown') {
          const selection = terminal.getSelection();
          if (selection) {
            navigator.clipboard.writeText(selection);
            return false;
          }
        }
        // Ctrl+V / Ctrl+Shift+V / Cmd+V - suppress the raw key (0x16) but let the
        // browser fire its native paste event, which xterm handles once via its paste listener.
        if (((event.ctrlKey && event.key.toLowerCase() === 'v') || (isMac && event.metaKey && event.key === 'v')) && event.type === 'keydown') {
          return false;
        }
        // The app's navigation chords — Ctrl+Shift+Left/Right (tool tabs) and
        // Alt+Up/Down (jobs) — are withheld from the shell and left to bubble
        // to the document.
        if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey
          && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
          return false;
        }
        if (event.altKey && !event.ctrlKey && !event.shiftKey && !event.metaKey
          && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
          return false;
        }
        // Ctrl+Shift+L - the app's chat shortcut. xterm would otherwise send it
        // on as plain ^L and clear the screen behind the chat sidebar, so the
        // key is withheld from the shell and left to bubble to the document.
        if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === 'l') {
          return false;
        }
        // The soft-keyboard text bridge owns text input where it is attached:
        // it withholds printable keys from xterm and delivers them, reconciled
        // against what the field already sent, from the textarea instead. Last,
        // so the app's own chords above still win.
        const bridge = textInputRef.current;
        if (bridge && !bridge.handleKeyEvent(event)) {
          return false;
        }

        return true; // Let all other keys through
      });

      // ---------------------------------------------------------------------
      // Soft-keyboard text input (touch devices).
      //
      // Dictation, autocorrect, predictive text and swipe typing all REVISE
      // text after inserting it. xterm forwards each revision as more
      // characters instead of as a correction, so dictating "test" on iOS
      // arrives at the PTY as "ttestesttest". The bridge reconciles the
      // textarea against what it has already delivered and sends only the
      // difference; see terminalTextInput.ts for the mechanism and the
      // invariant it keeps. Hardware keyboards never revise, so desktop stays
      // on xterm's own path untouched.
      //
      // Bound to the terminal's own lifetime rather than to an isTouch effect:
      // the bridge holds xterm's textarea, and a reconnect replaces it. A
      // pointer-type change therefore takes effect at the next terminal init.
      // ---------------------------------------------------------------------
      if (isTouchRef.current && terminal.textarea) {
        textInput = new TerminalTextInput({
          textarea: terminal.textarea,
          send: deliverInput,
          signalUserInput: () => terminalApi()?.signalUserInput(terminalId),
          // xterm scrolls to the bottom on input it handles itself; text this
          // bridge delivers never reaches that path.
          onDeliver: handleScrollToBottom,
        });
        textInputRef.current = textInput;
        // Switching to or from the alternate screen throws the line away, so
        // nothing on the new one is the run's to retract.
        textInputBufferSub = terminal.buffer.onBufferChange(() => textInput?.endRun());
      }

      // Right-click paste
      container.addEventListener('contextmenu', async (e) => {
        e.preventDefault();
        try {
          const text = await navigator.clipboard.readText();
          if (text) {
            terminalApi()?.sendInput(terminalId, text).catch(console.error);
            terminalApi()?.signalUserInput(terminalId);
          }
        } catch {
          // Clipboard read failed
        }
      });

      // Handle paste event at document level - xterm intercepts paste on the terminal element
      // so we need to catch it before it gets there for images
      const handleDocumentPaste = async (e: ClipboardEvent) => {
        console.log('[TerminalViewport] Paste event fired, target:', e.target);

        // Check if paste target is inside our terminal container
        const target = e.target as HTMLElement;
        const isInContainer = container.contains(target);
        console.log('[TerminalViewport] Is in container:', isInContainer, 'container:', container, 'target:', target);

        if (!isInContainer) {
          return;
        }

        const items = e.clipboardData?.items;
        console.log('[TerminalViewport] Clipboard items:', items?.length, 'types:', items ? Array.from(items).map(i => i.type) : 'none');
        if (!items) return;

        // Check for images first
        for (const item of items) {
          if (item.type.startsWith('image/')) {
            console.log('[TerminalViewport] Image detected in paste, uploading...');
            e.preventDefault();
            e.stopPropagation();
            const blob = item.getAsFile();
            if (blob) {
              // The upload types a path onto the line; the paste itself is
              // cancelled above, so no input event reports it to the bridge.
              textInputRef.current?.endRun();
              if (readOnlyRef.current) return;
              uploadImageToTerminal(terminalId, blob, item.type).catch((err) =>
                console.error('[TerminalViewport] Image upload error:', err)
              );
              return;
            }
          }
        }
        // Text paste is handled by xterm natively (via terminal.onData) — we
        // don't interfere with the byte delivery, but we DO signal user input
        // here, because onData itself is not a user-engagement signal (it
        // also fires for xterm auto-responses to PTY queries).
        terminalApi()?.signalUserInput(terminalId);
      };

      pasteHandler = handleDocumentPaste;
      document.addEventListener('paste', handleDocumentPaste, true); // Use capture phase
      console.log('[TerminalViewport] Paste handler registered for terminal:', terminalId);

      // Calculate expected columns from container dimensions
      // Monospace font character width is approximately fontSize * 0.6
      const CHAR_WIDTH_ESTIMATE = RUNHQ_FONT_SIZE * 0.6;
      const MIN_EXPECTED_RATIO = 0.6; // cols must be at least 60% of expected

      const validateDimensions = (cols: number, rows: number): boolean => {
        // Calculate expected columns based on container width
        // Subtract padding (p-2 = 8px each side = 16px total)
        const availableWidth = container.offsetWidth - 16;
        const expectedCols = Math.floor(availableWidth / CHAR_WIDTH_ESTIMATE);

        // If calculated cols is way less than expected, layout isn't stable
        if (cols < expectedCols * MIN_EXPECTED_RATIO) {
          console.log(`[TerminalViewport] Dimensions invalid: got ${cols} cols, expected ~${expectedCols} (container width: ${container.offsetWidth}px)`);
          return false;
        }
        return true;
      };

      terminalRef.current = terminal;
      fitAddonRef.current = fitAddon;

      viewportEl = container.querySelector('.xterm-viewport') as HTMLElement | null;
      viewportRef.current = viewportEl;

      // Viewport scroll handler: the single source of truth for isScrolledUp.
      // Shows the scroll-to-bottom button whenever the viewport is not at the
      // bottom, regardless of input method (wheel, touch, keyboard, or new
      // content arriving). Programmatic scrolls (scrollToBottom, ydisp restore)
      // set ignoreViewportScrollRef before firing to prevent false positives.
      handleViewportScroll = () => {
        if (ignoreViewportScrollRef.current) return;
        const atBottom = checkIfAtBottom();
        if (atBottom && isScrolledUpRef.current) {
          setScrolledUpState(false);
        } else if (!atBottom && !isScrolledUpRef.current) {
          setScrolledUpState(true);
        }
      };
      viewportEl?.addEventListener('scroll', handleViewportScroll, { passive: true });

      // terminal.onData fires for BOTH real keystrokes/paste AND xterm's
      // auto-responses to PTY queries (DA, DSR, cursor position, focus
      // reports, …). The two have different concerns:
      //
      //  (a) Byte delivery to the PTY: most onData bytes should go through,
      //      but replayed-buffer auto-responses are duplicates of responses
      //      already sent live, and forwarding them garbles the shell prompt.
      //      The TERMINAL_RESPONSE_RE filter discards the cheap, common
      //      response classes — incomplete but defends against the loudest
      //      offenders.
      //
      //  (b) User-engagement signalling: never inferred from this channel.
      //      onData cannot reliably distinguish keystrokes from auto-
      //      responses by inspecting bytes, and every new xterm/shell-prompt
      //      query is a future regression. We signal user input explicitly
      //      from onKey + paste handlers via terminal:user_input — the only
      //      WS message the server treats as a re-engagement event.
      const TERMINAL_RESPONSE_RE = /^\x1b\[\??[\d;]*[cn]$/;
      terminal.onData((data) => {
        if (TERMINAL_RESPONSE_RE.test(data)) return;
        // Drop leaked pointer-tracking reports. xterm keeps emitting mouse
        // reports for as long as a DEC mouse mode is active; when an app exits
        // dirtily without disabling it, those reports reach the shell prompt,
        // which echoes the raw bytes back as endless "jibberish" on every mouse
        // move/scroll. Only an alt-screen TUI legitimately consumes the mouse,
        // so suppress these whenever we're in the normal screen buffer.
        if (terminal && terminal.buffer.active.type !== 'alternate' && isPointerTrackingReport(data)) {
          return;
        }
        deliverInput(data);
      });

      // Real user engagement signal — onKey fires only for keyboard input,
      // never for xterm auto-responses.
      terminal.onKey(() => {
        terminalApi()?.signalUserInput(terminalId);
      });

      // Debounced resize - prevents sending multiple resize calls during layout transitions
      let resizeTimeout: ReturnType<typeof setTimeout> | null = null;

      const handleResize = () => {
        if (!isReadyRef.current) return;
        // Until the session is attached, the size travels with the connect
        // itself (a fresh fit is taken right before it); a resize sent from
        // here first would be a second round trip for the same dimensions.
        if (!hasConnectedRef.current) return;
        if (container.offsetWidth <= 0 || container.offsetHeight <= 0) return; // Skip if hidden

        // Clear any pending resize
        if (resizeTimeout) {
          clearTimeout(resizeTimeout);
        }

        // Debounce resize by 100ms to let layout settle
        resizeTimeout = setTimeout(() => {
          if (cancelled) return;
          const own = measureOwnSize();
          // Validate dimensions against expected based on container size
          if (!own || !validateDimensions(own.cols, own.rows)) return;
          reportOwnSize(own);
        }, 100);
      };

      // Wait for xterm to be fully ready
      const readyCheck = setInterval(() => {
        if (cancelled) {
          clearInterval(readyCheck);
          return;
        }
        try {
          const core = (terminal as any)._core;
          if (core?._renderService && core?.viewport) {
            clearInterval(readyCheck);
            isReadyRef.current = true;
            setIsInitialized(true);

            // Retry viewport element lookup if it wasn't found earlier.
            // This ensures the scroll listener is attached on all platforms (esp. mobile).
            if (!viewportEl && handleViewportScroll) {
              viewportEl = container.querySelector('.xterm-viewport') as HTMLElement | null;
              viewportRef.current = viewportEl;
              if (viewportEl) {
                viewportEl.addEventListener('scroll', handleViewportScroll, { passive: true });
              }
            }

            // DO NOT send initial resize here!
            // Trust the server's default 120x30 dimensions.
            // The "fit on activate" effect will send correct dimensions when tab is visible.
            // This prevents the race condition where wrong dimensions are sent during layout.
            console.log('[TerminalViewport] Terminal ready - NOT sending initial resize (trusting server default)');

            resizeObserver = new ResizeObserver(handleResize);
            resizeObserver.observe(container);
          }
        } catch (e) {
          // Not ready yet
        }
      }, 20);

      setTimeout(() => {
        clearInterval(readyCheck);
        if (!isReadyRef.current && !cancelled) {
          console.warn('[TerminalViewport] Terminal never became fully ready');
          setIsInitialized(true);
        }
      }, 2000);
    };

    setTimeout(initTerminal, 20);

    return () => {
      cancelled = true;
      isReadyRef.current = false;
      hasConnectedRef.current = false;
      if (viewportEl && handleViewportScroll) {
        viewportEl.removeEventListener('scroll', handleViewportScroll);
      }
      resizeObserver?.disconnect();
      dimensionObserver?.disconnect();
      searchResultsSubRef.current?.dispose();
      searchResultsSubRef.current = null;
      if (textInputRef.current === textInput) {
        textInputRef.current = null;
      }
      textInputBufferSub?.dispose();
      textInputBufferSub = null;
      textInput?.dispose();
      textInput = null;
      if (pasteHandler) {
        document.removeEventListener('paste', pasteHandler, true);
      }
      webglRenderer?.dispose();
      webglRenderer = null;
      if (terminal) {
        try {
          terminal.dispose();
        } catch (e) {
          // Ignore dispose errors
        }
      }
      terminalRef.current = null;
      fitAddonRef.current = null;
      searchAddonRef.current = null;
      viewportRef.current = null;
      setIsInitialized(false);
      // A new terminalId is a different session; its scrollback has nothing to
      // do with whatever was being searched in the last one.
      setSearchOpen(false);
      setSearchQuery('');
      setSearchResults(NO_TERMINAL_SEARCH_RESULTS);
    };
  }, [terminalId, setScrolledUpState, checkIfAtBottom, openSearch, attachSearchAddon]); // Only terminal identity and stable helpers

  // Track connection error state
  const [connectionError, setConnectionError] = useState<string | null>(null);

  // Connect to server and replay buffered output, then subscribe to live events
  useEffect(() => {
    if (!isInitialized) return;

    // Torn-down guard. connectAndSubscribe() registers the live output/state/
    // resize subscriptions only AFTER an `await …connect()`. Without this flag,
    // an effect re-run during that await window (e.g. a WS reconnect bumping
    // reconnectTrigger) runs cleanup first — but the in-flight run then still
    // subscribes, and cleanup has already passed over the still-undefined unsub
    // handles. That leaks an onOutput handler that is never removed; a second
    // run adds another, so every PTY chunk is written to xterm twice (duplicate
    // output, and a single keystroke's echo renders as "yy"). Mirrors the
    // `cancelled` guard the sibling xterm-init effect already uses.
    let cancelled = false;

    let unsubOutput: (() => void) | undefined;
    let unsubState: (() => void) | undefined;
    let unsubResized: (() => void) | undefined;

    const isReconnect = reconnectTrigger > 0 && hasConnectedRef.current;

    // The live-event appliers are bound once the subscriptions exist (below);
    // the snapshot's write callback drains what they deferred, in order.
    const appliers: { output?: (data: string) => void; resized?: (cols: number, rows: number) => void } = {};
    const releaseDeferredWhileSnapshot = () => {
      snapshotWriteInFlightRef.current = false;
      const deferred = deferredWhileSnapshotRef.current.splice(0);
      for (const op of deferred) {
        if (op.kind === 'output') appliers.output?.(op.data);
        else appliers.resized?.(op.cols, op.rows);
      }
    };

    const connectAndSubscribe = async () => {
      if (isReconnect) {
        // WS reconnected — clear stale output and re-sync from server buffer
        console.log('[TerminalViewport] WS reconnected, re-syncing terminal');
        const term = terminalRef.current;
        if (term) {
          term.clear();
          // Same buffer reset as the Clear button, and for the same reason: the
          // replayed buffer is a different scrollback, so the old addon's cached
          // lines and the counts on screen are both stale. Doing it here rather
          // than after the replay also keeps it honest if connect() fails.
          restartSearchOnClearedBuffer(term);
        }
        hasConnectedRef.current = false;
      }

      // Only connect once per terminal instance
      if (hasConnectedRef.current) {
        // Already connected, just ensure subscriptions are active
        return;
      }

      try {
        // Attach with this viewer's size so the server can size the PTY for it
        // in the same exchange. Unmeasurable: connect without one — the server
        // counts this viewer at the PTY's until the activate/resize paths can.
        const fitted = ptySize.attach(measureOwnSize());
        const result = await window.server?.terminal?.connect(terminalId, fitted);

        // Effect was torn down while connect() was in flight — do NOT replay or
        // subscribe. Cleanup already ran (and couldn't remove subscriptions that
        // didn't exist yet); registering them now would leak a live handler that
        // outlives this run and doubles all future output.
        if (cancelled) return;

        // Handle connection failure (e.g., session not found after server restart)
        if (!result?.success) {
          const errorMsg = result?.error || 'Failed to connect to terminal session';
          console.error(`[TerminalViewport] Connect failed: ${errorMsg}`);
          setConnectionError(errorMsg);
          // Don't set hasConnectedRef - allow retry
          return;
        }

        // Connection successful
        setConnectionError(null);
        const snapshotSize = ptySize.attached(result);

        if (result.outputBuffer !== undefined) {
          // The server sends the session's current SCREEN (a serialized
          // snapshot at its PTY size), not the raw byte history: writing it
          // into a reset xterm of that size reproduces the display exactly,
          // and the live output that follows splices after it. If the PTY is
          // then sized for this viewer, the server says so with a
          // `terminal:resized` — handled below like any other viewer's resize,
          // once the snapshot has landed — and xterm reflows locally.
          const terminal = terminalRef.current;
          if (terminal) {
            terminal.reset();
            if (snapshotSize && (terminal.cols !== snapshotSize.cols || terminal.rows !== snapshotSize.rows)) {
              console.log(`[TerminalViewport] Writing the screen at its PTY size ${snapshotSize.cols}x${snapshotSize.rows}`);
              terminal.resize(snapshotSize.cols, snapshotSize.rows);
            }
            console.log(`[TerminalViewport] Writing ${result.outputBuffer.length}-byte screen snapshot at ${terminal.cols}x${terminal.rows}`);
            snapshotWriteInFlightRef.current = true;
            const landed = safeWrite(result.outputBuffer, () => {
              // Guard against the viewport scroll handler misinterpreting
              // this programmatic scroll as the user scrolling up.
              ignoreViewportScrollRef.current = true;
              terminal.scrollToBottom();
              requestAnimationFrame(() => { ignoreViewportScrollRef.current = false; });
              releaseDeferredWhileSnapshot();
            });
            if (!landed) releaseDeferredWhileSnapshot();
          }
        }

        // Update state if provided
        if (result?.state) {
          setTerminalState(toTerminalState(result.state));
        }

        hasConnectedRef.current = true;
        setStateKnown(true);
      } catch (err) {
        console.error('[TerminalViewport] Connect exception:', err);
        setConnectionError(String(err));
      }

      // Subscribe to live output events.
      // RAF-batched: accumulate rapid chunks and flush once per animation frame
      // instead of issuing hundreds of individual term.write() calls per second.
      // This dramatically reduces scroll-fighting during Claude Code streaming.
      const applyOutput = (data: string) => {
        pendingWriteRef.current += data;
        if (rafIdRef.current === null) {
          rafIdRef.current = requestAnimationFrame(() => {
            rafIdRef.current = null;
            const data = pendingWriteRef.current;
            if (!data) return;
            pendingWriteRef.current = '';

            const terminal = terminalRef.current;
            if (!terminal) return;

            // When user is scrolled up: save viewport position before writing.
            // xterm's circular buffer recycling decrements ydisp by 1 per new line
            // when the scrollback is full, which slowly drifts the viewport toward
            // the top. We counteract this by snapshotting ydisp before the write
            // and restoring it after, so the viewport stays on the same content.
            const buf = (terminal as any)._core?.bufferService;
            const wasScrolledUp = isScrolledUpRef.current;
            const savedYdisp = wasScrolledUp ? buf?.buffer?.ydisp : undefined;

            safeWrite(data, () => {
              if (!terminal) return;
              if (!wasScrolledUp) {
                // Following mode: always scroll to bottom after write.
                // Set guard flag to prevent the viewport scroll handler from
                // misinterpreting this programmatic scroll as user scrolling up
                // (race: xterm updates scrollTop → scroll event fires →
                // checkIfAtBottom returns false before DOM settles → falsely
                // sets isScrolledUp = true → next write locks viewport position).
                ignoreViewportScrollRef.current = true;
                terminal.scrollToBottom();
                requestAnimationFrame(() => {
                  ignoreViewportScrollRef.current = false;
                });
              } else if (savedYdisp !== undefined && buf?.buffer) {
                // Scrolled up: restore ydisp if xterm's buffer recycling changed it.
                // Clamp to valid range to avoid out-of-bounds.
                const b = buf.buffer;
                const clampedYdisp = Math.min(savedYdisp, b.ybase);
                if (b.ydisp !== clampedYdisp) {
                  b.ydisp = clampedYdisp;
                  // Guard viewport scroll handler: refresh() can trigger a
                  // scroll event, and the stale DOM scrollTop might cause
                  // checkIfAtBottom() to return true → clearing isScrolledUp.
                  ignoreViewportScrollRef.current = true;
                  terminal.refresh(0, terminal.rows - 1);
                  requestAnimationFrame(() => {
                    ignoreViewportScrollRef.current = false;
                  });
                }
              }
            });
          });
        }
      };

      appliers.output = applyOutput;
      unsubOutput = window.server?.terminal?.onOutput((output: TerminalOutput) => {
        if (output.instanceId !== terminalId) return;
        if (snapshotWriteInFlightRef.current) {
          deferredWhileSnapshotRef.current.push({ kind: 'output', data: output.data });
          return;
        }
        applyOutput(output.data);
      });

      // Subscribe to state changes — the flat payload carries the fields
      // beside `instanceId`.
      unsubState = window.server?.terminal?.onStateChanged((state: Partial<TerminalState> & { instanceId: string }) => {
        if (state.instanceId !== terminalId) return;
        setTerminalState(toTerminalState(state));
      });

      // Subscribe to PTY resize events from the server.
      // When multiple users are connected, the server resizes the PTY to the min
      // dimensions across all viewers. We must resize our local xterm to match,
      // otherwise TUI apps (Claude Code, vim) redraw for the new PTY size but our
      // xterm interprets those escape sequences at the wrong width → garbled output.
      const applyResized = (cols: number, rows: number) => {
        const terminal = terminalRef.current;
        if (!terminal || !isReadyRef.current) return;
        if (terminal.cols !== cols || terminal.rows !== rows) {
          console.log(`[TerminalViewport] Server PTY resized to ${cols}x${rows}, syncing local xterm`);
          // Output produced at the OLD width must be parsed at the old width:
          // write what is pending first and resize in its callback. xterm
          // fires that callback synchronously right after the chunk, before
          // the next queued chunk, so nothing written later lands in between;
          // resizing immediately would apply to the still-queued bytes.
          const pending = pendingWriteRef.current;
          if (pending) {
            if (rafIdRef.current !== null) {
              cancelAnimationFrame(rafIdRef.current);
              rafIdRef.current = null;
            }
            pendingWriteRef.current = '';
            if (safeWrite(pending, () => terminal.resize(cols, rows))) return;
          }
          terminal.resize(cols, rows);
        }
      };
      appliers.resized = applyResized;
      unsubResized = window.server?.terminal?.onResized?.((data: { instanceId: string; cols: number; rows: number }) => {
        if (data.instanceId !== terminalId) return;
        ptySize.announced({ cols: data.cols, rows: data.rows });
      });
      // From here the PTY's size is applied in stream order: after a snapshot
      // still being written, with the output deferred alongside it.
      ptySize.streaming(({ cols, rows }) => {
        if (snapshotWriteInFlightRef.current) {
          deferredWhileSnapshotRef.current.push({ kind: 'resized', cols, rows });
          return;
        }
        applyResized(cols, rows);
      });
    };

    connectAndSubscribe();

    return () => {
      cancelled = true;
      unsubOutput?.();
      unsubState?.();
      unsubResized?.();
      ptySize.detach();
      // Cancel any pending RAF write batch
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      pendingWriteRef.current = '';
      snapshotWriteInFlightRef.current = false;
      deferredWhileSnapshotRef.current = [];
      // Notify server we stopped viewing this terminal so our dimension entry
      // is removed from the shared min-size calculation. Without this, stale
      // entries accumulate and can shrink the PTY for remaining viewers.
      window.server?.terminal?.disconnect(terminalId);
    };
  }, [terminalId, isInitialized, safeWrite, reconnectTrigger, restartSearchOnClearedBuffer, deliverInput, handleScrollToBottom]);

  // Re-sync terminal when WebSocket reconnects
  useEffect(() => {
    const unsubConnected = window.server?.connection?.onConnected(() => {
      console.log('[TerminalViewport] WS reconnected, triggering terminal re-sync');
      setReconnectTrigger(prev => prev + 1);
    });
    return () => {
      unsubConnected?.();
    };
  }, []);

  // Refresh terminal rendering when browser tab regains visibility (alt-tab back).
  // A lost WebGL context is NOT recovered here — refresh() draws through the
  // same dead context; attachWebglRenderer handles that by falling back.
  useEffect(() => {
    if (!isInitialized) return;

    const handleVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      const terminal = terminalRef.current;
      if (!terminal || !isReadyRef.current) return;
      // Force full redraw
      terminal.refresh(0, terminal.rows - 1);
      // The window may have been resized while hidden.
      const own = hasConnectedRef.current && containerRef.current &&
        containerRef.current.offsetWidth > 0 && containerRef.current.offsetHeight > 0 ? measureOwnSize() : null;
      if (own) reportOwnSize(own);
    };

    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [isInitialized]);

  // Measure this viewer when it becomes active (visible) and tell the server.
  useEffect(() => {
    if (isActive && isInitialized && fitAddonRef.current && containerRef.current) {
      const container = containerRef.current;
      let retryCount = 0;
      let cancelled = false;

      // Calculate expected columns from container dimensions
      const CHAR_WIDTH_ESTIMATE = RUNHQ_FONT_SIZE * 0.6;
      const MIN_EXPECTED_RATIO = 0.6;

      const validateDimensions = (cols: number): boolean => {
        const availableWidth = container.offsetWidth - 16; // subtract padding
        const expectedCols = Math.floor(availableWidth / CHAR_WIDTH_ESTIMATE);
        if (cols < expectedCols * MIN_EXPECTED_RATIO) {
          console.log(`[TerminalViewport] Dimensions invalid on activate: got ${cols} cols, expected ~${expectedCols}`);
          return false;
        }
        return true;
      };

      const tryFitAndResize = async () => {
        if (cancelled) return;

        // Wait for fonts before measuring
        try {
          await document.fonts.ready;
        } catch (e) {
          // Continue if fonts API not available
        }

        if (cancelled) return;

        // Check if container has valid dimensions
        if (container.offsetWidth <= 0 || container.offsetHeight <= 0) {
          retryCount++;
          if (retryCount < 20) {
            requestAnimationFrame(() => tryFitAndResize());
            return;
          }
          console.log('[TerminalViewport] Giving up fit on activate - container never sized');
          return;
        }

        try {
          const terminal = terminalRef.current;
          if (terminal) {
            const own = measureOwnSize();
            // Unmeasurable, or implausibly narrow for the container: the
            // renderer or layout is still settling — measure again shortly.
            if (!own || !validateDimensions(own.cols)) {
              if (retryCount < 20) {
                retryCount++;
                setTimeout(() => tryFitAndResize(), 50);
              }
              return;
            }
            reportOwnSize(own);
            // Focus the terminal so user can start typing immediately — the
            // job's prompt, when this is its coder terminal: a keyboard job
            // switch's request for it is met here (jobPromptFocusStore).
            if (coderJobIdRef.current) useJobPromptFocusStore.getState().take(coderJobIdRef.current);
            terminal.focus();
            // Secondary focus after transition settles (handles channel switch race)
            setTimeout(() => terminal.focus(), 100);
          }
        } catch (e) {
          console.debug('[TerminalViewport] fit on activate failed:', e);
        }
      };

      // Longer initial delay (50ms) to let React/browser complete layout
      const timer = setTimeout(tryFitAndResize, 50);
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    }
  }, [isActive, isInitialized, terminalId]);

  const handleClear = () => {
    const terminal = terminalRef.current;
    terminal?.clear();
    terminalApi()?.clear(terminalId).catch(console.error);
    // The scrollback those matches pointed at is gone, so both the highlights
    // and the count are void.
    if (terminal) {
      restartSearchOnClearedBuffer(terminal);
    }
  };

  const handleRerunStartup = () => {
    if (!startupCommand) return;
    const cmd = startupCommand.replace(/\r?\n/g, '\r');
    terminalApi()?.sendInput(terminalId, cmd + '\r').catch(console.error);
    terminalApi()?.signalUserInput(terminalId);
  };

  const pill = terminalPillFor(terminalState, attachment);
  // The pane's controls: what the terminal is running, the
  // conversation menu (the chat view portals it into `setChatControlsSlot`),
  // and the terminal's own actions. One row — in the host's bar when there is
  // one (see `headerSlot`), else in a header of the pane's own.
  const controls = (
    <>
      <div className="flex items-center gap-2 min-w-0">
        {headerSlot === undefined && !chatShown && (
          <>
            <TerminalIcon className="w-4 h-4 text-slate-400" />
            <span className="text-[13px] font-medium text-slate-200">Terminal</span>
          </>
        )}
        {/* The marker for a chat-owned coder: its claude runs OUTSIDE this
            shell, so someone on the Terminal side sees an empty prompt and
            must be told the work is in the Formatted view. Shown only there
            — on the Formatted side the conversation itself is the evidence. */}
        {pill?.kind === 'coder' && (pill.home !== 'chat' || viewStatus === 'terminal') && (
          <span
            className="flex h-6 items-center gap-1.5 rounded-md bg-violet-900/40 px-2 text-xs font-medium text-violet-300 shrink-0"
            title={
              pill.home === 'chat'
                ? 'The agent is working in the Formatted view; this shell is idle'
                : terminalState.claude?.name ? `Conversation "${terminalState.claude.name}"` : `${pill.name} is running in this terminal`
            }
          >
            <span className={`w-1.5 h-1.5 rounded-full bg-violet-300 ${pill.working ? 'animate-pulse' : ''}`} />
            {pill.home === 'chat' ? `${pill.name} · in Formatted view` : pill.working ? `${pill.name} · working` : pill.name}
          </span>
        )}
        {pill?.kind === 'process' && (
          <span className="flex h-6 items-center gap-1.5 rounded-md bg-emerald-900/50 px-2 text-xs font-mono text-emerald-300 shrink-0">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-300 animate-pulse" />
            {pill.name}
          </span>
        )}
      </div>

      <div className="ml-auto flex items-center gap-1 shrink-0">
        {chatShown && <span ref={setChatControlsSlot} className="contents" />}
        {/* Re-run startup command button */}
        {viewStatus === 'terminal' && startupCommand && (
          <button
            onClick={handleRerunStartup}
            className={ICON_BUTTON}
            title="Re-run startup command"
          >
            <RotateCw className="w-4 h-4" />
          </button>
        )}

        {/* Find button — the discoverable half of the shortcut, and the only
            way in on touch devices, which have no Cmd+F to press. Hidden
            until there is a terminal to search. */}
        {viewStatus === 'terminal' && isInitialized && (
          <button
            onClick={searchOpen ? closeSearch : openSearch}
            aria-label="Find in terminal"
            aria-pressed={searchOpen}
            className={`${ICON_BUTTON} ${searchOpen ? 'bg-slate-700 text-slate-100' : ''}`}
            title={`Find in terminal (${isMacPlatform() ? '⌘F' : 'Ctrl+Shift+F'})`}
          >
            <Search className="w-4 h-4" />
          </button>
        )}

        {/* Clear button */}
        {viewStatus === 'terminal' && (
        <button
          onClick={handleClear}
          className={ICON_BUTTON}
          title="Clear terminal"
        >
          <Trash2 className="w-4 h-4" />
        </button>
        )}
      </div>
    </>
  );

  return (
    <div className="h-full flex flex-col bg-slate-900">
      {headerSlot === undefined ? (
        <div className="flex h-11 shrink-0 items-center gap-1 min-w-0 border-b border-slate-700/70 px-3">
          {controls}
        </div>
      ) : (
        headerSlot && createPortal(<div className="flex items-center gap-1 min-w-0">{controls}</div>, headerSlot)
      )}

      {/* Terminal container — kept mounted under the chat so switching back
          costs nothing; `invisible` (not `hidden`) preserves its dimensions. */}
      <div className="flex-1 min-h-0 py-2 pl-3 pr-1 relative">
        <div
          ref={containerRef}
          className={`w-full h-full overflow-hidden ${viewStatus === 'terminal' ? '' : 'invisible'}`}
          style={{ cursor: 'text' }}
        />

        {/* Still settling: which view this pane opens on is not known yet, and
            painting a guess is the flicker this replaces. Nothing but a quiet
            mark, over the hidden terminal, until the answer lands. */}
        {settling && (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-slate-900" aria-label="Opening this pane" role="status">
            <Loader2 className="w-4 h-4 animate-spin text-slate-500" />
          </div>
        )}

        {/* The chat view of this pane, over the terminal body. */}
        {chatShown && coderChat?.attachment && (
          <div className="absolute inset-0 z-10">
            <ClaudeCodePane
              ownerId={coderChat.ownerId}
              terminalId={terminalId}
              jobId={coderChat.jobId}
              coder={coderChat.attachment.coder ?? coderChat.coder}
              coderSwitch={coderChat.coderSwitch}
              attachment={coderChat.attachment}
              terminalState={terminalState}
              pending={coderChat.pending}
              error={coderChat.error}
              onDismissError={coderChat.onDismissError}
              onTakeOver={coderChat.onTakeOver}
              onHandToTerminal={coderChat.onHandToTerminal}
              onStartNew={coderChat.onStartNew}
              onResume={coderChat.onResume}
              onReattach={coderChat.onReattach}
              controlsSlot={chatControlsSlot}
            />
          </div>
        )}

        {/* Find bar — overlaid rather than in the layout, so opening it never
            changes the terminal's dimensions and never resizes the PTY. */}
        {viewStatus === 'terminal' && searchOpen && isInitialized && (
          <TerminalSearchBar
            query={searchQuery}
            options={searchOptions}
            status={describeMatches(searchQuery, searchResults)}
            invalidQuery={searchQuery.length > 0 && !isValidSearchQuery(searchQuery, searchOptions)}
            onQueryChange={setSearchQuery}
            onOptionsChange={setSearchOptions}
            onFindNext={handleFindNext}
            onFindPrevious={handleFindPrevious}
            onClose={closeSearch}
            focusToken={searchFocusToken}
          />
        )}

        {/* Scroll to bottom button */}
        {viewStatus === 'terminal' && isScrolledUp && isInitialized && (
          <button
            onClick={() => {
              terminalRef.current?.scrollToBottom();
              setScrolledUpState(false);
            }}
            className="absolute bottom-4 right-4 z-10 flex h-9 w-9 items-center justify-center rounded-full border border-slate-600 bg-slate-800 text-slate-200 shadow-lg transition-colors hover:bg-slate-700"
            title="Scroll to bottom"
          >
            <ArrowDown className="w-4 h-4" />
          </button>
        )}

        {/* Loading state */}
        {!isInitialized && !connectionError && (
          <div className="absolute inset-0 flex items-center justify-center">
            <div className="flex items-center gap-2 text-[13px] text-slate-400" role="status">
              <Loader2 className="w-4 h-4 animate-spin" />
              Starting terminal…
            </div>
          </div>
        )}

        {/* Connection error state */}
        {connectionError && (
          <div className="absolute inset-0 flex items-center justify-center bg-slate-900/90">
            <div className="text-center p-4 max-w-sm" title={`Session ${terminalId}`}>
              <p className="text-sm font-semibold text-slate-100 mb-1">Terminal session not found</p>
              <p className="text-[13px] text-slate-400">
                {connectionError.includes('404') || connectionError.includes('Session not found')
                  ? 'It was lost in a server restart. Close this tab and open a new terminal.'
                  : connectionError}
              </p>
            </div>
          </div>
        )}
      </div>

      {/* Mobile/touch accessory key bar */}
      {!chatShown && isTouch && isInitialized && (
        <TerminalAccessoryBar
          terminalId={terminalId}
          armNextChar={armNextChar}
          disarmNextChar={disarmNextChar}
          endTextRun={endTextRun}
          scrollPages={handleScrollPages}
          scrollToBottom={handleScrollToBottom}
        />
      )}

    </div>
  );
};

export default TerminalViewport;
