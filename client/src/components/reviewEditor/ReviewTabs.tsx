/**
 * ReviewTabs — the editor tab strip.
 *
 * Preview tabs render italic (VS Code's signal for "this tab will be replaced
 * by your next click"), so a reviewer can tell at a glance which files they
 * committed to keeping open. Middle-click closes, matching every editor and
 * browser the reviewer already uses.
 */
import React from 'react';
import { Check, X } from 'lucide-react';
import type { Tab } from './tabsModel';

/** Basename shown on the tab; the full path is the tooltip. */
function tabLabel(path: string): string {
  return path.split('/').pop() || path;
}

export const ReviewTabs: React.FC<{
  tabs: Tab[];
  activeId: string | null;
  /** Paths signed off, shown with a check. Omit where sign-off doesn't apply. */
  reviewed?: Set<string>;
  onActivate: (id: string) => void;
  onPin: (id: string) => void;
  onClose: (id: string) => void;
}> = ({ tabs, activeId, reviewed, onActivate, onPin, onClose }) => {
  if (tabs.length === 0) return null;
  return (
    <div role="tablist" aria-label="Open files" className="flex items-stretch overflow-x-auto bg-slate-900 border-b border-slate-800 shrink-0">
      {tabs.map((tab) => {
        const path = tab.id;
        const active = tab.id === activeId;
        const isReviewed = !!reviewed?.has(path);
        return (
          // role=presentation so the tablist's owned elements resolve to the
          // `role="tab"` buttons inside, rather than to this layout wrapper —
          // the wrapper exists only to sit the close button beside the tab.
          <div
            key={tab.id}
            role="presentation"
            className={`group flex items-center gap-1.5 pl-3 pr-1.5 py-1.5 border-r border-slate-800 shrink-0 max-w-[220px] ${
              active ? 'bg-slate-950 text-white' : 'bg-slate-900 text-slate-400 hover:text-slate-200'
            }`}
          >
            <button
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onActivate(tab.id)}
              onDoubleClick={() => onPin(tab.id)}
              onAuxClick={(e) => {
                if (e.button === 1) onClose(tab.id);
              }}
              title={path}
              className="flex items-center gap-1.5 min-w-0"
            >
              {isReviewed && <Check aria-hidden="true" className="w-3 h-3 shrink-0 text-emerald-400" />}
              <span className={`truncate text-[12px] ${tab.pinned ? '' : 'italic'}`}>
                {tabLabel(path)}
              </span>
            </button>
            <button
              type="button"
              onClick={() => onClose(tab.id)}
              aria-label={`Close ${path}`}
              className="shrink-0 w-4 h-4 rounded flex items-center justify-center text-slate-500 opacity-0 group-hover:opacity-100 focus:opacity-100 hover:bg-slate-700 hover:text-slate-200"
            >
              <X className="w-3 h-3" aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
};

export default ReviewTabs;
