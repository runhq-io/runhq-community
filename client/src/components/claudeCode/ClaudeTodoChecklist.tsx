/**
 * The coder's checklist (@runhq/ui claudeTodoList), above the composer, as the
 * terminal keeps it under its spinner: every item with its state, the one in
 * progress named by what it is doing. It updates in place as the coder ticks
 * items off, and folds to one line once all are done — opened again with a
 * click. A reader can fold it at any time.
 */
import React, { useEffect, useState } from 'react';
import { Check, ChevronDown, Circle, ListChecks, Loader2 } from 'lucide-react';
import type { ClaudeTodo, ClaudeTodoList } from '@runhq/ui';

/** Items shown before the list scrolls. */
const VISIBLE_ITEMS = 6;
const ITEM_PX = 20;

const TodoRow: React.FC<{ item: ClaudeTodo }> = ({ item }) => (
  <li className="flex h-5 items-center gap-2 min-w-0" data-status={item.status}>
    {item.status === 'completed' ? (
      <Check className="h-3 w-3 shrink-0 text-emerald-400" aria-label="Done" />
    ) : item.status === 'in_progress' ? (
      <Loader2 className="h-3 w-3 shrink-0 animate-spin text-blue-300" aria-label="In progress" />
    ) : (
      <Circle className="h-2.5 w-2.5 shrink-0 text-slate-600" aria-label="To do" />
    )}
    <span className={`truncate ${item.status === 'completed' ? 'text-slate-500 line-through decoration-slate-600' : item.status === 'in_progress' ? 'text-slate-100' : 'text-slate-300'}`}>
      {item.status === 'in_progress' && item.activeForm ? item.activeForm : item.content}
    </span>
  </li>
);

export const ClaudeTodoChecklist: React.FC<{ list: ClaudeTodoList; className?: string }> = ({ list, className }) => {
  // Open while there is work left; folded once it is all done. A reader's
  // own fold or unfold holds until the list's completeness changes.
  const [open, setOpen] = useState(!list.complete);
  useEffect(() => setOpen(!list.complete), [list.complete]);
  const headline = list.complete
    ? `All ${list.items.length} done`
    : list.current
      ? list.current.activeForm ?? list.current.content
      : 'Plan';
  return (
    <div className={`text-[12px] leading-5 ${className ?? ''}`} data-testid="todo-checklist">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 min-w-0 rounded px-1 -mx-1 text-left text-slate-400 hover:bg-slate-800/60"
      >
        {list.complete ? <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" /> : <ListChecks className="h-3.5 w-3.5 shrink-0 text-slate-400" />}
        <span className={`truncate ${list.complete ? 'text-slate-400' : 'text-slate-200'}`}>{headline}</span>
        <span className="ml-auto shrink-0 tabular-nums text-slate-500">{list.done}/{list.items.length}</span>
        <ChevronDown className={`h-3.5 w-3.5 shrink-0 text-slate-500 transition-transform ${open ? '' : '-rotate-90'}`} />
      </button>
      {open && (
        <ul className="mt-0.5 overflow-y-auto overscroll-contain pl-0.5" style={{ maxHeight: VISIBLE_ITEMS * ITEM_PX }} aria-label="Checklist">
          {list.items.map((item) => <TodoRow key={item.key} item={item} />)}
        </ul>
      )}
    </div>
  );
};
