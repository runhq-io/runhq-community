/**
 * SearchPanel — search across every file in the project.
 *
 * Shaped like VS Code's search view, because that is the shape people already
 * know: one query box carrying its own modifier toggles, an optional filter
 * section for include/exclude globs, and a result tree of collapsible files
 * whose rows show the matched text highlighted in place.
 *
 * Deliberately search-on-submit rather than search-as-you-type: each run reads
 * every candidate file on the workspace server (there is no ripgrep index
 * behind it), so firing one per keystroke would be a self-inflicted load test.
 * The server also refuses queries under two characters for the same reason.
 *
 * Literal by default with an explicit `.*` toggle for regex — matching the
 * route, which escapes the query unless asked not to.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CaseSensitive,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  Loader,
  MoreHorizontal,
  Regex,
  RefreshCw,
  Search,
  WholeWord,
  X,
} from 'lucide-react';

export interface SearchHit {
  /** Path relative to the project root, as the server returns it. */
  file: string;
  line: number;
  content: string;
  /**
   * Where each match sits inside `content`, for highlighting. Absent from a
   * workspace server too old to send it — the row then renders unhighlighted
   * rather than not at all.
   */
  ranges?: Array<{ start: number; end: number }>;
  /**
   * Where `content` starts within the real line, non-zero only when a very
   * long line was windowed server-side. Used to keep the reported column
   * honest, never to index into `content`.
   */
  contentOffset?: number;
}

/** Everything the query box and the filter section can say. */
export interface SearchOptions {
  regex: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
  /** Comma-separated globs; empty means "everything". */
  include: string;
  exclude: string;
}

export type SearchState =
  | { status: 'idle' }
  | { status: 'searching' }
  | { status: 'error'; message: string }
  | { status: 'done'; hits: SearchHit[]; truncated: boolean };

/** Group flat hits by file, preserving the server's order within each file. */
export function groupByFile(hits: SearchHit[]): Array<{ file: string; hits: SearchHit[] }> {
  const order: string[] = [];
  const byFile = new Map<string, SearchHit[]>();
  for (const hit of hits) {
    if (!byFile.has(hit.file)) {
      byFile.set(hit.file, []);
      order.push(hit.file);
    }
    byFile.get(hit.file)!.push(hit);
  }
  return order.map((file) => ({ file, hits: byFile.get(file)! }));
}

/**
 * Matches on a hit, not matching LINES.
 *
 * "4 results in 2 files" counts what was found, and a line can hold several.
 * A hit with no ranges still counts once: either the server is too old to send
 * them, or the match was zero-length — the line matched either way.
 */
export function matchCount(hit: SearchHit): number {
  return hit.ranges && hit.ranges.length > 0 ? hit.ranges.length : 1;
}

export function totalMatches(hits: SearchHit[]): number {
  return hits.reduce((n, hit) => n + matchCount(hit), 0);
}

/** `src/services/campaignService.ts` → basename + the directory holding it. */
export function splitPath(file: string): { name: string; dir: string } {
  const at = file.lastIndexOf('/');
  return at === -1 ? { name: file, dir: '' } : { name: file.slice(at + 1), dir: file.slice(0, at) };
}

export interface LineSegment {
  text: string;
  match: boolean;
}

/**
 * A result line as segments to render, with leading indentation dropped.
 *
 * The trim is why this is not a one-liner: the row shows `content.trimStart()`
 * (a deeply indented match should not render as an empty row), so every range
 * has to move with it — highlighting by raw offsets after trimming is how a
 * highlight ends up sitting one word to the right of the match.
 */
export function lineSegments(hit: SearchHit, maxLength = 300): LineSegment[] {
  const lead = hit.content.length - hit.content.trimStart().length;
  const text = hit.content.slice(lead, lead + maxLength);
  const ranges = (hit.ranges ?? [])
    .map((r) => ({ start: r.start - lead, end: r.end - lead }))
    .filter((r) => r.end > 0 && r.start < text.length)
    .map((r) => ({
      start: Math.max(0, r.start),
      end: Math.min(text.length, r.end),
    }))
    .sort((a, b) => a.start - b.start);

  const segments: LineSegment[] = [];
  let at = 0;
  for (const range of ranges) {
    // Ranges can overlap only if the server sent something odd; skipping a
    // range that starts behind the cursor keeps the output monotonic either way.
    if (range.start < at) continue;
    if (range.start > at) segments.push({ text: text.slice(at, range.start), match: false });
    segments.push({ text: text.slice(range.start, range.end), match: true });
    at = range.end;
  }
  if (at < text.length) segments.push({ text: text.slice(at), match: false });
  return segments.length > 0 ? segments : [{ text, match: false }];
}

