/**
 * Re-export shim — the find decisions moved to `@runhq/ui`
 * (`src/terminal/terminalSearch.ts`) so the app's terminal finds by the same
 * rules. The platform test stays here: it reads `navigator`, which the shared
 * package may not touch.
 */
export {
  DEFAULT_TERMINAL_SEARCH_OPTIONS,
  TERMINAL_SEARCH_HIGHLIGHT_LIMIT,
  NO_TERMINAL_SEARCH_RESULTS,
  isFindShortcut,
  isCaseSensitivityForced,
  effectiveSearchOptions,
  isValidSearchQuery,
  describeMatches,
  terminalMatchStatus,
} from '@runhq/ui';
export type {
  TerminalSearchOptions,
  TerminalSearchResults,
  TerminalMatchStatus,
  FindShortcutEvent,
} from '@runhq/ui';

/** Whether this platform is a Mac, by the same test TerminalViewport already uses. */
export function isMacPlatform(): boolean {
  return typeof navigator !== 'undefined' && navigator.platform.toUpperCase().indexOf('MAC') >= 0;
}
