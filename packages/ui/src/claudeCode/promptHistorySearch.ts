/**
 * Ctrl+R in the composer: reverse search through what the person has said in
 * this conversation, as in the terminal (`promptHistoryOf` is the history).
 *
 * A match contains the query anywhere, ignoring case — the shell's
 * reverse-i-search. Newest first, and the same words said twice are one
 * entry (the newest), so cycling never appears to stand still.
 */
export interface PromptHistoryMatch {
  text: string;
  /** Where the query starts in `text`; -1 for an empty query. */
  at: number;
}

export function searchPromptHistory(history: readonly string[], query: string): PromptHistoryMatch[] {
  const needle = query.toLowerCase();
  const seen = new Set<string>();
  const out: PromptHistoryMatch[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const text = history[i];
    if (seen.has(text)) continue;
    seen.add(text);
    const at = needle ? text.toLowerCase().indexOf(needle) : -1;
    if (needle && at < 0) continue;
    out.push({ text, at });
  }
  return out;
}

/**
 * Whether a keydown opens (or, inside the search, cycles) the search: Ctrl+R
 * on every platform, never Cmd+R — that stays the Mac's reload. On Windows
 * and Linux, Ctrl+R in the focused composer is the search, as it is in the
 * terminal; outside it, and F5, still reload.
 */
export function isHistorySearchKey(e: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }): boolean {
  return e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'r';
}
