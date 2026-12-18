/**
 * NewChatPane — a chat before it is a room, over the list of the chats that
 * already exist for the scope.
 *
 * The sidebar opens here. The body lists the OPEN CHAT SESSIONS of the
 * project the header's ⋯ menu names (or the server-wide ones, `projectId`
 * null), with unread counts — one click switches to any of them — so the
 * button brings the user to their conversations, not to a blank page. The
 * composer below starts a NEW one: an empty conversation with one of the
 * server's agents about that project (or the server: a new project, a
 * member, billing). Nothing exists for it yet — no channel, no transcript.
 * The FIRST message is what creates it: the server makes a room
 * (`POST /chat/agent-chats` — any member who may send messages), named
 * after what the message is ABOUT (the room arrives wearing the message's
 * first words and is renamed over the socket a beat later, once the server
 * has asked its namer), with the `assistant` feature (an agent chat: the
 * agent answers every message there), running on the server's default agent, the
 * sidebar moves to it, and the message is sent into it. From then on it is
 * an ordinary room — listed here and in the header's session picker under
 * its project, visible to members, with the agent in it.
 *
 * The empty state says what the chat is about; it names no agent.
 *
 * No "+ New channel" modal, no name to think up: a chat is a chat from the
 * first line.
 *
 * What is typed and attached before that first message is a draft of the
 * scope (server + project), not of this mount: closing the dock unmounts the
 * pane, and the draft is there again when it opens.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Hash, Loader2, Lock, Sparkles } from 'lucide-react';
import { useChannelStore, useChatDockStore, useConnectionStore } from '@runhq/ui';
import { AssistantComposer, ASSISTANT_MAX_LENGTH } from '../assistant/AssistantComposer';
import { currentViewingContext } from '../assistant/viewingContext';
import { useChatAttachments } from '../useChatAttachments';
import { useComposerDraft } from '../../../hooks/useComposerDraft';
import { DropAffordance } from '../AttachmentTray';
import { useChatSessions } from '@runhq/ui';
import type { CoderEngineKind } from '../../../lib/dictation/engines';
import { NO_AGENTS_HINT, type AssistantAgents } from './assistantAgents';

export interface NewChatPaneProps {
  /** The project the chat will belong to (the header's ⋯ menu); null for server-wide. */
  projectId: string | null;
  /** The server's agents: the empty state says so when there are none. */
  agents: Pick<AssistantAgents, 'options' | 'loaded'>;
  /** The dock's coder sign-in, shown inside the composer's box. */
  coderSignIn?: ReactNode;
  /**
   * A number the dock bumps to ask for the cursor BACK in the composer while
   * the pane stays mounted — what a Ctrl+Shift+L press does on an already-open
   * sidebar. Mounting is not a request; the pane focuses itself then anyway.
   */
  focusSignal?: number;
  /** The coder whose speech engine the composer's dictation tries first (the agent's). */
  dictationEngine?: CoderEngineKind;
}

/**
 * The empty state's title. Nothing is claimed before the list has answered, and
 * with no agents it says where to add one.
 */
function emptyStateTitle(hasAgent: boolean, loaded: boolean, projectId: string | null): string | null {
  if (!loaded) return null;
  if (!hasAgent) return `${NO_AGENTS_HINT}.`;
  return `Ask about this ${projectId ? 'project' : 'server'}`;
}

/** Under it, the one fact a first message changes: who can read the chat. */
const VISIBILITY_NOTE = 'Everyone here can see the chat.';

