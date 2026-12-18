/**
 * The Jobs list's filter, beside its two tabs: what the list shows beyond them.
 *
 * Working, "not merged" and Archived are views you go looking for, not places you live,
 * so they sit behind one quiet control instead of taking a tab or a banner.
 * A choice made here is named under the tabs (see `JobsSidebar`), so a
 * narrowed list always says why it is narrow.
 *
 * "Created by" narrows Pending to one member's jobs, or to those reported
 * through the widget (see `taskCreators`); it is offered once there are two
 * such choices.
 */
import React, { useCallback, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Activity, Archive, Check, GitMerge, ListFilter, MessageCircle } from 'lucide-react';
import { useAnchoredPopover } from '../../hooks/useAnchoredPopover';
import { useDismissOnOutside, type DismissReason } from '../../hooks/useDismissOnOutside';
import { Avatar } from '../Avatar';
import { useUserDirectory } from '../../stores/userDirectoryStore';
import type { TaskCreator } from './taskCreators';

const MENU_WIDTH = 220;

/**
 * What Active can be narrowed to: the jobs an agent is running right now, or
 * the finished ones whose branch still waits on a merge decision.
 */
export type ActiveJobsView = 'working' | 'not_merged';

export const ACTIVE_JOBS_VIEW_LABEL: Record<ActiveJobsView, string> = {
  working: 'Working',
  not_merged: 'Not merged',
};

export const JobsFilterMenu: React.FC<{
  /** The narrowing Active is under, or null. */
  activeView: ActiveJobsView | null;
  workingCount: number;
  notMergedCount: number;
  archived: boolean;
  onActiveView: (view: ActiveJobsView | null) => void;
  onArchived: (on: boolean) => void;
  /** The Pending jobs' creators, in the order to offer them. */
  creators: readonly TaskCreator[];
  /** The creator Pending is narrowed to, or null. */
  creatorKey: string | null;
  onCreator: (key: string | null) => void;
}> = ({ activeView, workingCount, notMergedCount, archived, onActiveView, onArchived, creators, creatorKey, onCreator }) => {
  const userDirectory = useUserDirectory();
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const pos = useAnchoredPopover(open, btnRef, panelRef, MENU_WIDTH, 'right');
  const dismiss = useCallback((reason: DismissReason) => {
    setOpen(false);
    if (reason === 'escape') btnRef.current?.focus();
  }, []);
  const inside = useMemo(() => [btnRef, panelRef], []);
  useDismissOnOutside(open, inside, dismiss, { ignoreOverlaysAbove: true });

  const choose = (apply: () => void) => {
    apply();
    setOpen(false);
  };
  const filtered = activeView !== null || archived || creatorKey !== null;
  const activeViewRow = (view: ActiveJobsView, icon: React.ReactNode, count: number) => {
    const checked = activeView === view && !archived;
    return row(ACTIVE_JOBS_VIEW_LABEL[view], icon, checked, () => choose(() => onActiveView(checked ? null : view)), count);
  };

  const row = (label: string, icon: React.ReactNode, checked: boolean, onClick: () => void, count?: number) => (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={checked}
      onClick={onClick}
      className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[13px] text-slate-200 transition-colors hover:bg-slate-700/60 focus-visible:bg-slate-700/60 focus-visible:outline-none"
    >
      <span className="text-slate-400" aria-hidden>{icon}</span>
      <span className="flex-1">{label}</span>
      {count !== undefined && <span className="tabular-nums text-xs text-slate-400">{count}</span>}
      <Check className={`h-3.5 w-3.5 text-blue-300 ${checked ? '' : 'invisible'}`} aria-hidden />
    </button>
  );

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Filter jobs"
        title="Filter jobs"
        className={`relative flex items-center justify-center w-9 h-9 lg:w-7 lg:h-7 rounded-lg shrink-0 transition-colors ${
          open || filtered ? 'bg-slate-700 text-slate-100' : 'text-slate-400 hover:bg-slate-700/60 hover:text-slate-100'
        }`}
      >
        <ListFilter className="w-4 h-4 lg:w-3.5 lg:h-3.5" />
        {filtered && <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-blue-300" aria-hidden />}
      </button>
      {open && createPortal(
        <div
          ref={panelRef}
          role="menu"
          aria-label="Filter jobs"
          style={{ position: 'fixed', top: pos?.top ?? 0, left: pos?.left ?? 0, width: MENU_WIDTH, visibility: pos ? undefined : 'hidden' }}
          className="z-50 rounded-xl border border-slate-700 bg-slate-800 py-1.5 shadow-xl"
        >
          {activeViewRow('working', <Activity className="h-3.5 w-3.5" />, workingCount)}
          {activeViewRow('not_merged', <GitMerge className="h-3.5 w-3.5" />, notMergedCount)}
          <div className="my-1.5 border-t border-slate-700/70" aria-hidden />
          {row('Archived', <Archive className="h-3.5 w-3.5" />, archived, () => choose(() => onArchived(!archived)))}
          {creators.length > 1 && (
            <div role="group" aria-label="Created by">
              <div className="my-1.5 border-t border-slate-700/70" aria-hidden />
              <div className="px-3 pb-1 pt-0.5 text-[11px] font-medium text-slate-500">Created by</div>
              <div className="max-h-64 overflow-y-auto">
                {creators.map((c) => {
                  const checked = creatorKey === c.key && !archived;
                  return (
                    <React.Fragment key={c.key}>
                      {row(
                        c.name,
                        c.kind === 'widget'
                          ? <MessageCircle className="h-3.5 w-3.5" />
                          : <Avatar name={c.name} size="xs" imageUrl={userDirectory.get(c.userId)?.avatarUrl ?? undefined} />,
                        checked,
                        () => choose(() => onCreator(checked ? null : c.key)),
                        c.count,
                      )}
                    </React.Fragment>
                  );
                })}
              </div>
            </div>
          )}
        </div>,
        document.body,
      )}
    </>
  );
};
