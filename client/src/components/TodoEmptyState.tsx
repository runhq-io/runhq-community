import React from 'react';
import { Plus } from 'lucide-react';
import { PRIMARY_BUTTON } from './users/crmControls';

interface TodoEmptyStateProps {
  /** `empty-tab`: there are tickets, none in this tab, and nothing narrows it. */
  variant: 'no-todos' | 'no-matches' | 'empty-tab';
  /** The tab, for `empty-tab`: "No closed tickets." */
  tabLabel?: string;
  onCreateTodo?: () => void;
  onClearFilters?: () => void;
}

/** What the ticket list says when it has nothing to show — one line and the one thing to do about it. */
export const TodoEmptyState: React.FC<TodoEmptyStateProps> = ({ variant, tabLabel, onCreateTodo, onClearFilters }) => {
  if (variant === 'empty-tab') {
    return (
      <div className="flex flex-col items-center gap-3 px-6 py-16 text-center">
        <p className="text-sm text-slate-400">{tabLabel ? `No ${tabLabel} tickets.` : 'No tickets here.'}</p>
      </div>
    );
  }
  if (variant === 'no-todos') {
    return (
      <div className="flex flex-col items-center gap-3 px-6 py-16 text-center">
        <p className="text-sm text-slate-400">No tickets yet.</p>
        {onCreateTodo && (
          <button type="button" onClick={onCreateTodo} className={PRIMARY_BUTTON}>
            <Plus className="h-3.5 w-3.5" aria-hidden />
            <span>New ticket</span>
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center gap-2 px-6 py-16 text-center">
      <p className="text-sm text-slate-400">No tickets match.</p>
      {onClearFilters && (
        <button type="button" onClick={onClearFilters} className="text-sm text-blue-300 transition-colors hover:text-blue-200">
          Clear filters
        </button>
      )}
    </div>
  );
};
