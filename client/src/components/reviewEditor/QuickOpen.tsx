/**
 * QuickOpen — Cmd/Ctrl+P over the changed files.
 *
 * On a sixty-file pull request the explorer tree stops being the fast way to
 * reach a file you already know the name of. This is the same affordance VS
 * Code trained everyone on, over the same candidate set: the files in this diff.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { fuzzyFilter } from '@runhq/ui';

/**
 * How many results are rendered. A repository index can hold thousands of paths
 * (the server caps its listing at 20,000), and mounting one button per path on
 * an empty query froze the editor for a visible beat. Nobody scrolls past the
 * first screenful of a fuzzy list — they type another character.
 */
const MAX_RESULTS = 100;

export interface QuickOpenEntry {
  /** The file's path — its identity, and what the caller opens. */
  id: string;
  /** Display path, and the string matched against. */
  path: string;
  /** Render de-emphasised (e.g. already signed off). */
  dimmed?: boolean;
}

/** Split a path into matched/unmatched runs for highlighting. */
function highlight(path: string, matched: number[]): React.ReactNode {
  if (matched.length === 0) return path;
  const hit = new Set(matched);
  const out: React.ReactNode[] = [];
  let run = '';
  let runHit = hit.has(0);
  for (let i = 0; i < path.length; i++) {
    const isHit = hit.has(i);
    if (isHit !== runHit) {
      out.push(runHit ? <mark key={i} className="bg-transparent text-blue-300">{run}</mark> : run);
      run = '';
      runHit = isHit;
    }
    run += path[i];
  }
  out.push(runHit ? <mark key="last" className="bg-transparent text-blue-300">{run}</mark> : run);
  return out;
}

export const QuickOpen: React.FC<{
  entries: QuickOpenEntry[];
  /** Accessible name + placeholder; the candidate set differs per surface. */
  label?: string;
  onPick: (id: string) => void;
  onClose: () => void;
}> = ({ entries, label = 'Go to changed file', onPick, onClose }) => {
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const ranked = useMemo(() => fuzzyFilter(entries, query, (e) => e.path), [entries, query]);
  const results = useMemo(() => ranked.slice(0, MAX_RESULTS), [ranked]);
  const hidden = ranked.length - results.length;
  // A narrowing query can strand the cursor past the end of the list.
  const active = Math.min(cursor, Math.max(results.length - 1, 0));

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setCursor((c) => Math.min(c + 1, results.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setCursor((c) => Math.max(c - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const pick = results[active];
      if (pick) onPick(pick.item.id);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  };

  return (
    <div
      className="absolute inset-0 z-30 flex justify-center pt-10 bg-slate-950/50"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-label="Go to file"
        className="w-[min(560px,90%)] h-fit max-h-[70%] flex flex-col rounded-md border border-slate-700 bg-slate-900 shadow-2xl overflow-hidden"
      >
        <div className="flex items-center gap-2 px-3 py-2 border-b border-slate-800">
          <Search aria-hidden="true" className="w-3.5 h-3.5 text-slate-500" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setCursor(0);
            }}
            onKeyDown={onKeyDown}
            placeholder={`${label}…`}
            aria-label={label}
            className="flex-1 bg-transparent text-[13px] text-slate-100 placeholder:text-slate-600 outline-none"
          />
        </div>
        {results.length === 0 ? (
          <p className="px-3 py-3 text-[12px] text-slate-500">No matching file.</p>
        ) : (
          <ul className="overflow-y-auto">
            {results.map((r, i) => (
              <li key={r.item.id}>
                <button
                  type="button"
                  onMouseEnter={() => setCursor(i)}
                  onClick={() => onPick(r.item.id)}
                  aria-current={i === active}
                  className={`w-full text-left px-3 py-1.5 font-mono text-[12px] truncate ${
                    i === active ? 'bg-slate-700/70 text-white' : 'text-slate-300 hover:bg-slate-800/60'
                  } ${r.item.dimmed ? 'opacity-60' : ''}`}
                >
                  {highlight(r.item.path, r.matched)}
                </button>
              </li>
            ))}
            {hidden > 0 && (
              <li className="px-3 py-1.5 text-[11px] text-slate-600">
                …and {hidden} more — keep typing to narrow
              </li>
            )}
          </ul>
        )}
      </div>
    </div>
  );
};

export default QuickOpen;
