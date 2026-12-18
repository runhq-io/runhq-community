import React from 'react';
import { createPortal } from 'react-dom';
import { BellOff, Bell, ChevronRight } from 'lucide-react';
import { useNotificationMutesStore, type MuteScope } from '@runhq/ui';

const DURATIONS: Array<{ label: string; ms: number | null }> = [
  { label: 'For 15 minutes',          ms: 15 * 60_000 },
  { label: 'For 1 hour',              ms: 60 * 60_000 },
  { label: 'For 8 hours',             ms: 8 * 60 * 60_000 },
  { label: 'For 24 hours',            ms: 24 * 60 * 60_000 },
  { label: 'Until I turn it back on', ms: null },
];

const PANEL_WIDTH = 188;
const MARGIN = 8;

interface Props {
  scopeType: MuteScope;
  scopeId: string;
  /** Called after a mute/unmute action so the parent menu can close itself. */
  onActionComplete: () => void;
}

/**
 * Discord-style mute submenu: an item in a parent context menu whose duration
 * list opens beside it, on hover or on click.
 *
 * The list renders in a portal: the parent menu clips its children
 * (`overflow-hidden`, for its rounded corners), so a list positioned inside it
 * is there but invisible. React events still treat the portal as a child, so
 * moving the pointer from the item into the list does not close it.
 */
export const MuteSubmenu: React.FC<Props> = ({ scopeType, scopeId, onActionComplete }) => {
  const [open, setOpen] = React.useState(false);
  const [pos, setPos] = React.useState<{ top: number; left: number } | null>(null);
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const panelRef = React.useRef<HTMLDivElement>(null);
  const isMuted = useNotificationMutesStore(s => s.isMuted(scopeType, scopeId));
  const mute = useNotificationMutesStore(s => s.mute);
  const unmute = useNotificationMutesStore(s => s.unmute);

  // Beside the item, kept on screen. Measured before paint, so it never flashes.
  React.useLayoutEffect(() => {
    if (!open) { setPos(null); return; }
    const trigger = triggerRef.current?.getBoundingClientRect();
    const height = panelRef.current?.getBoundingClientRect().height ?? 0;
    if (!trigger) return;
    const fitsRight = trigger.right + PANEL_WIDTH + MARGIN <= window.innerWidth;
    setPos({
      left: fitsRight ? trigger.right : Math.max(MARGIN, trigger.left - PANEL_WIDTH),
      top: Math.max(MARGIN, Math.min(trigger.top, window.innerHeight - height - MARGIN)),
    });
  }, [open]);

  return (
    <div onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(true)}
        className="w-full flex items-center gap-2 px-3 py-2 text-sm text-slate-300 hover:bg-slate-600"
      >
        {isMuted
          ? <BellOff className="w-3.5 h-3.5" />
          : <Bell className="w-3.5 h-3.5" />}
        <span className="flex-1 text-left">
          {isMuted ? 'Muted' : `Mute ${scopeType}`}
        </span>
        <ChevronRight className="w-3 h-3 text-slate-400" />
      </button>
      {open && createPortal(
        <div
          ref={panelRef}
          role="menu"
          className="fixed z-[60] pl-1"
          style={{ top: pos?.top ?? 0, left: pos?.left ?? 0, width: PANEL_WIDTH, visibility: pos ? undefined : 'hidden' }}
        >
          <div className="bg-slate-700 rounded-lg shadow-lg border border-slate-600 py-1">
            {DURATIONS.map(d => (
              <button
                key={d.label}
                type="button"
                role="menuitem"
                onClick={async () => {
                  await mute(scopeType, scopeId, d.ms);
                  onActionComplete();
                }}
                className="w-full text-left px-3 py-1.5 text-[13px] text-slate-200 hover:bg-slate-600"
              >
                {d.label}
              </button>
            ))}
            {isMuted && (
              <>
                <div className="border-t border-slate-600 my-1" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={async () => {
                    await unmute(scopeType, scopeId);
                    onActionComplete();
                  }}
                  className="w-full text-left px-3 py-1.5 text-[13px] text-slate-200 hover:bg-slate-600"
                >
                  Unmute
                </button>
              </>
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
};
