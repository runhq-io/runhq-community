/**
 * The Jobs tool's navigation: Active and Pending.
 *
 * Tabs rather than sections so that more kinds of work never mean more scrolling:
 * the list on screen is only ever one of these. Quiet on purpose, the accent edge
 * every rail in the app uses to say where you are, numbers that are facts and not
 * alerts. Archived is a view behind the filter beside them (JobsFilterMenu): while it is
 * on, neither tab is selected, and choosing one leaves it.
 */
import React, { useRef } from 'react';
import type { JobTab } from '@runhq/ui';

const TABS: readonly JobTab[] = ['started', 'not_started'];

const LABELS: Partial<Record<JobTab, string>> = {
  started: 'Active',
  not_started: 'Pending',
};

export const JobsTabs: React.FC<{
  tab: JobTab;
  counts: Partial<Record<JobTab, number>>;
  onChange: (tab: JobTab) => void;
}> = ({ tab, counts, onChange }) => {
  const buttons = useRef(new Map<JobTab, HTMLButtonElement>());
  const onKeyDown = (e: React.KeyboardEvent) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = TABS[(Math.max(TABS.indexOf(tab), 0) + step + TABS.length) % TABS.length]!;
    onChange(next);
    buttons.current.get(next)?.focus();
  };
  return (
    <div role="tablist" aria-label="Jobs" onKeyDown={onKeyDown} className="flex items-stretch gap-3">
      {TABS.map((id) => {
        const selected = id === tab;
        const count = counts[id];
        return (
          <button
            key={id}
            ref={(el) => { if (el) buttons.current.set(id, el); else buttons.current.delete(id); }}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected || (id === 'started' && !TABS.includes(tab)) ? 0 : -1}
            onClick={() => onChange(id)}
            className={`-mb-px flex h-10 lg:h-8 min-w-0 items-center gap-1 whitespace-nowrap border-b-2 text-xs transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-300 ${
              selected
                ? 'border-blue-300 font-medium text-slate-100'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            {LABELS[id]}
            {count !== undefined && <span className="tabular-nums text-slate-500">{count}</span>}
          </button>
        );
      })}
    </div>
  );
};
