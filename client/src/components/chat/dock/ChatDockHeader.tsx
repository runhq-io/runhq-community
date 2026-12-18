/**
 * ChatDockHeader — the sidebar's header lines.
 *
 * Two lines, in the order the eye needs them: WHICH chat is shown, then what
 * the page beside it is SHOWING.
 *
 * Line 1, the SESSION: `‹ Chats  project › # room` (or `Server-wide › ✦ New
 * chat`).
 *
 * "‹ Chats" leads it: the way back to every earlier conversation (the CHATS
 * view, `ChatList`). It used to be a dropdown behind the chat's name, which
 * nothing marked as a control, so people concluded their history was gone.
 * The chat's name is now just its name, directly above the messages it names.
 *
 * The SCOPE leads the line because a chat's name says what the chat is ABOUT
 * and never what it is FOR: `#deploy-failing` is a different conversation in
 * each project, and two projects can hold that name at the same time. It is
 * the CHAT's project, which is not always the page's (line 2) — muted, and
 * first to be truncated, because the chat's own name is what the eye is
 * looking for. It is ALSO the control that changes it: a press opens the
 * project list right under the name it would replace. It was once read-only
 * here, with the change buried two clicks deep in the ⋯ menu, on the reasoning
 * that a chat's project is read constantly and changed once — but the switch
 * is what people came to the line FOR, and nothing about the words "RunHQ
 * Cloud + BE" says a menu lives behind the ⋯ beside them. A chevron beside the
 * name says what the press does. Where the viewer may NOT change it (someone
 * else's agent chat, an ordinary room managed through its settings) the same
 * words render as plain text rather than a button that opens nothing.
 *
 * × rides on this line: hiding the sidebar is the SIDEBAR's control, so it
 * stays in the panel's top-right corner.
 *
 * Line 2, VIEWING: the page the sidebar is sitting beside, as the breadcrumb
 * "project › tool › thing" (`AssistantContext.label`). It is shown because it
 * is SENT: every message carries this exact surface to the agent, so "deploy
 * this" and "why is this job stuck" resolve without the user spelling out
 * where they are. It is absent, here and on the wire together, whenever the
 * page is not a surface we can name.
 *
 * The one thing trimmed off the front is a project line 1 has ALREADY named
 * — when the page's project is the chat's, the two lines would otherwise open
 * with the same words. It is kept whenever they differ (a chat in one project
 * beside a page in another, or a server-wide chat), because there it is the
 * one thing line 1 does not say. `viewing.sent` — the whole breadcrumb, as
 * the wire carries it — stays on the tooltip, so what goes out is always one
 * hover away and cannot drift from what is shown.
 *
 * The ⋯ menu carries what belongs to an EXISTING chat rather than to the
 * header: AUTOMATIONS… (what the chat is waiting for — its triggers and
 * schedules — with the count of what is armed beside the label), Share link (the room's own URL, copied, for anyone
 * who can see it) and Channel settings / Delete channel, behind the same
 * permission the API enforces. These stay here rather than growing a third
 * header row. The project is NOT among them — it is line 1's own control, and
 * one door to it is enough — so a chat that does not exist yet has no ⋯ at
 * all: choosing where it will be created is the only decision it has, and
 * that decision is already on the line above its messages.
 *
 * Every menu hangs from the header's bottom edge (`top-full` — absolutely
 * positioned menus add no height of their own, so it tracks however many
 * lines are showing) and so never covers another line's control.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, Check, ChevronDown, ChevronLeft, Hash, Link2, Lock, MoreHorizontal, Settings, Sparkles, Trash2, X } from 'lucide-react';
import { type Channel, type Project } from '@runhq/server-protocol';
import { useChatDockStore, type ChatDockView } from '@runhq/ui';
import { useDismissOnOutside } from '../../../hooks/useDismissOnOutside';
import { copyShareLink } from '../../../lib/shareLink';
import { buildChatRoomLink } from '../../../pages/serverPath';

const SERVER_WIDE_LABEL = 'Server-wide';
/** Where a menu starts: directly below the header's lines, whatever they are. */
const MENU_TOP = 'top-full';
/** One row of any of the header's menus. */
const MENU_ROW = 'w-full flex gap-2 px-3 py-2 text-sm transition-colors';
/** A list menu's row, selected or not — the pane's selected-row idiom. */
const choiceRow = (selected: boolean) =>
  `w-full flex items-center gap-2 px-3 py-1.5 text-sm transition-colors ${
    selected ? 'bg-slate-700/80 text-slate-100' : 'text-slate-300 hover:bg-slate-700/60 hover:text-slate-100'
  }`;
