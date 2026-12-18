/**
 * ActivityPanel / ActivityRow — a titled list card of things that happened or
 * need a human (needs help, awaiting review, recent activity).
 *
 * Shared by the Server Dashboard and a project's Overview tab, so the two
 * read as one family of surfaces.
 */
import React from 'react';

export interface ActivityPanelProps {
  title: string;
  /** Kept for the callers' sake; the card's header is its title alone. */
  icon?: React.ReactNode;
  emptyHint: string;
  children: React.ReactNode;
  count?: number;
  /**
   * `attention`: the rows are waiting on someone — the count reads amber. The
   * card itself stays a card: a coloured frame around a list says nothing
   * the count does not.
   */
  tone?: 'default' | 'attention';
  /** A trailing action in the header — "View all →". */
  action?: React.ReactNode;
  /** `h-full` where the panel must fill a cell its row has stretched. */
  className?: string;
}

export const ActivityPanel: React.FC<ActivityPanelProps> = ({ title, emptyHint, children, count, tone = 'default', action, className }) => {
  const isEmpty = React.Children.count(children) === 0;
  return (
    <section className={`flex min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border border-slate-700/70 bg-slate-800/50 ${className ?? ''}`}>
      <div className="flex shrink-0 items-center gap-2.5 border-b border-slate-700/70 px-5 py-3.5">
        <h3 className="truncate text-[15px] font-semibold text-slate-100">{title}</h3>
        {typeof count === 'number' && count > 0 && (
          <span className={`text-sm tabular-nums ${tone === 'attention' ? 'text-amber-300' : 'text-slate-400'}`}>{count}</span>
        )}
        {action && <span className="ml-auto shrink-0">{action}</span>}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {isEmpty ? (
          <p className="px-5 py-10 text-center text-sm text-slate-400">{emptyHint}</p>
        ) : (
          <ul className="divide-y divide-slate-700/60">{children}</ul>
        )}
      </div>
    </section>
  );
};

export interface ActivityRowProps {
  onClick?: () => void;
  children: React.ReactNode;
}

export const ActivityRow: React.FC<ActivityRowProps> = ({ onClick, children }) => (
  <li>
    <button
      type="button"
      onClick={onClick}
      className="flex w-full min-w-0 items-center gap-3 px-5 py-3 text-left transition-colors hover:bg-slate-700/30"
    >
      {children}
    </button>
  </li>
);
