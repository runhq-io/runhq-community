/**
 * The approval gates waiting on the server on screen, in the top bar beside
 * the notification bell: a gate expires into a denial, so what waits must be
 * in view on every page of the server, not on one screen of it.
 *
 * Nothing renders while nothing waits. While something does, a shield with
 * the count; it opens the cards (a portal popover, placed against it).
 */
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ShieldQuestion } from 'lucide-react';
import { useAgentApprovals } from '@runhq/ui';
import { useAnchoredPopover } from '@/hooks/useAnchoredPopover';
import { AgentApprovalList } from './AgentApprovalCard';

const WIDTH = 400;
const EDGE_MARGINS = 16;

export const AgentApprovalsInbox: React.FC = () => {
  const state = useAgentApprovals();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const count = state.approvals.length;
  const width = Math.min(WIDTH, (typeof window !== 'undefined' ? window.innerWidth : WIDTH) - EDGE_MARGINS);
  const pos = useAnchoredPopover(open && count > 0, buttonRef, popRef, width, 'right');

  // The last one answered or expired: nothing left to show.
  useEffect(() => { if (count === 0) setOpen(false); }, [count]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (popRef.current?.contains(t) || buttonRef.current?.contains(t)) return;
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

  if (count === 0) return null;
  const label = `${count} waiting for approval`;
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-label={label}
        title={label}
        aria-expanded={open}
        className="relative flex h-7 items-center gap-1 rounded-md px-1.5 text-amber-300 hover:bg-slate-700/60 hover:text-amber-200 transition-colors"
      >
        <ShieldQuestion className="w-4 h-4" />
        <span className="text-[11px] font-semibold tabular-nums">{count}</span>
      </button>
      {open && createPortal(
        <div
          ref={popRef}
          role="dialog"
          aria-label="Waiting for approval"
          style={{ position: 'fixed', top: pos?.top ?? 0, left: pos?.left ?? 0, width, visibility: pos ? undefined : 'hidden' }}
          className="z-50 max-h-[70vh] overflow-y-auto rounded-xl border border-slate-700/70 bg-slate-800 p-3 shadow-2xl"
        >
          <AgentApprovalList state={state} />
        </div>,
        document.body,
      )}
    </>
  );
};

/** One job's waiting approvals, where its coder's own approvals are. */
export const JobAgentApprovals: React.FC<{ jobId: string; className?: string }> = ({ jobId, className }) => {
  const state = useAgentApprovals({ jobId });
  return <AgentApprovalList state={state} className={className} />;
};
