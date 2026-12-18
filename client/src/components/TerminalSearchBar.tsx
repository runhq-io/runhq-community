/**
 * TerminalSearchBar — the find widget that overlays the terminal.
 *
 * Shaped like the find bar every terminal emulator and editor already has: one
 * query box carrying its own case/word/regex toggles, a live match position,
 * and previous/next/close. It floats over the top-right of the xterm surface
 * rather than occupying a row of the layout, so opening it never resizes the
 * PTY — a find that reflows the running program is worse than no find.
 *
 * Also the Formatted chat's find bar (useChatFind), which searches DOM text
 * rather than a terminal buffer — hence `label` and `regexForcesCase`.
 *
 * Purely presentational: it owns nothing but its input's DOM focus. The query,
 * the toggles and the result counts all live in TerminalViewport, which is the
 * only thing that can talk to the search addon.
 */
import React, { useCallback, useEffect, useRef } from 'react';
import { ArrowDown, ArrowUp, CaseSensitive, Regex, Search, WholeWord, X } from 'lucide-react';
import {
  isCaseSensitivityForced,
  isFindShortcut,
  isMacPlatform,
  type TerminalSearchOptions,
} from './terminalSearch';

/** One of the three modifier toggles that live inside the query box. */
const Toggle: React.FC<{
  on: boolean;
  label: string;
  onClick: () => void;
  /** Held on by another toggle; `title` explains which, and why. */
  disabled?: boolean;
  title?: string;
  children: React.ReactNode;
}> = ({ on, label, onClick, disabled, title, children }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    aria-pressed={on}
    aria-label={label}
    title={title ?? label}
    className={`shrink-0 w-5 h-5 rounded flex items-center justify-center ${
      on
        ? 'bg-blue-600/30 text-blue-200 ring-1 ring-inset ring-blue-500/60'
        : 'text-slate-500 hover:bg-slate-700/60 hover:text-slate-200'
    } ${disabled ? 'cursor-default opacity-70' : ''}`}
  >
    {children}
  </button>
);

/** Previous / next / close. */
const Action: React.FC<{
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}> = ({ label, onClick, disabled, children }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    aria-label={label}
    title={label}
    className="shrink-0 w-5 h-5 rounded flex items-center justify-center text-slate-400 hover:bg-slate-700/60 hover:text-slate-200 disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-slate-400"
  >
    {children}
  </button>
);

export interface TerminalSearchBarProps {
  query: string;
  options: TerminalSearchOptions;
  /** Rendered verbatim; '' hides the status entirely. See describeMatches. */
  status: string;
  /** The query is regex mode with a pattern that will not compile. */
  invalidQuery: boolean;
  onQueryChange: (query: string) => void;
  onOptionsChange: (options: TerminalSearchOptions) => void;
  onFindNext: () => void;
  onFindPrevious: () => void;
  onClose: () => void;
  /**
   * Bumped by the viewport to put the cursor back in the box. A counter rather
   * than a boolean because pressing the shortcut again while the bar is
   * already open has to focus it again, and a boolean cannot say "again".
   */
  focusToken: number;
  /** The bar's accessible name. */
  label?: string;
  /**
   * Whether regex mode holds Match case on. The terminal's search addon cannot
   * run a regex case-insensitively (see isCaseSensitivityForced); a searcher
   * that can says `false`.
   */
  regexForcesCase?: boolean;
}