/** Every menu's frame. */
const MENU_FRAME = 'bg-slate-800 border border-slate-700 rounded-lg shadow-xl';
const MENU_ITEM = `${MENU_ROW} items-center`;
/**
 * The same row for an item whose label carries a second line (why it is
 * disabled): its icon belongs beside the FIRST line, not centred against both.
 * Spelled as its own constant because `items-start` appended after
 * `items-center` would lose — Tailwind resolves a conflict by the order of its
 * generated CSS, not the order of the class attribute.
 */
const MENU_ITEM_STACKED = `${MENU_ROW} items-start`;
/**
 * The head of line 1 — the chat's project — laid out the same whether it is a
 * button or plain text, so the line does not shift when the viewer's right to
 * change it does.
 */
const SCOPE_BOX = 'min-w-0 max-w-[45%] flex items-center gap-1 px-1.5 py-1 rounded-lg text-sm text-slate-400';

type Surface = 'room' | 'project';

/** How long the ⋯ menu shows the outcome of "Share link" before closing. */
const SHARE_FEEDBACK_MS = 1200;
type ShareOutcome = 'copied' | 'failed';
const SHARE_LABEL: Record<ShareOutcome | 'idle', string> = {
  idle: 'Share link',
  copied: 'Link copied',
  failed: "Couldn't copy",
};

export interface ChatDockHeaderProps {
  /** The view shown — a new chat or one room (the CHATS list has its own header). */
  view: Exclude<ChatDockView, { kind: 'chats' }>;
  /** The room shown; null on a new chat. */
  room: Channel | null;
  /** The server the sidebar is connected to — a room's link is under it (null: not connected). */
  serverId: string | null;
  /** Unread messages across every OTHER chat — shown on "‹ Chats". */
  otherUnread: number;
  /** Every project, in the user's order — the project menu's options. */
  projects: readonly Project[];
  /** The project the shown chat belongs to (null: server-wide). */
  projectId: string | null;
  /** Whether the project menu may change it. */
  canChangeProject: boolean;
  onChangeProject: (projectId: string | null) => void;
  /**
   * The page beside the chat: `line` as the header shows it (the breadcrumb
   * without a project line 1 already names — see `viewingHeaderLine`) and
   * `sent` as every message carries it (`AssistantContext.label`, project and
   * all). Null when the page is not a surface we can name: the line is then
   * hidden, because nothing goes out either.
   */
  viewing: { line: string; sent: string } | null;
  canManageChannels: boolean;
  onDeleteChannel?: (channelId: string) => void;
  onOpenChannelSettings?: (channelId: string) => void;
  /**
   * Open the chat's automations — what it is waiting for. Absent (a new chat,
   * a room that is not an agent chat) hides the item: there is nothing yet
   * that could be armed.
   */
  onOpenAutomations?: () => void;
  /** How many of them are armed, shown beside the label when there are any. */
  automationCount?: number;
  onClose: () => void;
}

