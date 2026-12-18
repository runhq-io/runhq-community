/**
 * The chat composer's `/` and `@` menus: a list over the composer, in a
 * portal so no scrolling pane clips it.
 *
 * Presentational. Focus never leaves the textarea — it owns the keys
 * (↑/↓, Enter/Tab, Esc; see `useComposerCompletion`) and points at the
 * highlighted row with `aria-activedescendant`. A row is picked with a click
 * or a tap; pressing one does not take focus from the textarea, so the soft
 * keyboard stays up.
 */
import React, { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useAnchoredPopover } from '../../hooks/useAnchoredPopover';

export interface CompletionRow {
  key: string;
  label: React.ReactNode;
  detail?: string;
  /** A short label at the row's end (a skill's plugin or source). */
  tag?: string | null;
  icon?: React.ReactNode;
  /** Heading drawn above the first row of each run of the same section. */
  section?: string;
}

/** Widest the menu gets, however wide the composer is. */
const MAX_WIDTH = 640;

export const completionOptionId = (listId: string, index: number): string => `${listId}-opt-${index}`;

export const ComposerCompletionMenu: React.FC<{
  id: string;
  ariaLabel: string;
  anchorRef: RefObject<HTMLElement | null>;
  rows: CompletionRow[];
  activeIndex: number;
  onPick: (index: number) => void;
  onHover: (index: number) => void;
  /** Shown instead of rows when there are none (null: the menu is not drawn). */
  empty?: string | null;
}> = ({ id, ariaLabel, anchorRef, rows, activeIndex, onPick, onHover, empty = null }) => {
  const panelRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const visible = rows.length > 0 || empty !== null;
  useLayoutEffect(() => {
    const w = Math.min(anchorRef.current?.getBoundingClientRect().width ?? 0, MAX_WIDTH);
    if (w !== width) setWidth(w);
  });
  const pos = useAnchoredPopover(visible, anchorRef, panelRef, width);

  useEffect(() => {
    document.getElementById(completionOptionId(id, activeIndex))?.scrollIntoView?.({ block: 'nearest' });
  }, [id, activeIndex, rows]);

  if (!visible) return null;
  return createPortal(
    <div
      ref={panelRef}
      style={{ position: 'fixed', top: pos?.top ?? 0, left: pos?.left ?? 0, width: width || undefined, visibility: pos ? undefined : 'hidden' }}
      className="z-50 overflow-hidden rounded-lg border border-slate-700 bg-slate-800 shadow-xl"
      // Pressing a row must not move focus off the textarea (desktop) or drop
      // the soft keyboard (touch): the pick happens on click.
      onMouseDown={(e) => e.preventDefault()}
    >
      {rows.length === 0 ? (
        <div className="px-3 py-2 text-xs text-slate-400">{empty}</div>
      ) : (
        <div id={id} role="listbox" aria-label={ariaLabel} className="max-h-72 overflow-y-auto overscroll-contain py-1">
          {rows.map((row, i) => {
            const heading = row.section && row.section !== rows[i - 1]?.section ? row.section : null;
            const active = i === activeIndex;
            return (
              <React.Fragment key={row.key}>
                {heading && (
                  <div role="presentation" className={`px-3 pt-1.5 pb-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-500 ${i > 0 ? 'mt-1 border-t border-slate-700/70' : ''}`}>
                    {heading}
                  </div>
                )}
                <div
                  id={completionOptionId(id, i)}
                  role="option"
                  aria-selected={active}
                  onMouseMove={() => { if (!active) onHover(i); }}
                  onClick={() => onPick(i)}
                  className={`flex items-baseline gap-2 px-3 py-2 sm:py-1.5 cursor-pointer min-w-0 ${active ? 'bg-slate-700' : ''}`}
                >
                  {row.icon && <span className="self-center shrink-0 text-slate-400">{row.icon}</span>}
                  <span className="shrink-0 max-w-[60%] truncate font-mono text-[12px] text-slate-100">{row.label}</span>
                  {row.detail && <span className="min-w-0 flex-1 truncate text-xs text-slate-400">{row.detail}</span>}
                  {row.tag && <span className="ml-auto shrink-0 rounded bg-slate-900/70 px-1.5 text-[10px] text-slate-400">{row.tag}</span>}
                </div>
              </React.Fragment>
            );
          })}
        </div>
      )}
    </div>,
    document.body,
  );
};

/** `text` with the characters at `matched` emphasised. */
export function highlightMatches(text: string, matched: readonly number[]): React.ReactNode {
  if (matched.length === 0) return text;
  const hit = new Set(matched);
  const out: React.ReactNode[] = [];
  let run = '';
  let runHit = hit.has(0);
  for (let i = 0; i <= text.length; i++) {
    const isHit = hit.has(i);
    if (i === text.length || isHit !== runHit) {
      if (run) out.push(runHit ? <mark key={i} className="bg-transparent text-blue-300">{run}</mark> : run);
      run = '';
      runHit = isHit;
    }
    run += text[i] ?? '';
  }
  return out;
}
