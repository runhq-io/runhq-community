/**
 * The CRM's list controls — one look and one behaviour for Users, Accounts
 * and an account's own users: the stage dropdown (a SERVER filter), the search
 * box (server-side, debounced), and the footer that says what is loaded and
 * offers the next page.
 */
import React, { useEffect, useRef, useState, type RefObject } from 'react';
import { Check, ChevronDown, ChevronLeft, Loader, Search, SlidersHorizontal, X } from 'lucide-react';

/** How long a typed search waits before it becomes a server round-trip. */
export const SEARCH_DEBOUNCE_MS = 300;

/** The row's own controls: a click on one does what it does, never opens the row. */
const ROW_CONTROLS = 'a, button, select, input, textarea, label, [role="menu"], [role="listbox"], [role="dialog"]';

/**
 * A list row that opens what it is about from anywhere on it — not only from
 * its name. A click on one of the row's own controls (the role select, a
 * account chip, an email) keeps doing its own thing, and a click that ends
 * a text selection selects text. The name stays a button, for the keyboard.
 */
export function openOnRowClick(open: () => void): { onClick: (e: React.MouseEvent) => void } {
  return {
    onClick: (e) => {
      if (e.defaultPrevented) return;
      if (e.target instanceof Element && e.target.closest(ROW_CONTROLS)) return;
      if (window.getSelection?.()?.toString()) return;
      open();
    },
  };
}

