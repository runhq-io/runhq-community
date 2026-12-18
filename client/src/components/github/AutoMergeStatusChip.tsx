import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, Clock, ExternalLink, GitMerge, Loader, RotateCw, Settings, ShieldAlert, Wrench, AlertTriangle } from 'lucide-react';
import { useAnchoredPopover } from '../../hooks/useAnchoredPopover';
import type { AutoMergeAction, AutoMergeStatusView } from './autoMergeStatusView';

const POPOVER_WIDTH = 320;

const TONE_CLASS: Record<AutoMergeStatusView['tone'], string> = {
  waiting: 'border-slate-600/70 text-slate-300 hover:bg-slate-700/40',
  attention: 'border-amber-500/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20',
  merging: 'border-purple-500/30 bg-purple-500/15 text-purple-300',
};

const ACTION_COPY: Record<AutoMergeAction, { label: string; busy: string; Icon: typeof Clock }> = {
  open_audit: { label: 'See the audit', busy: 'Opening…', Icon: ShieldAlert },
  fix_audit: { label: 'Fix the findings', busy: 'Starting job…', Icon: Wrench },
  mark_task_done: { label: 'Mark task done', busy: 'Saving…', Icon: CheckCircle2 },
  open_settings: { label: 'Open the list in Settings › Jobs', busy: 'Opening…', Icon: Settings },
  resolve_conflicts: { label: 'Resolve conflicts in a job', busy: 'Starting job…', Icon: Wrench },
  retry: { label: 'Try again now', busy: 'Trying…', Icon: RotateCw },
  open_on_github: { label: 'View pull request on GitHub', busy: 'Opening…', Icon: ExternalLink },
};

/**
 * What "Merge when ready" is doing with this job's pull request, beside the
 * Merge button (which stays: merging by hand is always allowed). The chip says
 * it in a few words; a click opens the whole sentence — what it waits for,
 * since when — and the action that moves it along.
 */
export const AutoMergeStatusChip: React.FC<{
  view: AutoMergeStatusView;
  /** "for 4 min" — how long auto-merge has held this conclusion. */
  heldFor: string | null;
  /** The actions this viewer can take; others are left out of the popover. */
  onAction: Partial<Record<AutoMergeAction, () => void | Promise<void>>>;
}> = ({ view, heldFor, onAction }) => {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<AutoMergeAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const pos = useAnchoredPopover(open, anchorRef, popRef, POPOVER_WIDTH, 'right');

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (anchorRef.current?.contains(target) || popRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const run = async (action: AutoMergeAction) => {
    const handler = onAction[action];
    if (!handler || busy) return;
    setBusy(action);
    setError(null);
    try {
      await handler();
      // Done: the chip itself shows what happens next (or the view moved on).
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That didn’t work — try again.');
    } finally {
      setBusy(null);
    }
  };

  const Icon = view.tone === 'merging' ? GitMerge : view.tone === 'attention' ? AlertTriangle : Clock;
  const actions = view.actions.filter((a) => onAction[a]);

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={`Merge when ready: ${view.headline}`}
        className={`flex items-center gap-1 text-xs px-1.5 py-1 rounded border shrink-0 transition-colors ${TONE_CLASS[view.tone]}`}
      >
        {view.tone === 'merging' ? <Loader className="w-3 h-3 animate-spin" /> : <Icon className="w-3 h-3" />}
        <span className="hidden sm:inline">{view.label}</span>
      </button>
      {open && createPortal(
        <div
          ref={popRef}
          role="dialog"
          aria-label="Merge when ready"
          className="fixed z-[70] rounded border border-slate-600 bg-slate-800 shadow-lg p-3"
          style={{ top: pos?.top ?? -9999, left: pos?.left ?? -9999, width: POPOVER_WIDTH, visibility: pos ? 'visible' : 'hidden' }}
        >
          <p className="text-[10px] uppercase tracking-wide text-slate-500 mb-1">Merge when ready</p>
          <p className="text-xs font-medium text-slate-100">{view.headline}</p>
          <p className="text-[11px] text-slate-300 mt-1 break-words">{view.detail}</p>
          {heldFor && <p className="text-[11px] text-slate-500 mt-1.5">Like this {heldFor}.</p>}
          {error && <p className="text-[11px] text-red-300 mt-1.5 break-words">{error}</p>}
          {actions.length > 0 && (
            <div className="mt-2.5 flex flex-col items-start gap-1.5">
              {actions.map((action) => {
                const { label, busy: busyLabel, Icon: ActionIcon } = ACTION_COPY[action];
                const isBusy = busy === action;
                return (
                  <button
                    key={action}
                    type="button"
                    onClick={() => void run(action)}
                    disabled={!!busy}
                    className="inline-flex items-center gap-1.5 text-[11px] font-medium px-2 py-1 rounded border border-slate-600 text-slate-200 hover:bg-slate-700 disabled:opacity-60 transition-colors"
                  >
                    {isBusy ? <Loader className="w-3 h-3 animate-spin" /> : <ActionIcon className="w-3 h-3" />}
                    {isBusy ? busyLabel : label}
                  </button>
                );
              })}
            </div>
          )}
        </div>,
        document.body,
      )}
    </>
  );
};
