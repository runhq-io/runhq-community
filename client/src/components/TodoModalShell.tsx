import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useFocusTrap } from './useFocusTrap';

type EscapeHandler = () => void;
const escapeStack: EscapeHandler[] = [];
let windowListenerAttached = false;

function ensureWindowListener() {
  if (windowListenerAttached || typeof window === 'undefined') return;
  windowListenerAttached = true;
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || escapeStack.length === 0) return;
    const top = escapeStack[escapeStack.length - 1];
    e.stopPropagation();
    top();
  });
}

export function pushEscape(handler: EscapeHandler): void {
  ensureWindowListener();
  escapeStack.push(handler);
}

export function popEscape(handler: EscapeHandler): void {
  for (let i = escapeStack.length - 1; i >= 0; i--) {
    if (escapeStack[i] === handler) {
      escapeStack.splice(i, 1);
      return;
    }
  }
}

export function __resetEscapeStackForTest(): void {
  escapeStack.length = 0;
}

interface TodoModalShellProps {
  open: boolean;
  onClose: () => void;
  labelledBy?: string;
  /**
   * Size the dialog to its content (still capped at 85vh) instead of always
   * filling the cap. A short form like New Task otherwise renders a tall,
   * mostly empty box with its footer stranded at the bottom.
   */
  fitContent?: boolean;
  /**
   * Kept open but not shown — the pane that owns the modal is hidden behind
   * another tool. The dialog renders into document.body, outside the pane's
   * `display:none`, so it hides itself; staying mounted keeps its contents
   * (and whatever they loaded) for the pane's return.
   */
  suspended?: boolean;
  /**
   * Whether a click on the backdrop closes the dialog (default true). Forms
   * holding unsent work pass false: a stray click outside is not a request to
   * close, so it must neither close nor raise a discard prompt. ESC and the X
   * still close through `onClose`.
   */
  backdropCloses?: boolean;
  children: React.ReactNode;
}

export const TodoModalShell: React.FC<TodoModalShellProps> = ({ open, onClose, labelledBy, fitContent = false, suspended = false, backdropCloses = true, children }) => {
  const dialogRef = useRef<HTMLDivElement>(null);
  const shown = open && !suspended;
  useFocusTrap(dialogRef, shown);

  useEffect(() => {
    if (!shown) return;
    pushEscape(onClose);
    return () => popEscape(onClose);
  }, [shown, onClose]);

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      style={suspended ? { display: 'none' } : undefined}
    >
      <div
        className="absolute inset-0 bg-black/60"
        onClick={backdropCloses ? onClose : undefined}
        aria-label={backdropCloses ? 'Close' : undefined}
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        tabIndex={-1}
        className={`relative w-full max-w-4xl ${fitContent ? '' : 'h-full '}max-h-[85vh] bg-slate-800 border border-slate-600 rounded-xl shadow-2xl flex flex-col overflow-hidden mx-4 outline-none`}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
};
