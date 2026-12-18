/**
 * Terminal find — the decisions, separated from the xterm wiring.
 *
 * The shortcut predicate is the interesting one. `Cmd+F` is free on macOS: the
 * shell has never seen it (xterm doesn't map Meta chords to bytes), so the only
 * thing that answers it today is the browser's own find bar — which searches
 * the DOM, and an xterm canvas has no DOM text to find. That is the bug this
 * module exists to close, so we take Cmd+F and `preventDefault()` it.
 *
 * `Ctrl+F` is NOT free: on Linux/Windows xterm already turns it into 0x06, the
 * readline "forward-char" byte, and TUIs bind it to page-forward. Stealing it
 * would break the shell to fix the browser. So elsewhere the binding is
 * `Ctrl+Shift+F` — what GNOME Terminal, Konsole and Windows Terminal all use,
 * and the same Ctrl+Shift convention TerminalViewport already follows for
 * copy/paste. It is accepted on macOS too, so muscle memory carries over.
 */

/** The modifier toggles the find bar carries, mirroring xterm's ISearchOptions. */
export interface TerminalSearchOptions {
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
}

export const DEFAULT_TERMINAL_SEARCH_OPTIONS: TerminalSearchOptions = {
  caseSensitive: false,
  wholeWord: false,
  regex: false,
};

/**
 * How many matches the search addon will decorate before it stops counting.
 * Must stay in sync with the `highlightLimit` we construct SearchAddon with —
 * it is what tells the status line to say "1000+" instead of an exact total.
 */
export const TERMINAL_SEARCH_HIGHLIGHT_LIMIT = 1000;

// Match colours come from the palette: see terminalTheme.ts →
// terminalSearchDecorationsFrom.

/** The subset of KeyboardEvent the shortcut check reads. */
export interface FindShortcutEvent {
  type: string;
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

/**
 * Does this event mean "open the terminal find bar"?
 *
 * Only keydown: xterm hands its custom key handler keydown, keypress and keyup
 * alike, and acting on all three would open the bar and then immediately act
 * on the release as a second open.
 */
export function isFindShortcut(event: FindShortcutEvent, isMac: boolean): boolean {
  if (event.type !== 'keydown') return false;
  if (typeof event.key !== 'string' || event.key.toLowerCase() !== 'f') return false;
  if (event.altKey) return false;

  // Ctrl+Shift+F everywhere, including macOS.
  if (event.ctrlKey && event.shiftKey && !event.metaKey) return true;

  // Cmd+F on macOS only. Shift excluded so Cmd+Shift+F stays available.
  if (isMac && event.metaKey && !event.ctrlKey && !event.shiftKey) return true;

  return false;
}

/**
 * Regex search cannot be case-insensitive, so the toggle is forced on.
 *
 * xterm's search addon lowercases the search TERM whenever `caseSensitive` is
 * false (SearchAddon `_findInLine`), and in regex mode the term IS the pattern —
 * it is lowercased and only then compiled. So `\S` becomes `\s`, `\W` becomes
 * `\w`, `\D` becomes `\d`, `\B` becomes `\b`: every one of those inverts the
 * class it matches. Searching `\S+` case-insensitively selects a space, which is
 * not a near-miss, it is the opposite of what was asked for.
 *
 * The addon offers no flags argument to route around this (it hardcodes 'g'),
 * so rather than return confidently wrong matches we run regex searches
 * case-sensitively and say so in the UI. The user's own `caseSensitive` choice
 * is preserved in state and takes effect again the moment regex is turned off.
 */
export function isCaseSensitivityForced(options: TerminalSearchOptions): boolean {
  return options.regex;
}

/** The options actually handed to the addon, as opposed to what the toggles say. */
export function effectiveSearchOptions(options: TerminalSearchOptions): TerminalSearchOptions {
  return isCaseSensitivityForced(options) ? { ...options, caseSensitive: true } : options;
}

/**
 * Is the query something the addon can actually run?
 *
 * With `regex` on, the addon compiles the term with `RegExp(term, 'g')` and
 * lets a SyntaxError escape, so an unbalanced `(` typed mid-query would throw
 * out of our keystroke handler. Checking first turns that into a label.
 */
export function isValidSearchQuery(query: string, options: TerminalSearchOptions): boolean {
  if (!options.regex) return true;
  try {
    // eslint-disable-next-line no-new
    new RegExp(query);
    return true;
  } catch {
    return false;
  }
}

/** What the addon last reported: which match is active, and how many exist. */
export interface TerminalSearchResults {
  /** Index of the active match, or -1 when none is (or can be) identified. */
  resultIndex: number;
  resultCount: number;
}

export const NO_TERMINAL_SEARCH_RESULTS: TerminalSearchResults = { resultIndex: -1, resultCount: 0 };

/**
 * The find bar's status, as data: a host words it in its own language
 * (`describeMatches` is the web's English).
 *
 * `resultIndex` is -1 both before anything is selected and whenever the active
 * match falls outside the decorated set — which is what happens once the
 * highlight limit truncates the list. Neither case can honestly claim a
 * position, so both fall back to a bare count.
 */
export type TerminalMatchStatus =
  | { kind: 'idle' }
  | { kind: 'none' }
  | { kind: 'count'; total: string }
  | { kind: 'position'; index: number; total: string };

export function terminalMatchStatus(
  query: string,
  results: TerminalSearchResults,
  limit: number = TERMINAL_SEARCH_HIGHLIGHT_LIMIT
): TerminalMatchStatus {
  if (query.length === 0) return { kind: 'idle' };
  if (results.resultCount === 0) return { kind: 'none' };
  const total = results.resultCount >= limit ? `${limit}+` : `${results.resultCount}`;
  if (results.resultIndex < 0) return { kind: 'count', total };
  return { kind: 'position', index: results.resultIndex + 1, total };
}

/** The find bar's status line, in English (the web's). */
export function describeMatches(
  query: string,
  results: TerminalSearchResults,
  limit: number = TERMINAL_SEARCH_HIGHLIGHT_LIMIT
): string {
  const status = terminalMatchStatus(query, results, limit);
  switch (status.kind) {
    case 'idle':
      return '';
    case 'none':
      return 'No results';
    case 'count':
      return `${status.total} results`;
    case 'position':
      return `${status.index} of ${status.total}`;
  }
}
