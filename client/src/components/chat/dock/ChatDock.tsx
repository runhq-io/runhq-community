/**
 * ChatDock — the chat panel down the right of the workspace.
 *
 * Chat is not a page and not a tool. It is a PANEL over the workspace, 40% of
 * the window wide and the full height of the page beside it — top bar to the
 * bottom of the window: a conversation with one of the server's agents (or a
 * teammate) stays put while the page beneath it changes, and the agent drives
 * that page from here. It is opened from the "Help" button in the top bar
 * (`ChatDockButton`), closed by it or by its own ×, and is always available.
 *
 * It floats rather than taking a column of its own, so opening a chat no
 * longer reflows the page the conversation is ABOUT — the thing being
 * discussed keeps the width and the layout it had when the user asked. On a
 * phone it is the full-width sheet it has always been: 40% of a 390px screen
 * is not a conversation.
 *
 * Three views (`chatDockStore`): CHATS (`ChatList` — every earlier
 * conversation, reached from "‹ Chats" in the header), a NEW CHAT
 * (`NewChatPane` — the first message creates a room and the sidebar moves to
 * it) and one chat room, which
 * renders the SAME `ChatPanel` the channel view always used — composer,
 * attachments, mentions, edit/delete — so nothing about a room changed
 * except where it lives. The header narrows in the order a chat is
 * decided: the PROJECT the chat belongs to (server-wide, or one project) —
 * a new chat's is prefilled from the project on screen, an existing agent
 * chat can be moved — and then the SESSION, which chat is shown. Nobody
 * chooses the AGENT: a chat runs on the server's default. An agent's reply is posted AS
 * the agent; `ChatPanel` draws its character avatar and name from the
 * agent entities on every surface, the dock included.
 *
 * Showing a room marks it read and loads its history
 * (`markChatChannelViewed`); a room that disappears (deleted, access lost)
 * falls the view back to a new chat rather than a blank pane.
 *
 * An agent chat can also be WAITING FOR things — triggers and schedules
 * (`ChatAutomationsPanel`). The dock owns that read rather than the panel,
 * because the header's ⋯ shows the count whether the panel is open or not, and
 * two readers of one list must not be two requests. The panel itself draws
 * OVER the message list rather than replacing the view, so the conversation it
 * is about stays mounted (and scrolled where it was) underneath.
 */
import { useMarkShownNotificationsRead } from '../../notifications/useMarkShownNotificationsRead';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { isAgentChatRoom } from '@runhq/server-protocol';
import { useAuthStore, useChannelStore, useChatDockStore, useConnectionStore, useProjectStore } from '@runhq/ui';
import { ChatPanel } from '../../ChannelView';
import { useIsMobile } from '../../../hooks/useIsMobile';
import { orderProjects } from '@runhq/ui';
import { useViewingContext, viewingHeaderLine } from '../assistant/viewingContext';
import { NewChatPane } from './NewChatPane';
import { ChatDockHeader } from './ChatDockHeader';
import { ChatList } from './ChatList';
import { ChatAutomationsPanel, armedCount, useChatAutomations } from './ChatAutomationsPanel';
import { CoderSignIn } from './CoderSignIn';
import { selectedAgentOption, useAssistantAgents } from './assistantAgents';
import { useChatSessions } from '@runhq/ui';

export interface ChatDockProps {
  /**
   * The project ON SCREEN, or null on a page that is no project's (the
   * Server Dashboard, the Home hub, Server settings) — what a new chat's
   * project selector follows. Not the project store's `selectedProjectId`:
   * that is the REMEMBERED project, still set while the dashboard shows.
   */
  projectOnScreen: string | null;
  canManageChannels: boolean;
  onDeleteChannel?: (channelId: string) => void;
  onOpenChannelSettings?: (channelId: string) => void;
}

/**
 * How wide the panel is on a pointer screen, as the class below spells it
 * (`w-[40vw]` — Tailwind only sees literals) and as it is published to
 * whatever shares the corner underneath it.
 */
const DOCK_WIDTH = '40vw';

