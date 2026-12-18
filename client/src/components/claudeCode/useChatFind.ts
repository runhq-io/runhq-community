/**
 * Find in the Formatted chat: the find bar's state and the search behind it.
 *
 * The bar is the terminal's (`TerminalSearchBar`) with the same toggles and
 * status line; what it searches is the conversation drawn in `scrollRef`
 * (`chatFind`), painted by `chatFindHighlights`.
 *
 * - Typing searches once the keys pause and stands on the first match at or
 *   after the one it was on — or, fresh, the first one from the top of the
 *   view down — and brings it into view.
 * - Enter / Shift+Enter (the bar's arrows) step through the matches, wrapping.
 * - The conversation changing under an open find (a reply streaming in,
 *   earlier history loading above) finds again, staying on the same match
 *   and leaving the reader's scroll alone.
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import {
  DEFAULT_TERMINAL_SEARCH_OPTIONS,
  NO_TERMINAL_SEARCH_RESULTS,
  type TerminalSearchOptions,
  type TerminalSearchResults,
} from '../terminalSearch';
import { findInChat, matchAtOrAfter } from './chatFind';
import { clearChatFind, paintChatFind } from './chatFindHighlights';

/** How long typing must pause before the conversation is searched. */
const TYPING_DEBOUNCE_MS = 120;
/** How often, at most, a streaming conversation is searched again. */
const REFRESH_THROTTLE_MS = 250;

type SearchCause = 'typed' | 'refresh' | 'next' | 'previous';

export interface ChatFind {
  open: boolean;
  /** Open the bar, or put the cursor back in it. */
  openFind: () => void;
  close: () => void;
  query: string;
  setQuery: (query: string) => void;
  options: TerminalSearchOptions;
  setOptions: (options: TerminalSearchOptions) => void;
  results: TerminalSearchResults;
  findNext: () => void;
  findPrevious: () => void;
  /** Bumped on every open request; the bar focuses its box on a change. */
  focusToken: number;
}

/**
 * @param scrollRef the conversation's scroller — what is searched and scrolled.
 * @param content changes whenever what is drawn in it does.
 */
export function useChatFind(scrollRef: RefObject<HTMLElement | null>, content: unknown): ChatFind {
  const [open, setOpen] = useState(false);
  const [focusToken, setFocusToken] = useState(0);
  const [query, setQuery] = useState('');
  const [options, setOptions] = useState<TerminalSearchOptions>(DEFAULT_TERMINAL_SEARCH_OPTIONS);
  const [results, setResults] = useState<TerminalSearchResults>(NO_TERMINAL_SEARCH_RESULTS);
  const ownerRef = useRef<symbol>(Symbol('chat-find'));
  const rangesRef = useRef<Range[]>([]);
  const currentRef = useRef<Range | null>(null);
  /** Where focus was before the bar took it — where closing puts it back. */
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const searchRef = useRef({ query, options });
  searchRef.current = { query, options };
  /** The query and toggles the matches on the page were found with. */
  const searchedRef = useRef<{ query: string; options: TerminalSearchOptions } | null>(null);

  /** Bring a match into view: a third of the way down, as a jump does elsewhere. */
  const reveal = useCallback((range: Range) => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const box = scroller.getBoundingClientRect();
    const rect = range.getBoundingClientRect();
    if (rect.top >= box.top + 8 && rect.bottom <= box.bottom - 8) return;
    scroller.scrollTop += rect.top - box.top - scroller.clientHeight / 3;
  }, [scrollRef]);

  /** The first match whose line is in view or below it — where a fresh find starts. */
  const firstFromView = useCallback((ranges: Range[]): number => {
    const scroller = scrollRef.current;
    if (!scroller || ranges.length === 0) return ranges.length ? 0 : -1;
    const top = scroller.getBoundingClientRect().top;
    const i = ranges.findIndex((r) => r.getBoundingClientRect().bottom > top);
    return i < 0 ? ranges.length - 1 : i;
  }, [scrollRef]);

  const show = useCallback((ranges: Range[], index: number) => {
    rangesRef.current = ranges;
    currentRef.current = index >= 0 ? ranges[index] : null;
    paintChatFind(ownerRef.current, ranges, currentRef.current);
    setResults(ranges.length ? { resultIndex: index, resultCount: ranges.length } : NO_TERMINAL_SEARCH_RESULTS);
  }, []);

  const search = useCallback((cause: SearchCause) => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    // Enter pressed before the pause that would have searched: search now.
    const stale = searchedRef.current?.query !== searchRef.current.query || searchedRef.current?.options !== searchRef.current.options;
    if ((cause === 'next' || cause === 'previous') && stale) cause = 'typed';
    if (cause === 'next' || cause === 'previous') {
      const ranges = rangesRef.current;
      if (ranges.length === 0) return;
      const at = currentRef.current ? ranges.indexOf(currentRef.current) : -1;
      const index = cause === 'next'
        ? (at + 1) % ranges.length
        : (at <= 0 ? ranges.length : at) - 1;
      show(ranges, index);
      reveal(ranges[index]);
      return;
    }
    const { query: q, options: o } = searchRef.current;
    const ranges = findInChat(scroller, q, o);
    searchedRef.current = { query: q, options: o };
    const anchor = currentRef.current;
    const index = anchor && anchor.startContainer.isConnected ? matchAtOrAfter(ranges, anchor) : firstFromView(ranges);
    show(ranges, index);
    if (cause === 'typed' && index >= 0) reveal(ranges[index]);
  }, [scrollRef, show, reveal, firstFromView]);

  // The query or a toggle changed: search once typing pauses.
  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => search('typed'), TYPING_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [open, query, options, search]);

  // The conversation changed under an open find: search it again, at most
  // every REFRESH_THROTTLE_MS while a reply streams.
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!open || !searchRef.current.query || refreshTimer.current) return;
    refreshTimer.current = setTimeout(() => {
      refreshTimer.current = null;
      search('refresh');
    }, REFRESH_THROTTLE_MS);
  }, [open, content, search]);
  useEffect(() => () => {
    if (refreshTimer.current) clearTimeout(refreshTimer.current);
    clearChatFind(ownerRef.current);
  }, []);

  const openFind = useCallback(() => {
    if (!open) {
      const active = document.activeElement;
      returnFocusRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
    }
    setOpen(true);
    setFocusToken((t) => t + 1);
  }, [open]);

  const close = useCallback(() => {
    setOpen(false);
    if (refreshTimer.current) {
      clearTimeout(refreshTimer.current);
      refreshTimer.current = null;
    }
    rangesRef.current = [];
    currentRef.current = null;
    searchedRef.current = null;
    clearChatFind(ownerRef.current);
    setResults(NO_TERMINAL_SEARCH_RESULTS);
    const back = returnFocusRef.current;
    returnFocusRef.current = null;
    if (back?.isConnected) back.focus();
  }, []);

  const findNext = useCallback(() => search('next'), [search]);
  const findPrevious = useCallback(() => search('previous'), [search]);

  return { open, openFind, close, query, setQuery, options, setOptions, results, findNext, findPrevious, focusToken };
}
