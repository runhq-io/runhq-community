/**
 * The Tickets list's controls, under its search row:
 *
 *   Open 24   Closed 12   Archived            Group: Stage ▾   [filter]
 *   Created by Charm ×   No agent ×
 *
 * Tabs say which part of a ticket's life is on screen; Group says how it is
 * split; the filter narrows it. Every narrowing in force is named as a chip
 * under the tabs, so a short list always says why it is short.
 *
 * Both menus render in a portal anchored to their trigger (never absolute
 * inside the list, which clips them).
 */
import React, { useCallback, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, ListFilter, X } from 'lucide-react';
import { TICKET_VIEWS, type SortMode, type TicketGroupBy, type TicketView } from '@runhq/ui';
import { useAnchoredPopover } from '../../hooks/useAnchoredPopover';
import { useDismissOnOutside, type DismissReason } from '../../hooks/useDismissOnOutside';
import { GROUP_BY_LABEL, VIEW_LABEL } from './ticketPresentation';

// ── Tabs ────────────────────────────────────────────────────────────────────

export const TicketTabs: React.FC<{
  view: TicketView | null;
  counts: Partial<Record<TicketView, number>>;
  onChange: (view: TicketView) => void;
}> = ({ view, counts, onChange }) => {
  const buttons = useRef(new Map<TicketView, HTMLButtonElement>());
  const onKeyDown = (e: React.KeyboardEvent) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const at = view ? TICKET_VIEWS.indexOf(view) : 0;
    const next = TICKET_VIEWS[(at + step + TICKET_VIEWS.length) % TICKET_VIEWS.length]!;
    onChange(next);
    buttons.current.get(next)?.focus();
  };
  return (
    <div role="tablist" aria-label="Tickets" onKeyDown={onKeyDown} className="flex min-w-0 items-stretch gap-4">
      {TICKET_VIEWS.map((id) => {
        const selected = id === view;
        const count = counts[id];
        return (
          <button
            key={id}
            ref={(el) => { if (el) buttons.current.set(id, el); else buttons.current.delete(id); }}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected || (view === null && id === 'open') ? 0 : -1}
            onClick={() => onChange(id)}
            className={`-mb-px flex h-10 min-w-0 items-center gap-1.5 whitespace-nowrap border-b-2 text-xs transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-300 lg:h-8 ${
              selected ? 'border-blue-300 font-medium text-slate-100' : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            {VIEW_LABEL[id]}
            {count !== undefined && <span className="tabular-nums text-slate-500">{count}</span>}
          </button>
        );
      })}
    </div>
  );
};

// ── Menus ───────────────────────────────────────────────────────────────────

export interface MenuOption<K extends string> {
  key: K;
  label: string;
  icon?: React.ReactNode;
  count?: number;
}

export interface MenuSection {
  title?: string;
  options: readonly MenuOption<string>[];
  value: string;
  onChange: (key: string) => void;
}

function usePopover(width: number, align: 'left' | 'right') {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const pos = useAnchoredPopover(open, btnRef, panelRef, width, align);
  const dismiss = useCallback((reason: DismissReason) => {
    setOpen(false);
    if (reason === 'escape') btnRef.current?.focus();
  }, []);
  const inside = useMemo(() => [btnRef, panelRef], []);
  useDismissOnOutside(open, inside, dismiss, { ignoreOverlaysAbove: true });
  return { open, setOpen, btnRef, panelRef, pos };
}

const MenuPanel: React.FC<{
  label: string;
  width: number;
  panelRef: React.RefObject<HTMLDivElement>;
  pos: { top: number; left: number } | null;
  sections: readonly MenuSection[];
  onPicked: () => void;
}> = ({ label, width, panelRef, pos, sections, onPicked }) => createPortal(
  <div
    ref={panelRef}
    role="menu"
    aria-label={label}
    style={{ position: 'fixed', top: pos?.top ?? 0, left: pos?.left ?? 0, width, visibility: pos ? undefined : 'hidden' }}
    className="z-50 max-h-[min(32rem,calc(100vh-2rem))] overflow-y-auto rounded-xl border border-slate-700 bg-slate-800 py-1.5 shadow-xl"
  >
    {sections.map((section, i) => (
      <div key={section.title ?? i} role="group" aria-label={section.title}>
        {i > 0 && <div className="my-1.5 border-t border-slate-700/70" aria-hidden />}
        {section.title && <div className="px-3 pb-1 pt-0.5 text-[11px] font-medium text-slate-500">{section.title}</div>}
        {section.options.map((opt) => {
          const checked = opt.key === section.value;
          return (
            <button
              key={opt.key}
              type="button"
              role="menuitemradio"
              aria-checked={checked}
              onClick={() => { section.onChange(opt.key); onPicked(); }}
              className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[13px] text-slate-200 transition-colors hover:bg-slate-700/60 focus-visible:bg-slate-700/60 focus-visible:outline-none"
            >
              {opt.icon && <span className="flex shrink-0 items-center text-slate-400" aria-hidden>{opt.icon}</span>}
              <span className="min-w-0 flex-1 truncate">{opt.label}</span>
              {opt.count !== undefined && <span className="shrink-0 text-xs tabular-nums text-slate-400">{opt.count}</span>}
              <Check className={`h-3.5 w-3.5 shrink-0 text-blue-300 ${checked ? '' : 'invisible'}`} aria-hidden />
            </button>
          );
        })}
      </div>
    ))}
  </div>,
  document.body,
);

const GROUP_MENU_WIDTH = 200;

export const GroupByMenu: React.FC<{
  value: TicketGroupBy;
  options: readonly TicketGroupBy[];
  onChange: (by: TicketGroupBy) => void;
}> = ({ value, options, onChange }) => {
  const { open, setOpen, btnRef, panelRef, pos } = usePopover(GROUP_MENU_WIDTH, 'right');
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Group by: ${GROUP_BY_LABEL[value]}`}
        className={`flex h-9 shrink-0 items-center gap-1 rounded-lg px-2 text-xs transition-colors lg:h-7 ${
          open ? 'bg-slate-700 text-slate-100' : 'text-slate-400 hover:bg-slate-700/60 hover:text-slate-100'
        }`}
      >
        <span>Group:</span>
        <span className="font-medium text-slate-200">{GROUP_BY_LABEL[value]}</span>
        <ChevronDown className={`h-3.5 w-3.5 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden />
      </button>
      {open && (
        <MenuPanel
          label="Group by"
          width={GROUP_MENU_WIDTH}
          panelRef={panelRef}
          pos={pos}
          onPicked={() => setOpen(false)}
          sections={[{
            options: options.map((k) => ({ key: k, label: GROUP_BY_LABEL[k] })),
            value,
            onChange: (k) => onChange(k as TicketGroupBy),
          }]}
        />
      )}
    </>
  );
};

const FILTER_MENU_WIDTH = 248;

export const FilterMenu: React.FC<{
  sections: readonly MenuSection[];
  /** Light the trigger: something narrows the list. */
  narrowing: boolean;
}> = ({ sections, narrowing }) => {
  const { open, setOpen, btnRef, panelRef, pos } = usePopover(FILTER_MENU_WIDTH, 'right');
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Filter and sort tickets"
        title="Filter and sort"
        className={`relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg transition-colors lg:h-7 lg:w-7 ${
          open || narrowing ? 'bg-slate-700 text-slate-100' : 'text-slate-400 hover:bg-slate-700/60 hover:text-slate-100'
        }`}
      >
        <ListFilter className="h-4 w-4 lg:h-3.5 lg:w-3.5" />
        {narrowing && <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-blue-300" aria-hidden />}
      </button>
      {open && (
        <MenuPanel
          label="Filter and sort tickets"
          width={FILTER_MENU_WIDTH}
          panelRef={panelRef}
          pos={pos}
          onPicked={() => setOpen(false)}
          sections={sections}
        />
      )}
    </>
  );
};

// ── Chips ───────────────────────────────────────────────────────────────────

export interface FilterChip {
  key: string;
  label: string;
  icon?: React.ReactNode;
  onClear: () => void;
}

export const FilterChips: React.FC<{ chips: readonly FilterChip[] }> = ({ chips }) => {
  if (chips.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5" data-testid="ticket-filter-chips">
      {chips.map((c) => (
        <span
          key={c.key}
          className="inline-flex h-6 max-w-full items-center gap-1.5 rounded-full bg-blue-900/40 pl-2 pr-1 text-[12px] text-blue-100 ring-1 ring-inset ring-blue-300/30"
        >
          {c.icon}
          <span className="min-w-0 truncate">{c.label}</span>
          <button
            type="button"
            onClick={c.onClear}
            aria-label={`Clear ${c.label}`}
            className="rounded-full p-0.5 text-blue-200/80 transition-colors hover:bg-blue-800/60 hover:text-blue-50"
          >
            <X className="h-3 w-3" aria-hidden />
          </button>
        </span>
      ))}
    </div>
  );
};

export const SORT_OPTIONS: readonly MenuOption<SortMode>[] = [
  { key: 'created', label: 'Newest' },
  { key: 'updated', label: 'Recently updated' },
  { key: 'votes', label: 'Most votes' },
  { key: 'manual', label: 'Manual' },
];
