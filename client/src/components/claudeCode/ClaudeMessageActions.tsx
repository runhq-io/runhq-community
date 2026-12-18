/**
 * ClaudeMessageActions — the ⋯ on a person's message: Rewind to here, Fork
 * from here. The menu renders in a portal (a message row clips nothing, but
 * the conversation's scroller does).
 */
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { GitFork, MoreHorizontal, Undo2 } from 'lucide-react';
import { useAnchoredPopover } from '../../hooks/useAnchoredPopover';

const MENU_WIDTH = 200;

export const ClaudeMessageActions: React.FC<{
  /** Absent: that action is not offered (with why, when there is a reason worth saying). */
  onRewind?: () => void;
  onFork?: () => void;
  forkUnavailable?: string;
  /**
   * The menu opened (true) or closed / went away while open (false). It is
   * fixed to where its button was and closes on any scroll, so the
   * conversation holds still while it is open (ClaudeCodeViewport).
   */
  onOpenChange?: (open: boolean) => void;
}> = ({ onRewind, onFork, forkUnavailable, onOpenChange }) => {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pos = useAnchoredPopover(open, anchorRef, menuRef, MENU_WIDTH, 'right');
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  // Every open is paired with exactly one close, including the message
  // leaving the conversation (a rewind) while its menu is open.
  useEffect(() => {
    if (!open) return;
    onOpenChangeRef.current?.(true);
    return () => onOpenChangeRef.current?.(false);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      const target = e.target as Node;
      if (menuRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', close);
    document.addEventListener('scroll', close, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('scroll', close, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!onRewind && !onFork && !forkUnavailable) return null;
  const item = 'w-full flex items-center gap-2.5 px-3 py-1.5 text-left text-[13px] text-slate-200 hover:bg-slate-700/60 disabled:opacity-50 disabled:hover:bg-transparent';
  const pick = (action: () => void) => () => {
    setOpen(false);
    action();
  };

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label="Message actions"
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="claude-message-actions"
        className={`flex h-6 w-6 items-center justify-center rounded-md text-slate-400 transition-opacity hover:bg-slate-700/60 hover:text-slate-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 ${open ? 'opacity-100 bg-slate-700/60' : 'opacity-0 group-hover:opacity-100'}`}
      >
        <MoreHorizontal className="w-4 h-4" />
      </button>
      {open && createPortal(
        <div
          ref={menuRef}
          role="menu"
          style={{ position: 'fixed', top: pos?.top ?? 0, left: pos?.left ?? 0, width: MENU_WIDTH, visibility: pos ? undefined : 'hidden' }}
          className="z-[60] rounded-xl border border-slate-700 bg-slate-800 shadow-xl py-1.5"
        >
          {onRewind && (
            <button type="button" role="menuitem" className={item} onClick={pick(onRewind)}>
              <Undo2 className="w-3.5 h-3.5 text-slate-400" /> Rewind to here
            </button>
          )}
          {(onFork || forkUnavailable) && (
            <button type="button" role="menuitem" className={item} disabled={!onFork} title={onFork ? undefined : forkUnavailable} onClick={onFork ? pick(onFork) : undefined}>
              <GitFork className="w-3.5 h-3.5 text-slate-400" /> Fork from here
            </button>
          )}
        </div>,
        document.body,
      )}
    </>
  );
};

export default ClaudeMessageActions;
