/**
 * Ctrl+R in the chat composer: reverse search through what was said in this
 * conversation, the terminal's reverse-i-search (`searchPromptHistory`).
 *
 * A panel over the composer with its own search field. Typing filters; Ctrl+R
 * or ↑ steps to the next older match, ↓ back to newer; Enter (or a click)
 * puts the match in the composer, replacing what was typed; Esc — or leaving
 * the field — cancels and leaves the composer as it was. The newest match
 * sits nearest the composer, as the terminal's history runs.
 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Search } from 'lucide-react';
import { isHistorySearchKey, searchPromptHistory, type PromptHistoryMatch } from '@runhq/ui';
import { useAnchoredPopover } from '../../hooks/useAnchoredPopover';

const MAX_WIDTH = 640;

function MatchText({ match, length }: { match: PromptHistoryMatch; length: number }) {
  if (match.at < 0 || length === 0) return <>{match.text}</>;
  return (
    <>
      {match.text.slice(0, match.at)}
      <mark className="rounded-sm bg-amber-400/25 text-amber-100">{match.text.slice(match.at, match.at + length)}</mark>
      {match.text.slice(match.at + length)}
    </>
  );
}

export const PromptHistorySearch: React.FC<{
  anchorRef: RefObject<HTMLElement | null>;
  /** Oldest first, as `promptHistoryOf` gives it. */
  history: readonly string[];
  /** The match chosen, or null for cancelled. */
  onDone: (text: string | null) => void;
}> = ({ anchorRef, history, onDone }) => {
  const [query, setQuery] = useState('');
  /** Position in `matches` (0: the newest). */
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const matches = useMemo(() => searchPromptHistory(history, query), [history, query]);
  const current = Math.min(index, Math.max(matches.length - 1, 0));

  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const w = Math.min(anchorRef.current?.getBoundingClientRect().width ?? 0, MAX_WIDTH);
    if (w !== width) setWidth(w);
  });
  const pos = useAnchoredPopover(true, anchorRef, panelRef, width);

  // Focus once placed: the panel is hidden until then, and a hidden field takes no focus.
  const placed = pos !== null;
  useLayoutEffect(() => {
    if (placed) inputRef.current?.focus();
  }, [placed]);
  useEffect(() => { setIndex(0); }, [query]);
  useEffect(() => {
    panelRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [current, matches]);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (isHistorySearchKey(e) || (e.key === 'ArrowUp' && !e.shiftKey)) {
      e.preventDefault();
      setIndex(Math.min(current + 1, Math.max(matches.length - 1, 0)));
    } else if (e.key === 'ArrowDown' && !e.shiftKey) {
      e.preventDefault();
      setIndex(Math.max(current - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      onDone(matches[current]?.text ?? null);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onDone(null);
    }
  };

  // Newest at the bottom, next to the composer: drawn in reverse.
  const drawn = matches.map((m, i) => ({ m, i })).reverse();
  return createPortal(
    <div
      ref={panelRef}
      style={{ position: 'fixed', top: pos?.top ?? 0, left: pos?.left ?? 0, width: width || undefined, visibility: pos ? undefined : 'hidden' }}
      className="z-50 overflow-hidden rounded-lg border border-slate-700 bg-slate-800 shadow-xl"
      onMouseDown={(e) => { if (e.target !== inputRef.current) e.preventDefault(); }}
    >
      {matches.length === 0 ? (
        <div className="px-3 py-2 text-xs text-slate-400">{history.length === 0 ? 'No messages yet' : 'No match'}</div>
      ) : (
        <div role="listbox" aria-label="Earlier messages" className="max-h-72 overflow-y-auto overscroll-contain py-1">
          {drawn.map(({ m, i }) => (
            <div
              key={m.text}
              role="option"
              aria-selected={i === current}
              onMouseMove={() => { if (i !== current) setIndex(i); }}
              onClick={() => onDone(m.text)}
              className={`px-3 py-1.5 cursor-pointer text-[13px] leading-snug text-slate-200 whitespace-pre-wrap break-words line-clamp-3 ${i === current ? 'bg-slate-700' : ''}`}
            >
              <MatchText match={m} length={query.length} />
            </div>
          ))}
        </div>
      )}
      <label className="flex items-center gap-2 border-t border-slate-700 px-3 py-1.5">
        <Search className="w-3.5 h-3.5 shrink-0 text-slate-400" aria-hidden />
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
          onBlur={() => onDone(null)}
          aria-label="Search earlier messages"
          placeholder="Search earlier messages"
          spellCheck={false}
          className="min-w-0 flex-1 bg-transparent text-[13px] text-slate-100 placeholder-slate-500 focus:outline-none focus-visible:ring-0 focus-visible:ring-offset-0"
        />
        {matches.length > 0 && <span className="shrink-0 tabular-nums text-[11px] text-slate-500">{current + 1}/{matches.length}</span>}
      </label>
    </div>,
    document.body,
  );
};

/**
 * Opens the search on Ctrl+R in the composer and puts the chosen message in
 * it, caret at the end. The key is taken whenever the composer has focus —
 * an empty history still opens the panel — so on Windows and Linux it never
 * falls through to reload the page mid-sentence.
 */
export function usePromptHistorySearch(
  ref: RefObject<HTMLTextAreaElement | null>,
  setValue: (value: string) => void,
  enabled: boolean,
): { open: boolean; onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => boolean; done: (text: string | null) => void } {
  const [open, setOpen] = useState(false);
  const pendingEnd = useRef(false);

  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (!enabled || e.nativeEvent.isComposing || !isHistorySearchKey(e)) return false;
      e.preventDefault();
      setOpen(true);
      return true;
    },
    [enabled],
  );

  const done = useCallback(
    (text: string | null) => {
      setOpen(false);
      if (text !== null) setValue(text);
      pendingEnd.current = true;
    },
    [setValue],
  );

  // Back to the composer once the panel is gone, caret after the text.
  useLayoutEffect(() => {
    if (open || !pendingEnd.current) return;
    pendingEnd.current = false;
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  });

  return { open, onKeyDown, done };
}