export const TerminalSearchBar: React.FC<TerminalSearchBarProps> = ({
  query,
  options,
  status,
  invalidQuery,
  onQueryChange,
  onOptionsChange,
  onFindNext,
  onFindPrevious,
  onClose,
  focusToken,
  label = 'Find in terminal',
  regexForcesCase = true,
}) => {
  const inputRef = useRef<HTMLInputElement>(null);

  // Focus on mount and on every later bump. Mounting IS an open request here —
  // unlike the editor's search panel, this bar exists only while open.
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [focusToken]);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        if (event.shiftKey) onFindPrevious();
        else onFindNext();
        return;
      }
      // The shortcut that opened the bar, pressed again while typing in it:
      // re-select the query rather than handing the browser its own find bar.
      if (isFindShortcut(event.nativeEvent, isMacPlatform())) {
        event.preventDefault();
        event.currentTarget.select();
      }
    },
    [onClose, onFindNext, onFindPrevious]
  );

  const toggle = (key: keyof TerminalSearchOptions) => () =>
    onOptionsChange({ ...options, [key]: !options[key] });

  // Regex search runs case-sensitively whatever the toggle says — see
  // isCaseSensitivityForced. Show it as held on rather than letting the button
  // claim a mode the search will not actually use.
  const caseForced = regexForcesCase && isCaseSensitivityForced(options);

  return (
    // Anchored right on a roomy terminal; pinned to both edges and wrapped to two
    // rows once there isn't room for one, so the controls stay reachable on a
    // narrow phone viewport rather than running off the right edge.
    <div
      role="search"
      aria-label={label}
      className="absolute top-2 left-3 right-3 sm:left-auto sm:w-auto z-20 flex flex-wrap items-center gap-1.5 rounded-md border border-slate-600 bg-slate-800/95 px-2 py-1 shadow-lg backdrop-blur-sm"
    >
      <Search className="hidden sm:block w-3.5 h-3.5 shrink-0 text-slate-500" />

      {/* The focus ring belongs to the whole box, toggles included — the app's
          global :focus-visible rule would otherwise draw it around the bare
          input and leave the toggles stranded outside it. */}
      <div
        className={`flex min-w-0 basis-full sm:basis-auto items-center gap-1 rounded border bg-slate-900 px-1.5 py-0.5 focus-within:ring-1 ${
          invalidQuery
            ? 'border-red-500/70 focus-within:ring-red-500/60'
            : 'border-slate-600 focus-within:border-blue-500 focus-within:ring-blue-500/60'
        }`}
      >
        <input
          ref={inputRef}
          type="text"
          value={query}
          aria-label="Find"
          placeholder="Find"
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={handleKeyDown}
          className="w-full sm:w-40 min-w-0 bg-transparent text-xs text-slate-100 placeholder-slate-500 outline-none focus-visible:ring-0 focus-visible:ring-offset-0"
        />
        <Toggle
          on={options.caseSensitive || caseForced}
          label="Match case"
          onClick={toggle('caseSensitive')}
          disabled={caseForced}
          title={
            caseForced
              ? 'Match case — always on for regular expressions'
              : 'Match case'
          }
        >
          <CaseSensitive className="w-3.5 h-3.5" />
        </Toggle>
        <Toggle on={options.wholeWord} label="Match whole word" onClick={toggle('wholeWord')}>
          <WholeWord className="w-3.5 h-3.5" />
        </Toggle>
        <Toggle on={options.regex} label="Use regular expression" onClick={toggle('regex')}>
          <Regex className="w-3.5 h-3.5" />
        </Toggle>
      </div>

      <span
        aria-live="polite"
        className={`min-w-[64px] shrink-0 ml-auto sm:ml-0 text-right text-[11px] tabular-nums ${
          invalidQuery ? 'text-red-400' : 'text-slate-400'
        }`}
      >
        {invalidQuery ? 'Invalid regex' : status}
      </span>

      <Action label="Previous match" onClick={onFindPrevious} disabled={query.length === 0}>
        <ArrowUp className="w-3.5 h-3.5" />
      </Action>
      <Action label="Next match" onClick={onFindNext} disabled={query.length === 0}>
        <ArrowDown className="w-3.5 h-3.5" />
      </Action>
      <Action label="Close find" onClick={onClose}>
        <X className="w-3.5 h-3.5" />
      </Action>
    </div>
  );
};

export default TerminalSearchBar;
