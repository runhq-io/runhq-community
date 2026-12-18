/**
 * The agents area's confirmation dialog — "Delete claude coder?" — one
 * sentence, Cancel and the verb. A scrim (dark in every theme), a card in
 * the shared surface, Escape and the scrim cancel unless the verb is busy.
 */
import React, { useEffect } from 'react';
import { Loader2 } from 'lucide-react';

export const ConfirmDialog: React.FC<{
  title: string;
  /** What will happen, one line. */
  children?: React.ReactNode;
  confirmLabel: string;
  cancelLabel: string;
  danger?: boolean;
  busy?: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}> = ({ title, children, confirmLabel, cancelLabel, danger, busy, error, onCancel, onConfirm }) => {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [busy, onCancel]);

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4"
      onClick={() => !busy && onCancel()}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div
        className="text-roomy w-full max-w-sm rounded-xl border border-slate-700/70 bg-slate-800 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 pb-4 pt-5">
          <h3 className="text-[15px] font-semibold text-slate-100">{title}</h3>
          {children && <div className="mt-1.5 text-sm text-slate-300">{children}</div>}
          {error && <p className="mt-3 text-xs text-rose-300" role="alert">{error}</p>}
        </div>
        <div className="flex justify-end gap-2 border-t border-slate-700/70 px-5 py-3">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="inline-flex h-8 items-center rounded-lg border border-slate-600 px-3.5 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-700/60 disabled:opacity-40"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            autoFocus
            onClick={onConfirm}
            disabled={busy}
            className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-xs font-semibold text-slate-950 transition-colors disabled:opacity-50 ${
              danger ? 'bg-rose-300 hover:bg-rose-200' : 'bg-blue-300 hover:bg-blue-200'
            }`}
          >
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />}
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
};