/** `value`, trimmed, once it has stopped changing for {@link SEARCH_DEBOUNCE_MS}. */
export function useDebouncedQuery(value: string): string {
  const [query, setQuery] = useState(value.trim());
  useEffect(() => {
    const t = setTimeout(() => setQuery(value.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [value]);
  return query;
}

/**
 * A CRM page's column — the reference design's proportions: up to 1280px
 * wide, 40px from the edges on a desktop, 32px from the top bar.
 */
export const CRM_PAGE = 'mx-auto w-full max-w-[1280px] px-5 pb-12 pt-6 sm:px-8 lg:px-10 lg:pt-8';

/**
 * The CRM's primary and secondary buttons. Primary is the accent with dark
 * ink — one per view, the thing the view is for; secondary is outlined.
 */
export const PRIMARY_BUTTON =
  'inline-flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-blue-300 px-3.5 text-xs font-semibold text-slate-950 transition-colors hover:bg-blue-200 disabled:cursor-not-allowed disabled:bg-slate-700 disabled:text-slate-400';
export const SECONDARY_BUTTON =
  'inline-flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-600 bg-slate-800/60 px-3.5 text-xs font-medium text-slate-200 transition-colors hover:border-slate-500 hover:bg-slate-700/60 disabled:cursor-not-allowed disabled:opacity-40';

/** A list toolbar's button — Columns, Import: one size, never wrapping. */
export const TOOLBAR_BUTTON =
  'flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-700 bg-slate-800/60 px-3 text-xs text-slate-300 transition-colors hover:border-slate-600 hover:text-slate-100';

/** A list filter's trigger — Stage, Role, Calls: one shape, lit while it narrows the list. */
export const filterTrigger = (narrowing: boolean) =>
  `flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-3 text-xs transition-colors ${
    narrowing
      ? 'border-blue-500/60 bg-blue-500/10 text-blue-200'
      : 'border-slate-700 bg-slate-800/60 text-slate-300 hover:border-slate-600'
  }`;

/** A filter menu's row, and its trailing action (Edit stages…). */
const MENU_ROW = 'flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-slate-200 hover:bg-slate-700/60';

/**
 * One choice from a list that narrows what is shown — a list's stage, the
 * call log's Missed | Voicemail | Open: a single dropdown, however many
 * choices there are. The trigger says what it filters ("Stage") and, while
 * narrowing, by what ("Stage: Lead"). `allId` is the choice that narrows
 * nothing. A short, fixed choice of views is a {@link SegmentedControl}.
 */
export function FilterSelect<T extends string>({
  label,
  options,
  value,
  onChange,
  allId,
  action,
  testId,
}: {
  /** What the list is filtered by: "Stage". */
  label: string;
  options: readonly { id: T; label: string }[];
  value: T;
  onChange: (id: T) => void;
  allId: T;
  /** A menu-end action — the pipeline editor's "Edit stages…". */
  action?: { label: string; onClick: () => void };
  testId?: string;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  useDismissOnOutsideClick(rootRef, open, () => setOpen(false));

  const selected = options.find((o) => o.id === value);
  const narrowing = value !== allId && !!selected;

  const show = () => {
    setActive(Math.max(0, options.findIndex((o) => o.id === value)));
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };
  const pick = (id: T) => {
    onChange(id);
    close();
  };

  useEffect(() => {
    if (open) listRef.current?.focus();
  }, [open]);

  const onListKey = (e: React.KeyboardEvent) => {
    const last = options.length - 1;
    const moves: Record<string, number> = { ArrowDown: Math.min(active + 1, last), ArrowUp: Math.max(active - 1, 0), Home: 0, End: last };
    if (e.key in moves) { e.preventDefault(); setActive(moves[e.key]!); }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(options[active]!.id); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'Tab') setOpen(false);
  };

  return (
    <div className="relative" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        data-testid={testId}
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={(e) => {
          if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); show(); }
        }}
        className={filterTrigger(narrowing)}
      >
        <span>{label}{narrowing && <>: <span className="font-medium">{selected.label}</span></>}</span>
        <ChevronDown className={`h-3.5 w-3.5 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden />
      </button>
      {open && (
        <div className="absolute left-0 z-20 mt-1 w-52 overflow-hidden rounded-lg border border-slate-700 bg-slate-800 py-1 shadow-xl">
          <ul
            ref={listRef}
            role="listbox"
            aria-label={label}
            tabIndex={-1}
            aria-activedescendant={testId ? `${testId}-${options[active]?.id}` : undefined}
            onKeyDown={onListKey}
            className="max-h-72 overflow-y-auto focus:outline-none"
          >
            {options.map((option, i) => {
              const on = option.id === value;
              return (
                <li
                  key={option.id}
                  id={testId ? `${testId}-${option.id}` : undefined}
                  role="option"
                  aria-selected={on}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => pick(option.id)}
                  className={`${MENU_ROW} cursor-pointer ${i === active ? 'bg-slate-700/60' : ''}`}
                >
                  <span className="flex-1 truncate">{option.label}</span>
                  {on && <Check className="h-3.5 w-3.5 shrink-0 text-blue-300" aria-hidden />}
                </li>
              );
            })}
          </ul>
          {action && (
            <>
              <div className="my-1 border-t border-slate-700" />
              <button
                type="button"
                onClick={() => { setOpen(false); action.onClick(); }}
                className={`${MENU_ROW} text-xs text-slate-400`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden />
                {action.label}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export const SearchBox: React.FC<{
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}> = ({ value, onChange, placeholder }) => (
  <div className="relative min-w-[12rem] max-w-sm flex-1">
    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
    <input
      type="text"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      className="h-8 w-full rounded-lg border border-slate-700 bg-slate-800/60 pl-8 pr-8 text-xs text-slate-200 placeholder-slate-500 focus:border-blue-500 focus:outline-none"
    />
    {value && (
      <button
        type="button"
        onClick={() => onChange('')}
        className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-700"
        aria-label="Clear search"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    )}
  </div>
);

/** A page's way back to where it was opened from, named by that place: "‹ People", "‹ Acme". */
export const BackLink: React.FC<{ to: string; onClick: () => void }> = ({ to, onClick }) => (
  <button
    type="button"
    onClick={onClick}
    aria-label={`Back to ${to}`}
    className="-ml-2 inline-flex max-w-xs items-center gap-1 rounded px-2 py-1 text-xs text-slate-400 hover:bg-slate-800 hover:text-slate-200"
  >
    <ChevronLeft className="h-3.5 w-3.5 shrink-0" /> <span className="truncate">{to}</span>
  </button>
);

/** A quiet header action — Merge, Delete, Inbox: present, never louder than the page. */
export const QuietButton: React.FC<React.ButtonHTMLAttributes<HTMLButtonElement> & { danger?: boolean }> = ({ danger, className, ...props }) => (
  <button
    type="button"
    {...props}
    className={`inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-slate-400 hover:bg-slate-800 ${
      danger ? 'hover:text-rose-300' : 'hover:text-slate-200'
    } ${className ?? ''}`}
  />
);

/**
 * The top of a person's page: the way back, the page's quiet actions, who it
 * is — name, their stage (`stage`, the pill that moves them) and a badge when
 * there is something true to say (an app member's widget role) — one line of
 * facts, and on the right the ways to reach them (`verbs`).
 */
export const PersonHeader: React.FC<{
  backTo: string;
  onBack: () => void;
  actions?: React.ReactNode;
  name: string;
  stage?: React.ReactNode;
  badge?: string;
  meta: React.ReactNode;
  verbs?: React.ReactNode;
}> = ({ backTo, onBack, actions, name, stage, badge, meta, verbs }) => (
  <header className="shrink-0 border-b border-slate-700/70 bg-slate-800/50 px-8 pb-5 pt-3">
    <div className="flex items-center gap-1">
      <BackLink to={backTo} onClick={onBack} />
      {actions && <div className="ml-auto flex items-center gap-1">{actions}</div>}
    </div>
    <div className="mt-2 flex flex-wrap items-center gap-x-8 gap-y-4">
      <div className="flex min-w-0 items-center gap-4">
        <Initial name={name} size="xl" />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <h2 className="truncate text-[22px] font-semibold tracking-tight text-slate-100">{name}</h2>
            {stage}
            {badge && <StatusChip tone="neutral">{badge}</StatusChip>}
          </div>
          <div className="mt-1.5 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs text-slate-400">{meta}</div>
        </div>
      </div>
      {verbs && <div className="ml-auto">{verbs}</div>}
    </div>
  </header>
);

/** A one-line confirmation under the actions that asked for it, with its own refusal line. */
export const ConfirmBar: React.FC<{
  label: string;
  action: string;
  danger?: boolean;
  busy: boolean;
  /** The action cannot be taken yet (what it would do is still being read, or it would do nothing). */
  confirmDisabled?: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
  children: React.ReactNode;
}> = ({ label, action, danger, busy, confirmDisabled, error, onCancel, onConfirm, children }) => (
  <div
    className={`mt-2 rounded-lg border px-3 py-2 text-xs ${danger ? 'border-rose-800/60 bg-rose-950/40' : 'border-blue-800/60 bg-blue-950/40'}`}
    role="alertdialog"
    aria-label={label}
  >
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-slate-300">{children}</span>
      <span className="ml-auto flex gap-2">
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="h-7 rounded-md border border-slate-600 px-2.5 text-slate-200 hover:bg-slate-700/60 disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={onConfirm}
          disabled={busy || confirmDisabled}
          className={`inline-flex h-7 items-center gap-1 rounded-md px-2.5 font-semibold text-slate-950 disabled:opacity-50 ${
            danger ? 'bg-rose-300 hover:bg-rose-200' : 'bg-blue-300 hover:bg-blue-200'
          }`}
        >
          {busy && <Loader className="h-3 w-3 animate-spin" />}
          {action}
        </button>
      </span>
    </div>
    {error && <p className="mt-1.5 text-rose-300" role="alert">{error}</p>}
  </div>
);

/** What is loaded, and the next page. */
export const ListFooter: React.FC<{
  summary: string;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
}> = ({ summary, hasMore, loadingMore, onLoadMore }) => (
  <div className="flex shrink-0 items-center justify-between gap-3 border-t border-slate-800 px-6 py-3 text-xs text-slate-500">
    <span>{summary}</span>
    {hasMore && (
      <button
        type="button"
        onClick={onLoadMore}
        disabled={loadingMore}
        className="flex items-center gap-1 rounded border border-slate-700 px-2 py-1 text-slate-300 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
      >
        {loadingMore && <Loader className="h-3 w-3 animate-spin" />}
        Load more
      </button>
    )}
  </div>
);

/** A menu's dismissal: a mousedown outside `ref` while `open` calls `onDismiss`. */
export function useDismissOnOutsideClick(ref: RefObject<HTMLElement>, open: boolean, onDismiss: () => void): void {
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) dismiss.current();
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [ref, open]);
}

/** "3 people", "1 account". */
export function count(n: number, one: string, many: string): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

/** An avatar's sizes: a row's (`sm` round, for a person; `md` square, for an account), a dock's, a page header's. */
const INITIAL_SIZES = {
  sm: 'mt-px h-6 w-6 rounded-full text-[11px]',
  /** A person in a list row (the Overview, the Inbox): a circle, as people are drawn. */
  person: 'h-9 w-9 rounded-full text-sm',
  md: 'h-8 w-8 rounded-lg text-[13px]',
  lg: 'h-10 w-10 rounded-lg text-base',
  xl: 'h-[52px] w-[52px] rounded-xl text-xl',
} as const;

/**
 * A person's or account's first letter, as their avatar — one quiet tint for
 * everyone, so a list of them reads as texture, not confetti.
 */
export const Initial: React.FC<{ name: string; size: keyof typeof INITIAL_SIZES }> = ({ name, size }) => {
  const letter = (name.trim().match(/[\p{L}\p{N}]/u)?.[0] ?? '?').toUpperCase();
  return (
    <span
      aria-hidden
      className={`flex shrink-0 select-none items-center justify-center bg-indigo-900/40 font-semibold text-indigo-200 ${INITIAL_SIZES[size]}`}
    >
      {letter}
    </span>
  );
};

/** The CRM's status colours — one meaning each, wherever a status is said. */
export type ChipTone = 'neutral' | 'good' | 'warn' | 'bad' | 'info' | 'accent';

/** A chip's colours by tone (StatusChip; crmFields' StagePill). */
export const CHIP_TONES: Record<ChipTone, string> = {
  neutral: 'bg-slate-700/70 text-slate-300',
  good: 'bg-emerald-900/50 text-emerald-300',
  warn: 'bg-amber-900/50 text-amber-300',
  bad: 'bg-rose-900/50 text-rose-300',
  info: 'bg-sky-900/60 text-sky-200',
  accent: 'bg-indigo-900/60 text-indigo-200',
};

/** A status, said the same way on every CRM screen: Live, Draft, Needs reply, Replied, Running. */
export const StatusChip: React.FC<{ tone: ChipTone; children: React.ReactNode; title?: string; testId?: string }> = ({
  tone,
  children,
  title,
  testId,
}) => (
  <span
    title={title}
    data-testid={testId}
    className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-md px-1.5 py-[3px] text-[11px] font-semibold leading-none ${CHIP_TONES[tone]}`}
  >
    {children}
  </span>
);

/**
 * A section's second-level views — Calls' Campaigns | Caller, Outreach's
 * Queue | Activity | Playbook, Settings' tabs, a message's Message | People.
 * One look under the CRM's own strip; scrolls sideways on a phone.
 */
export function SubTabs<T extends string>({
  tabs,
  value,
  onChange,
  label,
  testIdPrefix,
  className,
}: {
  tabs: readonly { id: T; label: string; badge?: React.ReactNode }[];
  value: T | null;
  onChange: (id: T) => void;
  /** The tab list's accessible name. */
  label: string;
  testIdPrefix?: string;
  /** Placement (padding, borders) — the look is fixed. */
  className?: string;
}) {
  return (
    <div role="tablist" aria-label={label} className={`flex shrink-0 gap-5 overflow-x-auto [scrollbar-width:none] ${className ?? ''}`}>
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          aria-selected={value === tab.id}
          data-testid={testIdPrefix ? `${testIdPrefix}${tab.id}` : undefined}
          onClick={() => onChange(tab.id)}
          className={`-mb-px whitespace-nowrap border-b-2 py-2.5 text-sm transition-colors ${
            value === tab.id ? 'border-blue-300 font-semibold text-slate-100' : 'border-transparent text-slate-400 hover:text-slate-200'
          }`}
        >
          {tab.label}
          {tab.badge}
        </button>
      ))}
    </div>
  );
}