export function ChatDock({ projectOnScreen, canManageChannels, onDeleteChannel, onOpenChannelSettings }: ChatDockProps) {
  const open = useChatDockStore((s) => s.open);
  const view = useChatDockStore((s) => s.view);
  const newChatProjectId = useChatDockStore((s) => s.newChatProjectId);
  // Ctrl+Shift+L bumps this to ask for the cursor in whichever composer is
  // shown; the views focus themselves on a change (see `engage`).
  const focusSeq = useChatDockStore((s) => s.focusSeq);
  const close = useChatDockStore((s) => s.close);
  const setNewChatProject = useChatDockStore((s) => s.setNewChatProject);
  const forgetChannel = useChatDockStore((s) => s.forgetChannel);
  const projectsMap = useProjectStore((s) => s.projects);
  const projects = useMemo(() => orderProjects(projectsMap), [projectsMap]);
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const moveAgentChat = useChannelStore((s) => s.moveAgentChat);
  const serverId = useConnectionStore((s) => s.serverId);
  const agents = useAssistantAgents(serverId);
  const isMobile = useIsMobile();
  const sessions = useChatSessions();
  // The page beside the sidebar — shown in the header because it is what every
  // message carries to the agent (`currentViewingContext`, read again at send).
  const viewing = useViewingContext();
  const [moveError, setMoveError] = useState<string | null>(null);

  const viewedChannelId = open && view.kind === 'channel' ? view.channelId : null;
  useMarkShownNotificationsRead({ dockChannelId: viewedChannelId });
  const room = useChannelStore((s) => (viewedChannelId ? s.channels.get(viewedChannelId) ?? null : null));
  const channelsHydrated = useChannelStore((s) => s.channels.size > 0);

  /**
   * What this chat is waiting for. Only an AGENT chat can arm anything, so no
   * other room is asked; the count rides in the header's ⋯ and the panel reads
   * the same state rather than fetching a second copy of it.
   */
  const isAgentChat = !!room && isAgentChatRoom(room);
  const automations = useChatAutomations(isAgentChat && room ? room.id : null);
  const [automationsOpen, setAutomationsOpen] = useState(false);
  // The panel belongs to the chat it was opened over: another chat's
  // automations are not this one's, so switching rooms closes it.
  useEffect(() => { setAutomationsOpen(false); }, [viewedChannelId]);

  // Showing a room means reading it: advance the read cursor, load history.
  useEffect(() => {
    if (viewedChannelId && room) useChannelStore.getState().markChatChannelViewed(viewedChannelId);
  }, [viewedChannelId, room]);

  // A room that no longer exists must not leave a blank view behind. Only
  // once channels have hydrated — before that every room is "unknown".
  useEffect(() => {
    if (viewedChannelId && channelsHydrated && !room) forgetChannel(viewedChannelId);
  }, [viewedChannelId, channelsHydrated, room, forgetChannel]);

  /**
   * The strip of the right edge this panel is occupying, published for
   * whatever else wants to sit in the corner underneath it.
   *
   * The shell's transient prompts have always lived in the bottom-right corner
   * — the desktop update indicator, the pending-build launcher, the
   * notification-permission prompt — and they draw above this panel (z-70 and
   * up), so an open chat had them sitting on its composer. They are not chat's
   * business and chat is not theirs, so neither imports the other: the panel
   * states what it takes, and a corner toast offsets itself by
   * `--runhq-corner-right` (defaulting to its own 1rem when nothing is there).
   *
   * SIDEWAYS, not upwards: the panel runs the full height of the window, so no
   * amount of lifting clears it — the only way past a full-height column is
   * around it.
   *
   * Not on a phone, where the panel is a full-screen sheet and there is
   * nowhere to move to.
   */
  useEffect(() => {
    if (!open || isMobile) return;
    const root = document.documentElement;
    root.style.setProperty('--runhq-corner-right', `calc(${DOCK_WIDTH} + 1rem)`);
    return () => { root.style.removeProperty('--runhq-corner-right'); };
  }, [open, isMobile]);

  // The project the shown chat belongs to. A new chat follows the project on
  // screen until the user picks one (`undefined` = follow); a project that
  // no longer exists falls back to server-wide rather than a dangling id.
  const newChatEffectiveProject = newChatProjectId === undefined ? projectOnScreen : newChatProjectId;
  const projectId = room
    ? room.projectId ?? null
    : newChatEffectiveProject && projectsMap.has(newChatEffectiveProject) ? newChatEffectiveProject : null;
  // A room can be moved by its starter, or by a channel manager — and only
  // an agent chat: other rooms are managed through their settings.
  const canChangeProject = !room || (isAgentChatRoom(room) && (canManageChannels || (!!userId && room.createdBy === userId)));

  const changeProject = useCallback((next: string | null) => {
    setMoveError(null);
    if (!room) { setNewChatProject(next); return; }
    moveAgentChat(room.id, next).catch((err) => {
      setMoveError(err instanceof Error ? err.message : 'The chat could not be moved');
    });
  }, [room, setNewChatProject, moveAgentChat]);

  // The agent the shown chat runs on: the room's own from before agents were
  // built in, else (null) the server's default.
  const agentId = room?.assistantAgentId ?? null;
  // Dictation in either composer is heard by the agent's own coder engine
  // when it runs on one (Claude's voice for a Claude agent, Codex's for Codex).
  const agentOption = selectedAgentOption(agentId, agents.options);
  const agentEngine = agentOption?.engine;
  const dictationEngine = agentEngine === 'claude' || agentEngine === 'codex' ? agentEngine : undefined;
  const coderSignIn = <CoderSignIn agent={agentOption} onSignedIn={agents.reload} />;

  // The header's viewing line. Two strings, because the header shows one and
  // the wire carries the other: `sent` is the whole breadcrumb every message
  // hands the agent, and `line` is that breadcrumb without the project the
  // line ABOVE it already names (see `viewingHeaderLine`). The header shows
  // `line` and hangs `sent` off its tooltip, so the two can be read against
  // each other and neither can quietly drift from the wire.
  const viewingLine = useMemo(() => {
    const sent = viewing?.label ?? null;
    if (!sent) return null;
    return { line: viewingHeaderLine(viewing, projectId) ?? sent, sent };
  }, [viewing, projectId]);

  if (!open) return null;

  return (
    <aside
      aria-label="Chat"
      data-testid="chat-dock"
      /**
       * Full height of the WORKSPACE COLUMN — everything under the top bar's
       * IDENTITY ROW — and flush to its right edge, in both form factors.
       *
       * The column it is positioned in (the `relative` one in `Layout`) starts
       * at the top of the bar, and the panel drops from there by exactly one
       * identity row: `--runhq-navbar-identity-h`, the single declaration that
       * same row sizes itself from (`index.css`, `ProjectNavbar`). So the
       * panel COVERS the TOOLS row and stops under the account badge and the
       * chat launcher — the one band of the shell that must stay reachable
       * while a chat is open, since it is what closes the chat.
       *
       * Positioned against that column rather than the window (`fixed`,
       * `h-[100vh-…]`) because the bar is not always the same distance from
       * the top of the screen — the MFA banner sits above it — so no offset
       * from the WINDOW could be right. The offset from the COLUMN is exact.
       *
       * The WIDTH is a fraction of the WINDOW, in the window's own units.
       * Percentages resolve against that same column — everything right of the
       * server rail and the channel pane — so `w-[40%]` drew a panel 31% of
       * the screen wide, and clamping it "so it stays usable" took it further
       * still. Nothing clamps it.
       */
      className={`absolute top-[var(--runhq-navbar-identity-h)] bottom-0 right-0 flex flex-col bg-slate-900 border-l border-slate-700 ${
        isMobile
          ? 'z-30 w-full shadow-2xl shadow-black/50'
          : 'z-40 w-[40vw] shadow-2xl shadow-black/50 overflow-hidden'
      }`}
    >
      {view.kind === 'chats' ? (
        <ChatList sessions={sessions} onClose={close} />
      ) : (
        <>
          <ChatDockHeader
            view={view}
            room={room}
            serverId={serverId}
            otherUnread={sessions.unreadTotal}
            projects={projects}
            projectId={projectId}
            canChangeProject={canChangeProject}
            onChangeProject={changeProject}
            viewing={viewingLine}
            canManageChannels={canManageChannels}
            onDeleteChannel={onDeleteChannel}
            onOpenChannelSettings={onOpenChannelSettings}
            onOpenAutomations={isAgentChat ? () => setAutomationsOpen(true) : undefined}
            automationCount={armedCount(automations.automations)}
            onClose={close}
          />
          {moveError && <p role="alert" className="px-3 py-1.5 text-xs text-rose-300 border-b border-slate-700/70">{moveError}</p>}
          <div className="relative flex-1 min-h-0 flex flex-col">
            {view.kind === 'new' ? (
              <NewChatPane projectId={projectId} agents={agents} coderSignIn={coderSignIn} dictationEngine={dictationEngine} focusSignal={focusSeq} />
            ) : room ? (
              <ChatPanel key={room.id} channelId={room.id} channelName={room.name} autoFocus compact coderSignIn={coderSignIn} dictationEngine={dictationEngine} focusSignal={focusSeq} />
            ) : (
              <div className="flex-1 flex items-center justify-center text-sm text-slate-400">Chat not found</div>
            )}
            {automationsOpen && room && (
              <ChatAutomationsPanel
                channelId={room.id}
                chatName={room.name}
                state={automations}
                onClose={() => setAutomationsOpen(false)}
              />
            )}
          </div>
        </>
      )}
    </aside>
  );
}