/** One of the three modifier toggles that live inside the query box. */
const Toggle: React.FC<{
  on: boolean;
  label: string;
  onClick: () => void;
  children: React.ReactNode;
}> = ({ on, label, onClick, children }) => (
  <button
    type="button"
    onClick={onClick}
    aria-pressed={on}
    aria-label={label}
    title={label}
    className={`shrink-0 w-5 h-5 rounded flex items-center justify-center ${
      on
        ? 'bg-blue-600/30 text-blue-200 ring-1 ring-inset ring-blue-500/60'
        : 'text-slate-500 hover:bg-slate-700/60 hover:text-slate-200'
    }`}
  >
    {children}
  </button>
);

/** A toolbar action above the result list. */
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
    className="shrink-0 w-5 h-5 rounded flex items-center justify-center text-slate-500 hover:bg-slate-700/60 hover:text-slate-200 disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-slate-500"
  >
    {children}
  </button>
);

export const SearchPanel: React.FC<{
  state: SearchState;
  onSearch: (query: string, opts: SearchOptions) => void;
  onOpenHit: (hit: SearchHit) => void;
  /** Drop the current results — the toolbar's "clear". */
  onClear?: () => void;
  /**
   * Bumped by the pane to focus the query box (Cmd/Ctrl+Shift+F). A counter
   * rather than a boolean: pressing the shortcut again while the panel is
   * already open has to focus it again, and a boolean cannot say "again".
   */
  focusToken?: number;
  /** Text to seed the box with when focused — the editor's selection, as in VS Code. */
  seed?: string;
}> = ({ state, onSearch, onOpenHit, onClear, focusToken, seed }) => {
  const [query, setQuery] = useState('');
  const [regex, setRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [include, setInclude] = useState('');
  const [exclude, setExclude] = useState('');
  const [showFilters, setShowFilters] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const runnable = query.trim().length >= 2;

  const run = useCallback(() => {
    if (query.trim().length < 2) return;
    onSearch(query, { regex, caseSensitive, wholeWord, include, exclude });
  }, [query, regex, caseSensitive, wholeWord, include, exclude, onSearch]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    run();
  };

  // Focus when the pane asks — opening the Search view puts the cursor in its
  // box, as it does in VS Code. Keyed on the TOKEN alone: `seed` changes
  // whenever the editor selection does, and re-stealing focus because someone
  // selected a word in the editor is not what was asked for. The ref starts at
  // the CURRENT token so mounting is not itself a request: this panel stays
  // mounted behind the file tree (that is what keeps a query alive across a
  // trip to the Files view), and a panel nobody has opened must not take the
  // keyboard away from the editor.
  const lastFocusToken = useRef(focusToken);
  useEffect(() => {
    if (focusToken === undefined || focusToken === lastFocusToken.current) return;
    lastFocusToken.current = focusToken;
    const input = inputRef.current;
    if (!input) return;
    if (seed) setQuery(seed);
    input.focus();
    input.select();
  }, [focusToken, seed]);

  // A new result set arrives expanded: collapse state from the previous search
  // is about files that may not even be in this one.
  useEffect(() => {
    if (state.status === 'searching') setCollapsed(new Set());
  }, [state.status]);

  const groups = useMemo(() => (state.status === 'done' ? groupByFile(state.hits) : []), [state]);
  const total = useMemo(() => (state.status === 'done' ? totalMatches(state.hits) : 0), [state]);
  const allCollapsed = groups.length > 0 && groups.every((g) => collapsed.has(g.file));

  const toggleGroup = (file: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(file)) next.delete(file);
      else next.add(file);
      return next;
    });

  const toggleAll = () =>
    setCollapsed(allCollapsed ? new Set() : new Set(groups.map((g) => g.file)));

  /** The focusable result rows, in the order they are drawn. */
  const rowsInOrder = () =>
    Array.from(listRef.current?.querySelectorAll<HTMLElement>('[data-search-row]') ?? []);

  /** ArrowDown out of the query box lands on the first result, as in VS Code. */
  const onQueryKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowDown') return;
    const first = rowsInOrder()[0];
    if (!first) return;
    e.preventDefault();
    first.focus();
  };

  /**
   * Arrow keys walk the rows the way they do in a file tree, so a result set
   * can be read without leaving the keyboard. The rows are real buttons, so
   * this only has to move focus between them.
   */
  const onListKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const rows = rowsInOrder();
    if (rows.length === 0) return;
    const at = rows.indexOf(document.activeElement as HTMLElement);
    const next = e.key === 'ArrowDown' ? Math.min(at + 1, rows.length - 1) : Math.max(at - 1, 0);
    // From nowhere, ArrowDown starts at the top and ArrowUp at the bottom.
    const target =
      at === -1 ? (e.key === 'ArrowDown' ? rows[0] : rows[rows.length - 1]) : rows[next];
    e.preventDefault();
    target?.focus();
  };

  return (
    <div className="flex flex-col min-h-0 h-full">
      <form onSubmit={submit} className="shrink-0 p-2 space-y-1.5 border-b border-slate-800">
        <div className="flex items-start gap-1">
          <button
            type="button"
            onClick={() => setShowFilters((s) => !s)}
            aria-expanded={showFilters}
            aria-label="Toggle search details"
            title="Toggle search details"
            className="shrink-0 w-5 h-6 flex items-center justify-center text-slate-500 hover:text-slate-200"
          >
            {showFilters ? (
              <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </button>
          <div className="flex-1 min-w-0 flex items-center gap-1 bg-slate-800 border border-slate-700 rounded px-1.5 py-0.5 focus-within:border-blue-500">
            <Search aria-hidden="true" className="w-3.5 h-3.5 text-slate-500 shrink-0" />
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onQueryKeyDown}
              placeholder="Search"
              aria-label="Search in project"
              className="flex-1 min-w-0 bg-transparent py-0.5 text-[12px] text-slate-100 placeholder:text-slate-600 outline-none"
            />
            <Toggle
              on={caseSensitive}
              label="Match case"
              onClick={() => setCaseSensitive((v) => !v)}
            >
              <CaseSensitive className="w-3.5 h-3.5" aria-hidden="true" />
            </Toggle>
            <Toggle on={wholeWord} label="Match whole word" onClick={() => setWholeWord((v) => !v)}>
              <WholeWord className="w-3.5 h-3.5" aria-hidden="true" />
            </Toggle>
            <Toggle on={regex} label="Use regular expression" onClick={() => setRegex((v) => !v)}>
              <Regex className="w-3.5 h-3.5" aria-hidden="true" />
            </Toggle>
          </div>
        </div>

        {showFilters && (
          <div className="pl-5 space-y-1.5">
            <input
              value={include}
              onChange={(e) => setInclude(e.target.value)}
              placeholder="Files to include (e.g. src, *.ts)"
              aria-label="Files to include"
              className="w-full bg-slate-800 border border-slate-700 rounded px-2 py-1 text-[11px] text-slate-300 placeholder:text-slate-600 outline-none focus:border-blue-500"
            />
            <input
              value={exclude}
              onChange={(e) => setExclude(e.target.value)}
              placeholder="Files to exclude (e.g. dist, *.test.ts)"
              aria-label="Files to exclude"
              className="w-full bg-slate-800 border border-slate-700 rounded px-2 py-1 text-[11px] text-slate-300 placeholder:text-slate-600 outline-none focus:border-blue-500"
            />
          </div>
        )}

        <div className="flex items-center gap-1 pl-5">
          <button
            type="submit"
            // Enabled while a search is in flight: runs are guarded by the
            // pane so a late one cannot overwrite a newer one's results, and a
            // button that locks for the length of a 10s scan reads as broken.
            disabled={!runnable}
            // Secondary, not a call to action: the query box is what the eye
            // should land on, and Enter in it runs the search anyway. This
            // exists so "how do I run it" is never a guess.
            className="flex-1 rounded border border-slate-700 bg-slate-800 hover:bg-slate-700 hover:text-slate-100 disabled:opacity-40 disabled:hover:bg-slate-800 text-slate-300 text-[11px] py-0.5"
          >
            Search
          </button>
          {!showFilters && (include || exclude) && (
            // The filters still apply while the section is closed; say so
            // rather than let a hidden include silently shrink the results.
            <Action
              label="Show the search filters that are set"
              onClick={() => setShowFilters(true)}
            >
              <MoreHorizontal className="w-3.5 h-3.5 text-blue-400" aria-hidden="true" />
            </Action>
          )}
        </div>
      </form>

      {(state.status === 'searching' || (state.status === 'done' && state.hits.length > 0)) && (
        <div className="shrink-0 flex items-center gap-1 px-2 py-1 border-b border-slate-800">
          {state.status === 'searching' ? (
            <p className="flex-1 min-w-0 truncate flex items-center gap-1.5 text-[11px] text-slate-500">
              <Loader className="w-3 h-3 animate-spin" aria-hidden="true" /> Reading files…
            </p>
          ) : (
            <p className="flex-1 min-w-0 truncate text-[11px] text-slate-400">
              {total} {total === 1 ? 'result' : 'results'} in {groups.length}{' '}
              {groups.length === 1 ? 'file' : 'files'}
              {state.truncated && ' (capped — narrow the search)'}
            </p>
          )}
          <Action
            label={allCollapsed ? 'Expand all' : 'Collapse all'}
            onClick={toggleAll}
            disabled={groups.length === 0}
          >
            <ChevronsDownUp className="w-3.5 h-3.5" aria-hidden="true" />
          </Action>
          <Action
            label="Search again"
            onClick={run}
            disabled={!runnable || state.status === 'searching'}
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
          </Action>
          {onClear && (
            <Action label="Clear results" onClick={onClear}>
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </Action>
          )}
        </div>
      )}

      <div ref={listRef} onKeyDown={onListKeyDown} className="flex-1 min-h-0 overflow-y-auto">
        {state.status === 'error' && (
          <p className="px-3 py-2 text-[11px] text-amber-400 break-words">{state.message}</p>
        )}
        {state.status === 'done' && state.hits.length === 0 && (
          <p className="px-3 py-2 text-[11px] text-slate-600">No matches.</p>
        )}
        {groups.map((group) => {
          const { name, dir } = splitPath(group.file);
          const isCollapsed = collapsed.has(group.file);
          const count = totalMatches(group.hits);
          return (
            <div key={group.file}>
              <button
                type="button"
                data-search-row
                onClick={() => toggleGroup(group.file)}
                aria-expanded={!isCollapsed}
                title={group.file}
                className="w-full flex items-center gap-1 px-2 py-0.5 text-left hover:bg-slate-800/60 focus:bg-slate-800 focus:outline-none"
              >
                {isCollapsed ? (
                  <ChevronRight className="w-3 h-3 shrink-0 text-slate-500" aria-hidden="true" />
                ) : (
                  <ChevronDown className="w-3 h-3 shrink-0 text-slate-500" aria-hidden="true" />
                )}
                <span className="shrink-0 text-[11px] text-slate-200">{name}</span>
                {dir && (
                  <span className="flex-1 min-w-0 truncate text-[10px] text-slate-500">{dir}</span>
                )}
                <span
                  className="shrink-0 ml-auto min-w-[16px] px-1 rounded-full bg-slate-700/70 text-[10px] text-slate-300 text-center"
                  aria-label={`${count} ${count === 1 ? 'match' : 'matches'}`}
                >
                  {count}
                </span>
              </button>
              {!isCollapsed && (
                // The rule under the file name is the tree's indent guide: it
                // ties a run of rows to the file above them once the list is
                // long enough to scroll a file header out of view.
                <div className="border-l border-slate-800 ml-3">
                  {group.hits.map((hit, i) => (
                    <button
                      key={`${hit.line}-${i}`}
                      type="button"
                      data-search-row
                      onClick={() => onOpenHit(hit)}
                      title={`${group.file}:${hit.line}`}
                      className="w-full text-left pl-6 pr-3 py-0.5 flex gap-2 hover:bg-slate-800/60 focus:bg-slate-800 focus:outline-none"
                    >
                      <span className="shrink-0 text-[11px] font-mono text-slate-600 w-8 text-right">
                        {hit.line}
                      </span>
                      <span className="truncate text-[11px] font-mono text-slate-300">
                        {lineSegments(hit).map((seg, s) =>
                          seg.match ? (
                            <mark key={s} className="bg-blue-500/30 text-blue-100 rounded-[2px]">
                              {seg.text}
                            </mark>
                          ) : (
                            <React.Fragment key={s}>{seg.text}</React.Fragment>
                          ),
                        )}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};

export default SearchPanel;