/**
 * One choice among a few that narrows what is shown below it — the Inbox's
 * Open | Waiting | All, a person's Conversations | Notes | Log. A filter, so
 * a radio group (arrow keys move it); a section's own views are
 * {@link SubTabs}.
 */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  label,
  testIdPrefix,
  className,
}: {
  options: readonly { id: T; label: string; badge?: React.ReactNode }[];
  value: T;
  onChange: (id: T) => void;
  /** The group's accessible name. */
  label: string;
  testIdPrefix?: string;
  /** Placement — the look is fixed. */
  className?: string;
}) {
  const step = (e: React.KeyboardEvent, from: number) => {
    const by = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!by) return;
    e.preventDefault();
    const next = options[(from + by + options.length) % options.length]!;
    onChange(next.id);
    (e.currentTarget.parentElement?.children[options.indexOf(next)] as HTMLElement | undefined)?.focus();
  };
  return (
    <div role="radiogroup" aria-label={label} className={`flex shrink-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] ${className ?? ''}`}>
      {options.map((option, i) => {
        const on = value === option.id;
        return (
          <button
            key={option.id}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={on ? 0 : -1}
            data-testid={testIdPrefix ? `${testIdPrefix}${option.id}` : undefined}
            onClick={() => onChange(option.id)}
            onKeyDown={(e) => step(e, i)}
            className={`h-7 whitespace-nowrap rounded-full px-3 text-xs font-medium ring-1 ring-inset transition-colors ${
              on ? 'bg-blue-900/50 text-slate-100 ring-blue-300/70' : 'text-slate-400 ring-slate-700 hover:text-slate-200 hover:ring-slate-600'
            }`}
          >
            {option.label}
            {option.badge}
          </button>
        );
      })}
    </div>
  );
}