export function ChatDockHeader({
  view, room, serverId, otherUnread, projects, projectId, canChangeProject, onChangeProject,
  viewing, canManageChannels, onDeleteChannel, onOpenChannelSettings,
  onOpenAutomations, automationCount = 0, onClose,
}: ChatDockHeaderProps) {
  const showChats = useChatDockStore((s) => s.showChats);
  // Two transient surfaces, one open at a time: the chat's ⋯ menu and the
  // project list.
  const [surface, setSurface] = useState<Surface | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const dismiss = useCallback(() => setSurface(null), []);
  useDismissOnOutside(surface !== null, rootRef, dismiss);
  // A menu belongs to the chat it was opened over. When the shown chat
  // changes from anywhere else — a deep link, a mention, a room that went
  // away — the menu closes rather than staying up with items that would now
  // act on a different chat.
  const shownChat = view.kind === 'channel' ? view.channelId : 'new';
  useEffect(() => { setSurface(null); }, [shownChat]);
  const roomMenu = surface === 'room';
  const projectMenu = surface === 'project';
  const toggleSurface = (next: Surface) => setSurface((cur) => (cur === next ? null : next));

  // "Share link" copies the room's URL and shows the outcome in place for a
  // moment before the menu closes; opening the menu again starts clean.
  const [shareOutcome, setShareOutcome] = useState<ShareOutcome | null>(null);
  const shareTimer = useRef<number | null>(null);
  const clearShareTimer = () => {
    if (shareTimer.current !== null) window.clearTimeout(shareTimer.current);
    shareTimer.current = null;
  };
  useEffect(() => clearShareTimer, []);
  const openRoomMenu = () => {
    clearShareTimer();
    setShareOutcome(null);
    toggleSurface('room');
  };
  const shareRoomLink = async (channelId: string, roomProjectId: string | null | undefined) => {
    if (!serverId) return;
    const ok = await copyShareLink(buildChatRoomLink(serverId, roomProjectId, channelId));
    clearShareTimer();
    setShareOutcome(ok ? 'copied' : 'failed');
    shareTimer.current = window.setTimeout(() => {
      shareTimer.current = null;
      setShareOutcome(null);
      setSurface((cur) => (cur === 'room' ? null : cur));
    }, SHARE_FEEDBACK_MS);
  };
  const projectLabel = projectId ? projects.find((p) => p.id === projectId)?.name ?? projectId : SERVER_WIDE_LABEL;

  const CurrentIcon = room ? (room.isPrivate ? Lock : Hash) : Sparkles;
  const currentLabel = room ? room.name : 'New chat';
  const projectSwitchLabel = `Project: ${projectLabel}`;
  const canShare = !!room && !!serverId;
  const canOpenAutomations = !!room && !!onOpenAutomations;
  // What the ⋯ menu holds: everything that needs a room to act on. The chat's
  // PROJECT is not among them — it is line 1's own control.
  const hasRoomActions = canShare || canOpenAutomations
    || (!!room && (!!onOpenChannelSettings || (canManageChannels && !!onDeleteChannel)));
  // The ⋯ is shown for what can be DONE from it, so a chat that does not
  // exist yet — whose only choice is the project in line 1 — has none.
  const hasActions = hasRoomActions;

  return (
    <div ref={rootRef} className="relative shrink-0 border-b border-slate-700">
      <div className="h-10 flex items-center gap-1 pl-1 pr-1">
        <button
          type="button"
          onClick={showChats}
          aria-label={otherUnread > 0 ? `All chats, ${otherUnread} unread` : 'All chats'}
          title="All chats"
          data-testid="chat-dock-all-chats"
          className="shrink-0 flex items-center gap-0.5 pl-0.5 pr-1.5 py-1 rounded-lg text-sm text-slate-300 hover:bg-slate-700/60 hover:text-slate-100 transition-colors"
        >
          <ChevronLeft className="w-4 h-4" />
          <span>Chats</span>
          {otherUnread > 0 && (
            <span className="ml-1 min-w-[1rem] h-4 px-1 bg-blue-300 text-slate-950 text-[11px] leading-none rounded-full flex items-center justify-center font-semibold tabular-nums">
              {otherUnread > 99 ? '99+' : otherUnread}
            </span>
          )}
        </button>
        <span aria-hidden className="shrink-0 w-px h-4 bg-slate-700" />
        {/*
          What the chat is FOR, and — where the viewer may change it — the
          control that changes it. Capped at a share of the line and truncated
          first: a long project name must never be the reason the chat's own
          name is unreadable. Where it cannot be changed it is the same words,
          as text: a button that opens nothing is worse than no button.
        */}
        {canChangeProject ? (
          <button
            type="button"
            onClick={() => toggleSurface('project')}
            aria-haspopup="menu"
            aria-expanded={projectMenu}
            aria-label={projectSwitchLabel}
            data-testid="chat-dock-scope"
            data-project-id={projectId ?? ''}
            className={`${SCOPE_BOX} hover:bg-slate-700/60 hover:text-slate-200 transition-colors`}
          >
            <span className="min-w-0 truncate">{projectLabel}</span>
            <ChevronDown className="w-3 h-3 shrink-0 text-slate-400" />
          </button>
        ) : (
          <span
            className={SCOPE_BOX}
            data-testid="chat-dock-scope"
            data-project-id={projectId ?? ''}
          >
            <span className="min-w-0 truncate">{projectLabel}</span>
          </span>
        )}
        <span aria-hidden className="shrink-0 text-slate-500">›</span>
        <h2 className="flex-1 min-w-0 flex items-center gap-1.5 px-1.5 py-1 text-sm font-semibold text-slate-100">
          <CurrentIcon className={`w-4 h-4 shrink-0 ${room ? 'text-slate-400' : 'text-blue-300'}`} />
          <span className="min-w-0 truncate" data-testid="chat-dock-title">{currentLabel}</span>
        </h2>
        {hasActions && (
          <button
            type="button"
            aria-label={`Actions for ${currentLabel}`}
            aria-haspopup="menu"
            aria-expanded={roomMenu}
            onClick={openRoomMenu}
            className="shrink-0 w-7 h-7 flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-700/60 transition-colors"
          >
            <MoreHorizontal className="w-4 h-4" />
          </button>
        )}
        <button
          type="button"
          onClick={onClose}
          aria-label="Hide chat"
          title="Hide chat"
          className="shrink-0 w-7 h-7 flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-700/60 transition-colors"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {viewing && (
        <div
          className="flex items-center gap-1.5 pl-3.5 pr-2 pb-2 text-xs text-slate-500"
          data-testid="chat-dock-viewing"
          // The tooltip carries the WHOLE breadcrumb — what the agent is
          // handed — even where the line above has let the project drop off
          // the front of the visible one.
          title={`${viewing.sent} — the agent is told this with every message you send`}
        >
          <span className="shrink-0">Viewing</span>
          <span className="min-w-0 truncate text-slate-400">{viewing.line}</span>
        </div>
      )}

      {roomMenu && (
        <div
          role="menu"
          aria-label={`${currentLabel} actions`}
          className={`absolute right-1 ${MENU_TOP} z-50 min-w-[13rem] max-w-[calc(100%-0.5rem)] ${MENU_FRAME} overflow-hidden py-1`}
        >
          {room && hasRoomActions && (
            <div>
              {canOpenAutomations && (
                <button
                  type="button"
                  role="menuitem"
                  data-testid="chat-dock-automations"
                  onClick={() => { setSurface(null); onOpenAutomations!(); }}
                  className={`${MENU_ITEM} text-slate-200 hover:bg-slate-700/60`}
                >
                  <Bell className="w-3.5 h-3.5 shrink-0" />
                  <span className="flex-1 min-w-0 text-left">Automations…</span>
                  {automationCount > 0 && (
                    <span
                      data-testid="chat-dock-automation-count"
                      className="shrink-0 min-w-[1rem] h-4 px-1 bg-slate-700 text-slate-200 text-[11px] leading-none rounded-full flex items-center justify-center font-medium tabular-nums"
                    >
                      {automationCount > 99 ? '99+' : automationCount}
                    </span>
                  )}
                </button>
              )}
              {canShare && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { void shareRoomLink(room.id, room.projectId); }}
                  className={`${MENU_ITEM} hover:bg-slate-700/60 ${
                    shareOutcome === 'failed' ? 'text-rose-300' : 'text-slate-200'
                  }`}
                >
                  <Link2 className="w-3.5 h-3.5" /><span>{SHARE_LABEL[shareOutcome ?? 'idle']}</span>
                </button>
              )}
              {onOpenChannelSettings && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setSurface(null); onOpenChannelSettings(room.id); }}
                  className={`${MENU_ITEM} text-slate-200 hover:bg-slate-700/60`}
                >
                  <Settings className="w-3.5 h-3.5" /><span>Channel settings</span>
                </button>
              )}
              {canManageChannels && onDeleteChannel && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setSurface(null); onDeleteChannel(room.id); }}
                  className={`${MENU_ITEM} text-rose-300 hover:bg-slate-700/60`}
                >
                  <Trash2 className="w-3.5 h-3.5" /><span>Delete channel</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {projectMenu && (
        <div
          role="menu"
          aria-label="Project"
          className={`absolute left-1 ${MENU_TOP} z-50 min-w-[12rem] max-w-[calc(100%-0.5rem)] max-h-[50vh] overflow-y-auto ${MENU_FRAME} py-1`}
        >
          {[{ id: null as string | null, name: SERVER_WIDE_LABEL }, ...projects.map((p) => ({ id: p.id as string | null, name: p.name }))].map((option) => {
            const selected = option.id === projectId;
            return (
              <button
                key={option.id ?? ''}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                onClick={() => { setSurface(null); if (!selected) onChangeProject(option.id); }}
                className={choiceRow(selected)}
              >
                <span className="flex-1 min-w-0 text-left truncate">{option.name}</span>
                {selected && <Check className="w-3.5 h-3.5 shrink-0 text-blue-300" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