export function NewChatPane({ projectId, agents, coderSignIn, focusSignal, dictationEngine }: NewChatPaneProps) {
  const serverId = useConnectionStore((s) => s.serverId);
  // No server yet, no key: useDraft holds the text until there is one.
  const draftKey = serverId ? `${serverId}:newChat:${projectId ?? ''}` : null;
  const [input, setInput] = useComposerDraft(draftKey);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const connected = useConnectionStore((s) => s.connected);
  const startAgentChat = useChannelStore((s) => s.startAgentChat);
  const sendChatMessage = useChannelStore((s) => s.sendChatMessage);
  const showChannel = useChatDockStore((s) => s.showChannel);
  const title = emptyStateTitle(agents.options.length > 0, agents.loaded, projectId);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const files = useChatAttachments(draftKey);
  // A room this pane already created whose first message did not go out
  // (an attachment failed to upload): the retry sends into it rather than
  // making a second room for the same chat.
  const createdRoom = useRef<string | null>(null);
  // The scope's existing chats: the project's, or the server-wide ones.
  const sessions = useChatSessions();
  const rooms = useMemo(
    () => sessions.groups.find((g) => (g.project?.id ?? null) === projectId)?.rooms ?? [],
    [sessions, projectId],
  );

  useEffect(() => {
    requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  // The dock asking for the cursor back (Ctrl+Shift+L while it is already
  // shown). Only a CHANGE is a request — the mount value is the baseline, and
  // the effect above already owns the first focus.
  const lastFocusSignal = useRef(focusSignal);
  useEffect(() => {
    if (focusSignal === undefined || focusSignal === lastFocusSignal.current) return;
    lastFocusSignal.current = focusSignal;
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [focusSignal]);

  // The first message names the chat, so it needs words even with files attached.
  const canSend = connected && !starting && !files.isUploading && !files.isLoadingAttachments
    && input.trim().length > 0 && input.length <= ASSISTANT_MAX_LENGTH;

  const start = useCallback(async (said: string) => {
    const text = said.trim();
    if (!text || said.length > ASSISTANT_MAX_LENGTH || !connected || starting || files.isUploading || files.isLoadingAttachments) return;
    setStarting(true);
    setError(null);
    try {
      const channelId = createdRoom.current ?? await startAgentChat(projectId, text, null);
      createdRoom.current = channelId;
      // Attachments go to the room before the message that carries them; a
      // failed upload keeps the message and the files here for a retry (the
      // hook says which file failed).
      let content = text;
      try {
        const markers = await files.uploadAll(channelId);
        if (markers.length > 0) content = `${content}\n${markers.join('\n')}`;
      } catch {
        return;
      }
      // The room exists (and is in the store): show it, then the message
      // goes into it — the agent answers there.
      showChannel(channelId);
      sendChatMessage(channelId, content, currentViewingContext());
      createdRoom.current = null;
      setInput('');
      files.clear();
      files.dismissNotices();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The chat could not be started');
    } finally {
      setStarting(false);
    }
  }, [connected, starting, files, startAgentChat, projectId, showChannel, sendChatMessage]);

  return (
    <div className="h-full flex flex-col min-h-0 relative" data-testid="new-chat-pane" {...files.dropHandlers}>
      {files.isDraggingFiles && <DropAffordance />}
      <div className="flex-1 min-h-0 overflow-y-auto px-2 py-3 selectable-content">
        {rooms.length > 0 ? (
          <>
            {/* The project is line 1 of the header; the list need not say it again. */}
            <p className="px-2 pb-1.5 text-xs font-medium text-slate-400">Chats</p>
            <ul aria-label="Chats" className="space-y-0.5">
              {rooms.map((room) => {
                const unread = sessions.unreadCounts.get(room.id) ?? 0;
                const Icon = room.isPrivate ? Lock : Hash;
                return (
                  <li key={room.id}>
                    <button
                      type="button"
                      onClick={() => showChannel(room.id)}
                      data-testid={`session-${room.id}`}
                      className="w-full flex items-center gap-2 px-2 py-2 rounded-lg text-sm text-slate-200 hover:bg-slate-700/60 hover:text-slate-100 transition-colors"
                    >
                      <Icon className="w-3.5 h-3.5 shrink-0 text-slate-400" />
                      <span className="flex-1 min-w-0 text-left truncate">{room.name}</span>
                      {unread > 0 && (
                        <span
                          data-testid={`session-unread-${room.id}`}
                          className="shrink-0 min-w-[1.125rem] h-[1.125rem] px-1 bg-blue-300 text-slate-950 text-[11px] leading-none rounded-full flex items-center justify-center font-semibold tabular-nums"
                        >
                          {unread > 99 ? '99+' : unread}
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </>
        ) : (
          <div className="flex flex-col items-center gap-1.5 px-6 pt-16 text-center" data-testid="new-chat-empty">
            <span className="mb-1.5 flex h-10 w-10 items-center justify-center rounded-full bg-slate-800 text-blue-300">
              <Sparkles className="w-5 h-5" aria-hidden />
            </span>
            {title && <p className="text-sm font-semibold text-slate-100">{title}</p>}
            <p className="text-xs text-slate-400">{VISIBILITY_NOTE}</p>
          </div>
        )}
        {starting && (
          <div role="status" className="mt-4 flex items-center justify-center gap-2 text-xs text-slate-400">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            <span>Starting the chat…</span>
          </div>
        )}
        {error && <p role="alert" className="mt-4 px-2 text-xs text-rose-300">{error}</p>}
      </div>
      <AssistantComposer
        inputRef={inputRef}
        value={input}
        onChange={setInput}
        onSend={start}
        canSend={canSend}
        connected={connected}
        files={files}
        placeholder={projectId ? 'Start a new chat about this project…' : 'Start a new chat about this server…'}
        coderSignIn={coderSignIn}
        dictationEngine={dictationEngine}
      />
    </div>
  );
}
