/**
 * ChatList — the sidebar's CHATS view: every chat the viewer can see, the way
 * back to an earlier conversation.
 *
 * Reached from "‹ Chats" at the head of any chat (`ChatDockHeader`). It used
 * to be a dropdown behind the chat's own name, which nothing said was a
 * control — so the history read as gone. Here it is the whole panel, grouped
 * the way the chats belong: server-wide first, then each project in the
 * user's order (`useChatSessions`, the same source the Help button counts
 * from), unread counts on each.
 */
import { Hash, Lock, Plus, X } from 'lucide-react';
import { useChatDockStore } from '@runhq/ui';
import type { ChatSessions } from '@runhq/ui';

const SERVER_WIDE_LABEL = 'Server-wide';
const ICON_BUTTON = 'shrink-0 w-7 h-7 flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-700/60 transition-colors';

export interface ChatListProps {
  sessions: ChatSessions;
  onClose: () => void;
}

export function ChatList({ sessions, onClose }: ChatListProps) {
  const showNew = useChatDockStore((s) => s.showNew);
  const showChannel = useChatDockStore((s) => s.showChannel);

  return (
    <>
      <div className="shrink-0 h-10 flex items-center gap-1 pl-3.5 pr-1 border-b border-slate-700">
        <h2 className="flex-1 min-w-0 truncate text-sm font-semibold text-slate-100">Chats</h2>
        <button
          type="button"
          onClick={() => showNew()}
          className="shrink-0 flex items-center gap-1 px-2 py-1 rounded-lg text-sm text-slate-200 hover:bg-slate-700/60 transition-colors"
        >
          <Plus className="w-3.5 h-3.5" />
          New chat
        </button>
        <button type="button" onClick={onClose} aria-label="Hide chat" title="Hide chat" className={ICON_BUTTON}>
          <X className="w-4 h-4" />
        </button>
      </div>
      <nav aria-label="Chats" className="flex-1 min-h-0 overflow-y-auto py-1" data-testid="chat-dock-list">
        {sessions.groups.length === 0 && (
          <p className="px-3.5 py-6 text-sm text-slate-400">No chats yet</p>
        )}
        {sessions.groups.map(({ project, rooms }) => {
          const groupName = project?.name ?? SERVER_WIDE_LABEL;
          return (
            <section key={project?.id ?? ''} aria-label={groupName}>
              <h3 className="px-3.5 pt-3 pb-1 text-xs font-medium text-slate-400 truncate">{groupName}</h3>
              <ul>
                {rooms.map((room) => {
                  const unread = sessions.unreadCounts.get(room.id) ?? 0;
                  const RoomIcon = room.isPrivate ? Lock : Hash;
                  return (
                    <li key={room.id}>
                      <button
                        type="button"
                        onClick={() => showChannel(room.id)}
                        className={`w-full flex items-center gap-2 px-3.5 py-2 text-sm text-left transition-colors hover:bg-slate-800 ${
                          unread > 0 ? 'text-slate-100 font-medium' : 'text-slate-300'
                        }`}
                      >
                        <RoomIcon className="w-3.5 h-3.5 shrink-0 text-slate-400" />
                        <span className="flex-1 min-w-0 truncate">{room.name}</span>
                        {unread > 0 && (
                          <span
                            data-testid={`dock-unread-${room.id}`}
                            className="shrink-0 min-w-[1rem] h-4 px-1 bg-blue-300 text-slate-950 text-[11px] leading-none rounded-full flex items-center justify-center font-semibold tabular-nums"
                          >
                            {unread > 99 ? '99+' : unread}
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
      </nav>
    </>
  );
}
