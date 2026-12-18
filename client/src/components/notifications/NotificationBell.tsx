import React, { useCallback, useRef, useState } from 'react';
import { Bell } from 'lucide-react';
import { useNotificationsStore } from '@runhq/ui';
import { NotificationDropdown, type InboxServer } from './NotificationDropdown';
import { COUNT_PILL_TONE } from '../shell/shellStyles';

/**
 * The notification inbox's button. Loading the inbox is App's job (on sign-in,
 * plus a refresh on tab focus), not this button's: the rail's per-server counts
 * read the same list, and must be right on screens that do not show the bell.
 *
 * `server` is the server on screen, if any. Then the bell is THAT server's
 * inbox: its count is the very number on the server's rail square, and it
 * opens on that server's notifications (with a switch to every server's). A
 * bell that summed every server sat beside a rail square showing a different
 * number, and nothing tied the square's count to a list.
 *
 * `placement` says which way the inbox opens: `below` from a bar at the top of
 * the window, `above` from a footer.
 *
 * The count hangs off the bell's bottom left, as on the server rail, and grows
 * leftward from the bell's centre, so more digits never cover more of the bell.
 */
export const NotificationBell: React.FC<{
  placement?: 'above' | 'below';
  compact?: boolean;
  server?: InboxServer | null;
}> = ({ placement = 'above', compact = false, server = null }) => {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const closeInbox = useCallback(() => setOpen(false), []);
  const unread = useNotificationsStore(s =>
    server ? (s.unreadByServer.get(server.id) ?? 0) : s.unreadCount);

  const label = unread === 0
    ? 'Notifications'
    : server
      ? `Notifications, ${unread} unread on ${server.name}`
      : `Notifications, ${unread} unread`;
  const badge = unread > 99 ? '99+' : String(unread);

  return (
    <>
      <button
        ref={buttonRef}
        onClick={() => setOpen(o => !o)}
        aria-label={label}
        title={label}
        aria-expanded={open}
        className={`relative ${compact ? 'w-7 h-7' : 'w-9 h-9'} flex items-center justify-center text-slate-400 hover:text-slate-100 hover:bg-slate-700/60 rounded-md transition-colors`}
      >
        <Bell className="w-4 h-4" />
        {unread > 0 && (
          <span
            aria-hidden="true"
            className={`absolute -bottom-0.5 right-1/2 min-w-[1rem] h-4 px-1 ${COUNT_PILL_TONE} text-[10px] leading-none rounded-full flex items-center justify-center font-semibold tabular-nums`}
          >
            {badge}
          </span>
        )}
      </button>
      {open && <NotificationDropdown anchorRef={buttonRef} placement={placement} onClose={closeInbox} server={server} />}
    </>
  );
};
