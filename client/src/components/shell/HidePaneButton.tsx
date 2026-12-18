/**
 * HidePaneButton — the icon button in a shell pane's header that folds the
 * whole column away (see `stores/collapsiblePanels`). Shared by the channel
 * pane and the Home hub's nav so the two headers of the middle column carry
 * one and the same control; the navbar's `PanelLeftOpen` button is its
 * counterpart for bringing the column back.
 */
import { PanelLeftClose } from 'lucide-react';

export const HIDE_SIDEBAR_LABEL = 'Hide sidebar';

export const HidePaneButton: React.FC<{ onClick: () => void; className?: string }> = ({ onClick, className }) => (
  <button
    type="button"
    aria-label={HIDE_SIDEBAR_LABEL}
    title={HIDE_SIDEBAR_LABEL}
    onClick={onClick}
    className={`shrink-0 p-1 rounded text-slate-500 hover:text-slate-200 hover:bg-slate-700 transition-colors ${className ?? ''}`}
  >
    <PanelLeftClose className="w-4 h-4" aria-hidden="true" />
  </button>
);
