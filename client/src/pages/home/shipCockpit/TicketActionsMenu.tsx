/**
 * TicketActionsMenu — the cockpit ticket's `…` overflow menu, shared by the
 * row and the detail pane (Merge stays a standalone primary button, and
 * "Fix issues" lives on the audit chip's popover — see AuditChip):
 *
 *  - Reject — cancel + rejection stamp (voter-refund economics), behind a
 *    confirm step.
 *  - Cancel — plain author withdrawal (no stamp), behind a confirm step.
 *
 * Destructive items keep the two-step confirm the old standalone Reject
 * button had: an accidental single click must not cancel a ticket.
 */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, MoreHorizontal, X } from 'lucide-react';
import type { ShipTicket } from '@/lib/shipOverview';
import { useAnchoredPopover } from '@/hooks/useAnchoredPopover';
import { useTicketClose, type TicketCloseMode } from './useTicketClose';

interface Props {
  ticket: ShipTicket;
  serverId: string;
  size?: 'sm' | 'md';
  /** Overview refetch — called after any successful action. */
  onChanged: () => void;
}

const MENU_WIDTH = 256;

export function TicketActionsMenu({ ticket, serverId, size = 'sm', onChanged }: Props) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState<TicketCloseMode | null>(null);
  const close = useTicketClose(ticket, serverId, onChanged);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // The menu is a fixed-position portal so the project card's overflow-hidden
  // section can't crop it; anchored to the trigger's right edge, flipped
  // above it when a below placement would run off the viewport bottom.
  const pos = useAnchoredPopover(open, btnRef, menuRef, MENU_WIDTH, 'right');

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (btnRef.current?.contains(e.target as Node) || menuRef.current?.contains(e.target as Node)) return;
      setOpen(false);
      setConfirming(null);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const pad = size === 'md' ? 'p-1.5' : 'p-1';

  if (close.closed) {
    return <span className="text-xs text-slate-400 shrink-0">{close.closed === 'reject' ? 'rejected' : 'cancelled'}</span>;
  }

  const item = 'w-full text-left px-3 py-2 text-xs text-slate-200 hover:bg-slate-700 disabled:opacity-50';

  return (
    <div className="shrink-0">
      <button
        ref={btnRef}
        onClick={() => {
          setOpen((o) => !o);
          setConfirming(null);
        }}
        aria-label="Ticket actions"
        title="Ticket actions"
        className={`${pad} rounded border border-slate-600 text-slate-300 hover:text-slate-100 hover:bg-slate-700/60 transition-colors`}
      >
        <MoreHorizontal className={size === 'md' ? 'w-4 h-4' : 'w-3.5 h-3.5'} />
      </button>

      {open && createPortal(
        <div
          ref={menuRef}
          style={{
            position: 'fixed',
            top: pos?.top ?? 0,
            left: pos?.left ?? 0,
            width: MENU_WIDTH,
            // Rendered invisibly for one pre-paint frame so the hook can
            // measure its height before choosing below vs. above the trigger.
            visibility: pos ? undefined : 'hidden',
          }}
          className="z-50 rounded-lg border border-slate-600 bg-slate-800 shadow-xl overflow-hidden"
        >
          {confirming ? (
            <div className="p-3">
              <div className="text-xs text-slate-200">
                {confirming === 'reject'
                  ? 'Reject this ticket? It is cancelled and marked rejected (down-voters are refunded).'
                  : 'Cancel this ticket? It is withdrawn without a rejection mark.'}
              </div>
              <div className="mt-2 flex gap-2">
                <button
                  onClick={() => void close.run(confirming)}
                  disabled={close.busy}
                  className="px-2.5 py-1 inline-flex items-center gap-1 rounded text-xs font-medium text-slate-950 bg-red-300 hover:bg-red-200 disabled:opacity-50"
                >
                  {close.busy && <Loader2 className="w-3 h-3 animate-spin" />}
                  {close.busy
                    ? confirming === 'reject' ? 'Rejecting…' : 'Cancelling…'
                    : confirming === 'reject' ? 'Reject?' : 'Cancel?'}
                </button>
                <button
                  onClick={() => setConfirming(null)}
                  aria-label={confirming === 'reject' ? 'Cancel reject' : 'Cancel cancel'}
                  className="p-1 rounded text-slate-400 hover:text-slate-100 hover:bg-slate-700"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ) : (
            <ul>
              <li>
                <button aria-label="Reject" onClick={() => setConfirming('reject')} className={item}>
                  Reject
                  <span className="block text-xs text-slate-500">Cancel + refund down-voters</span>
                </button>
              </li>
              <li>
                <button aria-label="Cancel ticket" onClick={() => setConfirming('cancel')} className={item}>
                  Cancel ticket
                  <span className="block text-xs text-slate-500">Withdraw without a rejection mark</span>
                </button>
              </li>
            </ul>
          )}
          {close.error && (
            <div className="px-3 py-2 text-xs text-red-300 border-t border-slate-700">{close.error}</div>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
