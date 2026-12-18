import React, { useEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { useAnchoredPopover } from '@/hooks/useAnchoredPopover';
import { useNotificationsStore } from '@runhq/ui';
import { NotificationRow } from './NotificationRow';
import { inboxRows } from './inboxRows';
import { COUNT_PILL_TONE } from '../shell/shellStyles';
import { ClearNotificationsConfirm } from './ClearNotificationsConfirm';

/** The server on screen, whose inbox the bell is. */
export interface InboxServer {
  id: string;
  name: string;
}

interface Props {
  /** The bell. The inbox is placed against it, inside the viewport. */
  anchorRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  /** Which way it opens from its button: up from a footer (left-aligned), down from a top bar (right-aligned). */
  placement?: 'above' | 'below';
  /** Opens on this server's notifications, with a switch to every server's. */
  server?: InboxServer | null;
}

const VIEW_LIMIT = 50;
/** 28rem, narrowed to the viewport less the popover's edge margins on phones. */
const MAX_WIDTH = 448;
const EDGE_MARGINS = 16;

const inboxWidth = () => Math.min(MAX_WIDTH, window.innerWidth - EDGE_MARGINS);

/** The inbox's width, kept in step with the viewport (phone rotation, window resize). */
function useInboxWidth(): number {
  const [width, setWidth] = useState(inboxWidth);
  useEffect(() => {
    const onResize = () => setWidth(inboxWidth());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return width;
}

export const NotificationDropdown: React.FC<Props> = ({ anchorRef, onClose, placement = 'above', server = null }) => {
  const items = useNotificationsStore(s => s.items);
  const unreadCount = useNotificationsStore(s => s.unreadCount);
  const unreadByServer = useNotificationsStore(s => s.unreadByServer);
  const markAllRead = useNotificationsStore(s => s.markAllRead);
  const markManyRead = useNotificationsStore(s => s.markManyRead);
  const refresh = useNotificationsStore(s => s.refresh);
  const [allServers, setAllServers] = useState(false);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const scopeServerId = server && !allServers ? server.id : null;
  const ref = useRef<HTMLDivElement>(null);
  const width = useInboxWidth();
  // A portal popover clamped to the viewport: absolute against the bell, a
  // top-bar bell mid-header pushed the right-aligned inbox off a phone's left edge.
  const pos = useAnchoredPopover(true, anchorRef, ref, width, placement === 'below' ? 'right' : 'left');

  // Refresh on open so we never show stale data on first interaction.
  useEffect(() => { void refresh(); }, [refresh]);

  // Close on outside click. The bell is not outside: its own click toggles;
  // nor is the Clear confirm, which sits in its own portal above the inbox.
  useEffect(() => {
    if (confirmingClear) return;
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target) || anchorRef.current?.contains(target)) return;
      onClose();
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [onClose, anchorRef, confirmingClear]);

  // Close on escape — unless it is the confirm's Escape to take.
  useEffect(() => {
    if (confirmingClear) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, confirmingClear]);

  const { rows, hidden } = inboxRows(items, scopeServerId, VIEW_LIMIT);
  const hasUnread = rows.some(i => !i.read_at);
  const markScopeRead = () => {
    if (scopeServerId) void markManyRead(rows.filter(i => !i.read_at).map(i => i.id));
    else void markAllRead();
  };

  return createPortal(
    <div
      ref={ref}
      role="dialog"
      aria-label="Notifications"
      style={{ position: 'fixed', top: pos?.top ?? 0, left: pos?.left ?? 0, width, visibility: pos ? undefined : 'hidden' }}
      className="text-roomy z-50 flex max-h-[70vh] flex-col overflow-hidden rounded-xl border border-slate-700/70 bg-slate-800 shadow-2xl"
    >
      <div className="flex items-center justify-between border-b border-slate-700/70 px-4 py-3">
        <span className="text-[15px] font-semibold text-slate-100">Notifications</span>
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={markScopeRead}
            disabled={!hasUnread}
            className="text-xs text-blue-300 hover:text-blue-200 disabled:cursor-not-allowed disabled:text-slate-500"
          >
            Mark all read
          </button>
          <button
            type="button"
            onClick={() => setConfirmingClear(true)}
            disabled={rows.length === 0}
            className="text-xs text-blue-300 hover:text-blue-200 disabled:cursor-not-allowed disabled:text-slate-500"
          >
            Clear all
          </button>
        </div>
      </div>
      {server && (
        <div role="tablist" aria-label="Whose notifications" className="flex gap-1 border-b border-slate-700/70 px-3 py-2">
          <ScopeTab selected={!allServers} onSelect={() => setAllServers(false)} label={server.name} count={unreadByServer.get(server.id) ?? 0} />
          <ScopeTab selected={allServers} onSelect={() => setAllServers(true)} label="All servers" count={unreadCount} />
        </div>
      )}
      <div className="flex-1 divide-y divide-slate-700/60 overflow-y-auto">
        {rows.length === 0 ? (
          <div className="px-6 py-10 text-center text-sm text-slate-400">
            You’re all caught up.
          </div>
        ) : (
          rows.map(n => <NotificationRow key={n.id} n={n} onClose={onClose} />)
        )}
      </div>
      {hidden > 0 && (
        <Link
          to="/notifications"
          onClick={onClose}
          className="block border-t border-slate-700/70 px-4 py-2.5 text-center text-xs text-blue-300 hover:bg-slate-700/40 hover:text-blue-200"
        >
          View all
        </Link>
      )}
      {confirmingClear && (
        <ClearNotificationsConfirm
          scope={{ serverId: scopeServerId }}
          title={server && scopeServerId ? `Clear all notifications from ${server.name}?` : 'Clear all notifications?'}
          onDone={() => setConfirmingClear(false)}
        />
      )}
    </div>,
    document.body,
  );
};

const ScopeTab: React.FC<{ selected: boolean; onSelect: () => void; label: string; count: number }> = ({ selected, onSelect, label, count }) => (
  <button
    type="button"
    role="tab"
    aria-selected={selected}
    onClick={onSelect}
    className={`flex min-w-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${selected ? 'bg-slate-700 text-slate-100' : 'text-slate-400 hover:bg-slate-700/50 hover:text-slate-200'}`}
  >
    <span className="truncate">{label}</span>
    {count > 0 && (
      <span className={`min-w-[1rem] rounded-full px-1 text-[10px] leading-4 font-semibold tabular-nums ${COUNT_PILL_TONE}`}>
        {count > 99 ? '99+' : count}
      </span>
    )}
  </button>
);
