/**
 * The layout kit a tool's own page is built from (Reports, and every tool
 * with views of its own), so the tools read as one family:
 *
 *   ToolHeader  the tool's title, its actions at the right, and its views
 *               (SubTabs) under it.
 *   PAGE        a view's centred column.
 *   Toolbar     the row of controls a view is read through (dates, compare…).
 *   Figure      a stat tile: label, a large value, a short note beside it.
 *   Card        `rounded-xl` panel with a header row (title, badge, action).
 *   Notice      one line that needs attention (an error, a warning), said once.
 *   EmptyState  a setup state: a title, one short line, the action.
 *   DateRange   the two date fields every window here is picked with.
 */
import React from 'react';
import { Loader } from 'lucide-react';
import { SubTabs } from '../users/crmControls';

/** A view's column: wide enough for a table, centred in the pane. */
export const PAGE = 'mx-auto max-w-6xl space-y-6 px-5 py-6 sm:px-8 sm:py-7';

/** A compact field for a toolbar (date, select) — one height with TOOLBAR_BUTTON. */
export const TOOLBAR_FIELD =
  'h-8 rounded-lg border border-slate-700 bg-slate-800/60 px-2.5 text-xs text-slate-200 [color-scheme:dark] hover:border-slate-600 focus:border-blue-300 focus:outline-none';

/** An icon-only toolbar button (Refresh). */
export const ICON_BUTTON =
  'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-700 bg-slate-800/60 text-slate-400 transition-colors hover:border-slate-600 hover:text-slate-100';

/** A table's header cell and body cell. */
export const TH = 'px-5 py-2.5 text-xs font-semibold text-slate-400';
export const TD = 'px-5 py-3 text-sm tabular-nums';

export function ToolHeader<T extends string>({
  title,
  actions,
  tabs,
  value,
  onChange,
  testIdPrefix,
}: {
  title: string;
  actions?: React.ReactNode;
  tabs: readonly { id: T; label: string }[];
  value: T;
  onChange: (id: T) => void;
  testIdPrefix: string;
}) {
  return (
    <header className="shrink-0 border-b border-slate-700/70 px-4 sm:px-8">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-5">
        <h2 className="mr-auto text-[22px] font-semibold tracking-tight text-slate-100">{title}</h2>
        {actions}
      </div>
      <SubTabs label={title} tabs={tabs} value={value} onChange={onChange} testIdPrefix={testIdPrefix} className="mt-1" />
    </header>
  );
}

export const Toolbar: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className }) => (
  <div className={`flex flex-wrap items-center gap-2 ${className ?? ''}`}>{children}</div>
);

const NOTE_TONE = { neutral: 'text-slate-400', warn: 'text-amber-300', bad: 'text-rose-300', good: 'text-emerald-300' } as const;

export const Figure: React.FC<{
  label: React.ReactNode;
  value: React.ReactNode;
  /** Beside the value: "of 1,284", "median". One short phrase. */
  note?: React.ReactNode;
  noteTone?: keyof typeof NOTE_TONE;
  title?: string;
  testId?: string;
}> = ({ label, value, note, noteTone = 'neutral', title, testId }) => (
  <div data-testid={testId} title={title} className="min-w-0 rounded-xl border border-slate-700/70 bg-slate-800/50 px-5 py-4">
    <p className="truncate text-sm text-slate-400">{label}</p>
    {/* A note that does not fit beside the value wraps under it: a cut-off "+28…" loses the number. */}
    <p className="mt-1.5 flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-1">
      <span className="whitespace-nowrap text-[30px] font-semibold leading-none tracking-tight tabular-nums text-slate-100">{value}</span>
      {note && <span className={`whitespace-nowrap text-xs ${NOTE_TONE[noteTone]}`}>{note}</span>}
    </p>
  </div>
);

/** A row of figures: as many columns as there are tiles, two on a phone. */
export const Figures: React.FC<{ children: React.ReactNode; columns: 3 | 4 | 5 }> = ({ children, columns }) => (
  <div className={`grid grid-cols-2 gap-4 ${columns === 3 ? 'lg:grid-cols-3' : columns === 4 ? 'lg:grid-cols-4' : 'lg:grid-cols-5'}`}>{children}</div>
);

export const Card: React.FC<{
  title?: React.ReactNode;
  badge?: React.ReactNode;
  action?: React.ReactNode;
  testId?: string;
  /** Body padding off: a table or a list runs edge to edge. */
  flush?: boolean;
  className?: string;
  children: React.ReactNode;
}> = ({ title, badge, action, testId, flush, className, children }) => (
  <section data-testid={testId} className={`min-w-0 overflow-hidden rounded-xl border border-slate-700/70 bg-slate-800/50 ${className ?? ''}`}>
    {(title || action) && (
      <header className="flex min-h-[52px] flex-wrap items-center gap-x-2 gap-y-1 border-b border-slate-700/70 px-5 py-2.5">
        {title && <h3 className="text-[15px] font-semibold text-slate-100">{title}</h3>}
        {badge}
        {action && <span className="ml-auto flex items-center gap-2">{action}</span>}
      </header>
    )}
    <div className={flush ? '' : 'px-5 py-4'}>{children}</div>
  </section>
);

const NOTICE_TONE = {
  bad: 'border-rose-800/60 bg-rose-950/30 text-rose-200',
  warn: 'border-amber-800/50 bg-amber-950/20 text-amber-200',
  good: 'border-emerald-800/50 bg-emerald-950/20 text-emerald-200',
} as const;

export const Notice: React.FC<{ tone: keyof typeof NOTICE_TONE; children: React.ReactNode; testId?: string }> = ({ tone, children, testId }) => (
  <div data-testid={testId} role={tone === 'bad' ? 'alert' : undefined} className={`rounded-xl border px-5 py-3 text-sm ${NOTICE_TONE[tone]}`}>
    {children}
  </div>
);

/** A setup state: title, one short line, the action(s). */
export const EmptyState: React.FC<{ title: string; line?: React.ReactNode; children?: React.ReactNode; testId?: string }> = ({ title, line, children, testId }) => (
  <div data-testid={testId} className="rounded-xl border border-slate-700/70 bg-slate-800/50 px-6 py-10 text-center">
    <h3 className="text-[15px] font-semibold text-slate-100">{title}</h3>
    {line && <p className="mx-auto mt-1.5 max-w-md text-sm text-slate-400">{line}</p>}
    {children && <div className="mt-5 flex flex-wrap items-center justify-center gap-2">{children}</div>}
  </div>
);

export const CenteredLoader: React.FC = () => (
  <div className="flex h-full items-center justify-center">
    <Loader size={18} className="animate-spin text-slate-500" />
  </div>
);

export const DateRange: React.FC<{
  value: { from: string; to: string };
  onChange: (next: { from: string; to: string }) => void;
  /** The fields' accessible names: "From"/"To" unless the window means something narrower. */
  fromLabel?: string;
  toLabel?: string;
  /** Before the fields: "First seen". */
  lead?: React.ReactNode;
  title?: string;
}> = ({ value, onChange, fromLabel = 'From', toLabel = 'To', lead, title }) => (
  <span className="flex items-center gap-1.5" title={title}>
    {lead && <span className="text-xs text-slate-400">{lead}</span>}
    <input type="date" value={value.from} aria-label={fromLabel} onChange={(e) => onChange({ ...value, from: e.target.value })} className={TOOLBAR_FIELD} />
    <span className="text-xs text-slate-500">–</span>
    <input type="date" value={value.to} aria-label={toLabel} onChange={(e) => onChange({ ...value, to: e.target.value })} className={TOOLBAR_FIELD} />
  </span>
);