/**
 * An editor footer's button — Save, Save draft, Go live, Publish, Done: one
 * shape. `primary` is the footer's one main action; `busy` spins in place of
 * nothing moving.
 */
export const EditorButton: React.FC<React.ButtonHTMLAttributes<HTMLButtonElement> & { primary?: boolean; busy?: boolean }> = ({
  primary,
  busy,
  children,
  className,
  ...props
}) => (
  <button
    type="button"
    {...props}
    className={`inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-3.5 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
      primary ? 'bg-blue-300 font-semibold text-slate-950 enabled:hover:bg-blue-200' : 'border border-slate-600 font-medium text-slate-200 enabled:hover:bg-slate-700/60'
    } ${className ?? ''}`}
  >
    {busy && <Loader className="h-3 w-3 animate-spin" aria-hidden />}
    {children}
  </button>
);

/**
 * Where every CRM editor saves — Help article, Message, Tour, Campaign: a
 * strip under the editor with what is wrong (or what happened) on the left
 * and its {@link EditorButton}s on the right, the primary last. `confirm`, while a
 * confirmation is open, takes the strip's place.
 */
export const EditorFooter: React.FC<{
  error?: string | null;
  /** Said when there is no error: "Saved". */
  status?: React.ReactNode;
  confirm?: React.ReactNode;
  children?: React.ReactNode;
}> = ({ error, status, confirm, children }) => (
  <footer className="shrink-0 border-t border-slate-800 px-6 py-3" data-testid="editor-footer">
    {confirm || (
      <div className="flex flex-wrap items-center gap-2">
        {error ? (
          <p className="min-w-0 flex-1 text-xs text-rose-300" role="alert">{error}</p>
        ) : (
          status && <span className="min-w-0 flex-1 text-xs text-slate-500" role="status">{status}</span>
        )}
        <span className="ml-auto flex items-center gap-2">{children}</span>
      </div>
    )}
  </footer>
);

/** An on/off the CRM says one way everywhere: a message live, a teammate taking calls. */
export const Switch: React.FC<{
  on: boolean;
  disabled?: boolean;
  label: string;
  onToggle: () => void;
  /** What explains it (a disabled switch's reason). */
  describedBy?: string;
}> = ({ on, disabled, label, onToggle, describedBy }) => (
  <button
    type="button"
    role="switch"
    aria-checked={on}
    aria-label={label}
    aria-describedby={describedBy}
    disabled={disabled}
    onClick={onToggle}
    className={`relative h-5 w-9 shrink-0 rounded-full transition-colors disabled:opacity-50 ${on ? 'bg-blue-300' : 'bg-slate-700'}`}
  >
    <span className={`block h-4 w-4 rounded-full transition-transform ${on ? 'translate-x-[18px] bg-slate-900' : 'translate-x-[2px] bg-slate-400'}`} />
  </button>
);
