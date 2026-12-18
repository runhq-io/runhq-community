/**
 * ChannelDetailView - Unified channel view for all channel types
 *
 * Handles agent channels (ModalityServer), chat channels, preview channels,
 * and any combination of features. Replaces both AgentDetailView and ChatChannelView.
 */

import React, { useCallback, useState, useRef, useEffect, useMemo, useLayoutEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useAgentEntityStore, useAgentStore } from '@runhq/ui';
import { useChannelStore } from '@runhq/ui';
import { ModalityServer } from './ModalityServer';
import { AgentSprite } from './AgentSprite';
import { Bot, Settings, Cpu, Hash, Lock, ArrowUpCircle, Paperclip, X, Pin, Pencil, Trash2, Check, Loader2 } from 'lucide-react';
import { PreviewPanel } from './PreviewPanel';
import { OpenClawPanel } from './OpenClawPanel';
import { useConnectionStore, useIsAdmin } from '@runhq/ui';
import { useAppStore } from '@runhq/ui';
import { useAuthStore } from '@runhq/ui';
import { useChatMessages, useHasMoreHistory, useIsLoadingHistory, useTypingAgents } from '@runhq/ui';
import { usePresenceStore } from '@runhq/ui';
import { useIsMobile } from '../hooks/useIsMobile';
import type { Channel, ChatChannelMessage } from '@runhq/server-protocol';
import { UserContextMenu, useCanShowContextMenu } from './UserContextMenu';
import type { ContextMenuTarget } from './UserContextMenu';
import { ACCEPT_ATTRIBUTE } from './chat/pendingAttachments';
import { useChatAttachments } from './chat/useChatAttachments';
import { AttachmentTray, DropAffordance } from './chat/AttachmentTray';
import { useAutoGrowTextarea } from '../hooks/useAutoGrowTextarea';
import { useComposerDraft } from '../hooks/useComposerDraft';
import { useFieldDictation } from '../hooks/useDictation';
import type { CoderEngineKind } from '../lib/dictation/engines';
import { DictateButton, DictationError } from './DictateButton';
import type { AssistantChatMetadata, AssistantTraceEvent } from '@runhq/server-protocol';
import {
  applyMentionPick, encodeMentions, filterMentionCandidates, mentionQueryAt, mentionsUser, splitMentions,
  type MentionQuery, type MentionableMember,
} from './chat/mentions';
import { MentionPicker } from './chat/MentionPicker';
import { ChatMarkdown } from './chat/ChatMarkdown';
import { CHAT_PROSE_TYPE, chatProseComponents } from './chat/chatProse';
import { ChatEntityProjectScope, linkChatEntities } from './chat/ChatEntityLink';
import { AssistantActionChips } from './chat/assistant/AssistantActionChips';
import { currentViewingContext } from './chat/assistant/viewingContext';
import { AgentTurnTrace } from './chat/AgentTurnTrace';
import { appendTraceEvent, useTurnTrace } from '@runhq/ui';
import { ChatImage, ChatFileChip } from './chat/ChatImage';


// ============================================================================
// Multi-user Chat Panel (from ChatChannelView)
// ============================================================================

const AVATAR_COLORS = ['bg-blue-600', 'bg-green-600', 'bg-purple-600', 'bg-pink-600', 'bg-yellow-600', 'bg-red-600', 'bg-indigo-600', 'bg-teal-600'];
function getUserColor(userId: string) {
  const colorIndex = userId.split('').reduce((acc, c) => acc + c.charCodeAt(0), 0) % AVATAR_COLORS.length;
  return AVATAR_COLORS[colorIndex];
}

/** Who a mention token names, for rendering. */
interface MentionResolver {
  /** Display handle for a member id; undefined when unknown. */
  nameFor: (userId: string) => string | undefined;
  /** The viewer's id, so their own mentions stand out. */
  viewerId: string | null | undefined;
}

/**
 * Text with its `<@id>` tokens rendered as pills and the things it names
 * rendered as links. A mention of the viewer is emphasised; an id the
 * directory no longer knows renders as `@user`.
 *
 * A person's message is shown VERBATIM (no markdown), so this is the only
 * place its job ids, tickets and PR numbers can be made clickable — the
 * agents' replies get the same treatment through `ChatMarkdown`.
 */
function renderTextWithMentions(text: string, keyPrefix: string, mentions?: MentionResolver): React.ReactNode[] {
  if (!mentions) return linkChatEntities(text, keyPrefix);
  return splitMentions(text).flatMap((seg, i) => {
    if (seg.kind === 'text') return linkChatEntities(seg.text, `${keyPrefix}-${i}`);
    const isViewer = seg.userId === mentions.viewerId;
    const handle = mentions.nameFor(seg.userId) ?? 'user';
    return (
      <span
        key={`${keyPrefix}-m${i}`}
        data-testid={`mention-${seg.userId}`}
        className={`inline-block rounded px-1 font-medium ${
          isViewer ? 'bg-amber-500/25 text-amber-200' : 'bg-blue-500/15 text-blue-300'
        }`}
      >
        @{handle}
      </span>
    );
  });
}

function renderMessageContent(
  content: string,
  serverUrl: string | null,
  imageAlt = 'Uploaded image',
  mentions?: MentionResolver,
): React.ReactNode {
  if (!serverUrl) {
    const text = content.replace(/\[chat-(?:image|file):[^\]]+\]/g, '').trim();
    return text ? renderTextWithMentions(text, 'plain', mentions) : null;
  }
  const parts: React.ReactNode[] = [];
  // `[chat-image:ref]` renders inline; `[chat-file:ref]` is a download chip
  // named after the stored file (the upload kept the user's own name).
  const regex = /\[chat-(image|file):([^\]]+)\]/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    if (match.index > lastIndex) parts.push(...renderTextWithMentions(content.slice(lastIndex, match.index), `t${lastIndex}`, mentions));
    // Both fetch through the JS client: the upload route is behind the
    // session's auth, which a bare `src`/`href` cannot carry (see ChatImage).
    const fileRef = match[2];
    if (match[1] === 'image') {
      parts.push(<ChatImage key={`img-${match.index}`} fileRef={fileRef} alt={imageAlt} />);
    } else {
      const displayName = fileRef.split('/').pop()?.replace(/^file-\d+-[0-9a-f]+-/, '') ?? fileRef;
      parts.push(<ChatFileChip key={`file-${match.index}`} fileRef={fileRef} name={displayName} />);
    }
    lastIndex = regex.lastIndex;
  }
  if (lastIndex < content.length) {
    const remaining = content.slice(lastIndex).trim();
    if (remaining) parts.push(...renderTextWithMentions(remaining, `t${lastIndex}`, mentions));
  }
  return parts.length > 0 ? parts : null;
}

/**
 * Who a message's `agentChannelId` names: a channel agent (keyed by its
 * channel id) or one of the server's agent entities (keyed by the entity
 * id) — what draws the character avatar and the current name.
 */
export type AgentAuthorMap = Map<string, { name: string; character?: string | null }>;

/**
 * The server's agent entities as message authors. An agent's chat reply is
 * posted AS the agent (`agentChannelId` = the entity id), so every chat
 * panel needs these to draw its character and its CURRENT name — a renamed
 * agent reads as itself in old messages too.
 */
export function useAgentEntityAuthors(): AgentAuthorMap {
  const entities = useAgentEntityStore((s) => s.entities);
  return useMemo(() => {
    const map: AgentAuthorMap = new Map();
    for (const [id, entity] of entities) map.set(id, { name: entity.name, character: entity.character ?? null });
    return map;
  }, [entities]);
}

/**
 * An agent's reply in a room — the turn that answered the message, with
 * what it did (`AssistantChatMetadata`). It is what marks a message as a
 * reply: the author is an ordinary agent, so no user id can.
 */
function replyMetadata(msg: ChatChannelMessage): AssistantChatMetadata | undefined {
  return (msg.metadata as { assistant?: AssistantChatMetadata } | null | undefined)?.assistant;
}

/** An agent's reply in a room: markdown plus its action log. */
function AssistantChatMessage({ msg, meta }: { msg: ChatChannelMessage; meta: AssistantChatMetadata }) {
  // What the turn did, above what it said. The events are the ones the
  // room saw live when this viewer was there; otherwise fetched once — a
  // turn that left no trace (every reply from before traces existed)
  // simply shows its text.
  const trace = useTurnTrace(meta.turnId);
  return (
    <div data-testid="assistant-chat-message">
      {trace && trace.length > 0 && (
        <div className="mb-2 empty:hidden">
          <AgentTurnTrace events={trace} live={false} endsInReply />
        </div>
      )}
      <ChatMarkdown authored="model" components={chatProseComponents} className={`${CHAT_PROSE_TYPE} text-slate-200 break-words`}>
        {msg.content}
      </ChatMarkdown>
      {meta.actions && <AssistantActionChips actions={meta.actions} />}
    </div>
  );
}

function SingleMessage({ msg, serverUrl, canEdit, canDelete, onEdit, onDelete, mentions }: {
  msg: ChatChannelMessage; serverUrl: string | null;
  canEdit: boolean; canDelete: boolean;
  onEdit: (messageId: string, content: string) => void;
  onDelete: (messageId: string) => void;
  mentions?: MentionResolver;
}) {
  const { t } = useTranslation('channels');
  const [hovered, setHovered] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editContent, setEditContent] = useState(msg.content);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const editRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (editing && editRef.current) {
      editRef.current.focus();
      editRef.current.selectionStart = editRef.current.value.length;
    }
  }, [editing]);

  if (msg.deleted) {
    return (
      <div className="text-slate-500 text-sm italic py-0.5">{t('messageDeleted')}</div>
    );
  }

  if (editing) {
    return (
      <div className="py-1">
        <textarea ref={editRef} value={editContent} onChange={(e) => setEditContent(e.target.value)}
          className="w-full bg-slate-700 text-slate-200 text-sm rounded px-2 py-1.5 border border-slate-500 focus:border-blue-500 outline-none resize-none"
          rows={Math.min(editContent.split('\n').length + 1, 6)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              const trimmed = editContent.trim();
              if (trimmed && trimmed !== msg.content) onEdit(msg.id, trimmed);
              setEditing(false);
            }
            if (e.key === 'Escape') { setEditContent(msg.content); setEditing(false); }
          }} />
        <div className="flex items-center gap-2 mt-1 text-xs text-slate-400">
          <button className="text-slate-300 hover:underline" onClick={() => { setEditContent(msg.content); setEditing(false); }}>{t('escToCancel')}</button>
          <button className="text-blue-400 hover:underline" onClick={() => {
            const trimmed = editContent.trim();
            if (trimmed && trimmed !== msg.content) onEdit(msg.id, trimmed);
            setEditing(false);
          }}>{t('enterToSave')}</button>
        </div>
      </div>
    );
  }

  const reply = replyMetadata(msg);
  if (reply) {
    return <AssistantChatMessage msg={msg} meta={reply} />;
  }

  const rendered = renderMessageContent(msg.content, serverUrl, t('uploadedImage'), mentions);
  if (!rendered) return null;

  // A message that names the viewer gets a left accent so it stands out
  // while scrolling — the in-room half of the mention notification.
  const mentionsViewer = mentionsUser(msg.content, mentions?.viewerId);

  return (
    <div className="relative group/msg" onMouseEnter={() => setHovered(true)} onMouseLeave={() => { setHovered(false); setConfirmDelete(false); }}>
      <div
        data-mentions-viewer={mentionsViewer ? 'true' : undefined}
        className={`text-slate-300 text-sm leading-relaxed break-words whitespace-pre-wrap ${
          mentionsViewer ? '-ml-2 pl-1.5 border-l-2 border-amber-400/70 bg-amber-500/5 rounded-r' : ''
        }`}
      >
        {rendered}
        {msg.editedAt && (
          <span className="text-[10px] text-slate-500 ml-1" title={`Edited ${new Date(msg.editedAt).toLocaleString()}`}>{t('edited')}</span>
        )}
      </div>
      {hovered && (canEdit || canDelete) && (
        <div className="absolute -top-3 right-0 flex items-center gap-0.5 bg-slate-700 border border-slate-600 rounded shadow-lg px-1 py-0.5 z-10">
          {canEdit && (
            <button onClick={() => { setEditContent(msg.content); setEditing(true); }}
              className="p-1 text-slate-400 hover:text-slate-200 hover:bg-slate-600 rounded transition-colors" title={t('editMessage')}>
              <Pencil className="w-3.5 h-3.5" />
            </button>
          )}
          {canDelete && !confirmDelete && (
            <button onClick={() => setConfirmDelete(true)}
              className="p-1 text-slate-400 hover:text-red-400 hover:bg-slate-600 rounded transition-colors" title={t('deleteMessage')}>
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
          {canDelete && confirmDelete && (
            <button onClick={() => { onDelete(msg.id); setConfirmDelete(false); }}
              className="p-1 text-red-400 hover:text-red-300 hover:bg-red-900/30 rounded transition-colors" title={t('confirmDelete')}>
              <Check className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** A group's timestamp: the clock today, the date and clock otherwise. */
function formatGroupTime(time: Date): string {
  const now = new Date();
  const isOlderThanOneDay = time.toDateString() !== now.toDateString();
  return isOlderThanOneDay
    ? time.toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit', hour12: true }).toUpperCase()
    : time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/**
 * The frame of a message group — avatar column, header line, body — shared
 * by a group of messages and by an agent's turn in flight, so the pending
 * block reads as the group its reply will become.
 */
function GroupShell({ isFirst, isOwn, avatar, header, children }: {
  isFirst: boolean; isOwn: boolean; avatar: React.ReactNode; header: React.ReactNode; children: React.ReactNode;
}) {
  return (
    <div className={`flex gap-2 lg:gap-3 px-2 lg:px-4 py-1 hover:bg-slate-800/50 ${isFirst ? 'mt-4' : 'mt-3'} ${isOwn ? 'flex-row-reverse' : ''}`}>
      {avatar}
      <div className={`flex-1 min-w-0 ${isOwn ? 'text-right' : ''}`}>
        <div className={`flex items-baseline gap-2 ${isOwn ? 'justify-end' : ''}`}>
          {header}
        </div>
        {children}
      </div>
    </div>
  );
}

function AgentAvatar({ character }: { character?: string | null }) {
  return (
    <div className="w-9 h-9 shrink-0 mt-0.5">
      <AgentSprite status="idle" character={(character as any) || 'bot'} size={36} />
    </div>
  );
}

function AgentHeader({ name, timeStr, t }: { name: string; timeStr: string; t: (key: string) => string }) {
  return (
    <>
      <span className="font-medium text-sm text-purple-300">{name}</span>
      <span className="text-[10px] text-purple-400/60 font-medium uppercase">{t('bot')}</span>
      <span className="text-xs text-slate-500">{timeStr}</span>
    </>
  );
}

/** An agent's turn in flight, keyed by its `turnId`; `agentId` names its author. */
interface PendingTurn {
  turnId: string;
  agentId: string;
  /** When the first event of it reached this viewer — the group's clock. */
  startedAt: number;
}

/**
 * The turn an agent is working on right now, as the message group its reply
 * will become: the agent's sprite and name, and under them the trace so far,
 * live. Replaced by the reply the moment it arrives.
 */
function PendingTurnGroup({ turn, events, agentChannelMap, isFirst, t }: {
  turn: PendingTurn; events: AssistantTraceEvent[]; agentChannelMap: AgentAuthorMap; isFirst: boolean; t: (key: string) => string;
}) {
  const agentInfo = agentChannelMap.get(turn.agentId);
  return (
    <div data-testid="pending-turn-group" data-turn-id={turn.turnId}>
      <GroupShell
        isFirst={isFirst}
        isOwn={false}
        avatar={<AgentAvatar character={agentInfo?.character} />}
        header={<AgentHeader name={agentInfo?.name || t('bot')} timeStr={formatGroupTime(new Date(turn.startedAt))} t={t} />}
      >
        <AgentTurnTrace events={events} live />
      </GroupShell>
    </div>
  );
}

function MessageGroup({ messages, isFirst, isOwn, serverUrl, userNameMap, agentChannelMap, onUserContextMenu, currentUserId, isAdmin, onEdit, onDelete, t, mentions }: {
  messages: ChatChannelMessage[]; isFirst: boolean; isOwn: boolean; serverUrl: string | null;
  userNameMap: Map<string, string>; agentChannelMap?: AgentAuthorMap;
  onUserContextMenu?: (e: React.MouseEvent, userId: string, userName: string) => void;
  currentUserId?: string | null; isAdmin?: boolean;
  onEdit: (messageId: string, content: string) => void;
  onDelete: (messageId: string) => void;
  t: (key: string) => string;
  mentions?: MentionResolver;
}) {
  const first = messages[0];
  const isOperator = first.userId === 'operator';
  // An agent's reply and a channel agent's message are both the agent's:
  // its character avatar and current name, from the author map.
  const isAgent = !!(first as any).agentChannelId;
  const agentInfo = isAgent && agentChannelMap ? agentChannelMap.get((first as any).agentChannelId) : null;
  const displayName = agentInfo?.name || userNameMap.get(first.userId) || first.userName;
  const timeStr = formatGroupTime(new Date(first.createdAt));
  const avatarColor = getUserColor(first.userId);

  // Operator messages render as compact log lines
  if (isOperator) {
    return (
      <div className="px-2 lg:px-4 py-0.5 mt-1">
        <div className="flex items-baseline gap-2 text-xs">
          <span className="font-medium text-slate-400">{t('operator')}</span>
          <span className="text-slate-500 whitespace-pre-wrap">{messages[0].content}</span>
        </div>
        {messages.slice(1).map((msg) => (
          <div key={msg.id} className="flex items-baseline gap-2 text-xs ml-[calc(0.5rem+3.5ch)]">
            <span className="text-slate-500 whitespace-pre-wrap">{msg.content}</span>
          </div>
        ))}
      </div>
    );
  }

  return (
    <GroupShell
      isFirst={isFirst}
      isOwn={isOwn}
      avatar={isAgent ? (
        <AgentAvatar character={agentInfo?.character} />
      ) : (
        // `no-select`: this sits in selectable chat, so it opts out for a phone's
        // long press to open the user menu instead of selecting (isSelectableText).
        <div className={`no-select w-9 h-9 rounded-full ${avatarColor} flex items-center justify-center shrink-0 mt-0.5 cursor-pointer`}
          onContextMenu={(e) => { if (onUserContextMenu) { e.preventDefault(); onUserContextMenu(e, first.userId, displayName); } }}>
          <span className="text-white text-sm font-medium">{displayName.charAt(0).toUpperCase()}</span>
        </div>
      )}
      header={isAgent ? (
        <AgentHeader name={displayName} timeStr={timeStr} t={t} />
      ) : (
        <>
          <span className="no-select font-medium text-sm text-white cursor-pointer hover:underline"
            onContextMenu={(e) => { if (onUserContextMenu) { e.preventDefault(); onUserContextMenu(e, first.userId, displayName); } }}>
            {displayName}
          </span>
          <span className="text-xs text-slate-500">{timeStr}</span>
        </>
      )}
    >
      {messages.map((msg) => {
        const isMsgOwner = currentUserId === msg.userId && !isAgent;
        const canEdit = isMsgOwner && !msg.deleted;
        const canDelete = (isMsgOwner || !!isAdmin) && !msg.deleted;
        return (
          <SingleMessage key={msg.id} msg={msg} serverUrl={serverUrl}
            canEdit={canEdit} canDelete={canDelete} onEdit={onEdit} onDelete={onDelete} mentions={mentions} />
        );
      })}
    </GroupShell>
  );
}

// Multi-user chat panel (messages + input only, no member sidebar — that's handled by ChatWithMembers in ModalityServer)
export const ChatPanel: React.FC<{
  channelId: string;
  channelName: string;
  /** Channel agents that may post here (keyed by channel id); the server's agent entities are always known. */
  agentChannelMap?: AgentAuthorMap;
  /**
   * Focus the composer on mount. The chat dock passes `true` when it opens
   * on a room; the in-page hosts (agent + preview channels) keep the older
   * rule of focusing when the channel is the channel layer's selection.
   */
  autoFocus?: boolean;
  /**
   * A number the host bumps to ask for the cursor BACK in the composer while
   * the panel stays mounted — what the chat dock's Ctrl+Shift+L press does.
   * Mounting is not a request: the value at mount is only the baseline, and
   * `autoFocus` owns the first focus.
   */
  focusSignal?: number;
  /** The chat dock's narrow column: tighter paddings, smaller avatars. */
  compact?: boolean;
  /**
   * A control shown INSIDE the composer's box, under the text. The chat dock
   * puts its coder sign-in here. Every other host passes nothing and the box
   * is unchanged.
   */
  coderSignIn?: React.ReactNode;
  /**
   * The coder whose speech engine the composer's dictation tries first — the
   * chat dock passes its agent's, when that agent runs on one.
   */
  dictationEngine?: CoderEngineKind;
}> = ({ channelId, channelName, agentChannelMap, autoFocus, focusSignal, compact, coderSignIn, dictationEngine }) => {
  const { t } = useTranslation('channels');
  /** The project this room belongs to — what a `#123` in it resolves against. */
  const roomProjectId = useChannelStore((s) => s.channels.get(channelId)?.projectId ?? null);
  // Every panel — a channel's, the dock's — draws an agent's reply as the
  // agent, so the entity authors are merged in here rather than plumbed by
  // each host; a host's channel agents overlay them (different key spaces).
  const entityAuthors = useAgentEntityAuthors();
  const authors = useMemo<AgentAuthorMap>(() => {
    if (!agentChannelMap || agentChannelMap.size === 0) return entityAuthors;
    return new Map([...entityAuthors, ...agentChannelMap]);
  }, [entityAuthors, agentChannelMap]);
  // The unsent text and files are the room's draft, not this mount's: closing
  // the chat dock or leaving the channel unmounts the panel, and they are
  // there again when the room is reopened. No server yet, no key (useDraft).
  const draftServerId = useConnectionStore((s) => s.serverId);
  const draftKey = draftServerId ? `${draftServerId}:room:${channelId}` : null;
  const [input, setInput] = useComposerDraft(draftKey);
  // The mention picker: the `@query` the caret is in (null = closed) and
  // which candidate is highlighted.
  const [mentionQuery, setMentionQuery] = useState<MentionQuery | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const files = useChatAttachments(draftKey);
  const [contextMenu, setContextMenu] = useState<ContextMenuTarget | null>(null);
  const canShowContextMenu = useCanShowContextMenu();
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const chatInputRef = useRef<HTMLTextAreaElement>(null);
  const shouldAutoScroll = useRef(true);
  // The text changes without a keystroke (dictation, a picked mention, a
  // send clearing it), so the height follows the value, not input events.
  useAutoGrowTextarea(chatInputRef, input);
  const dictation = useFieldDictation({ value: input, onChange: setInput, fieldRef: chatInputRef, engine: dictationEngine });
  const editDraft = dictation.edit;
  const fileInputId = useMemo(() => `chat-file-${Math.random().toString(36).slice(2)}`, []);

  const selectedChannelId = useChannelStore((s) => s.selectedChannelId);
  useEffect(() => {
    if (autoFocus || selectedChannelId === channelId) {
      // Small delay to ensure the container is visible (display: contents) before focusing
      requestAnimationFrame(() => chatInputRef.current?.focus());
    }
  }, [selectedChannelId, channelId, autoFocus]);

  // The host asking for the cursor back (Ctrl+Shift+L on an open chat dock).
  // Only a CHANGE is a request — a panel that mounts with a signal already set
  // must not steal focus from the page it mounted into.
  const lastFocusSignal = useRef(focusSignal);
  useEffect(() => {
    if (focusSignal === undefined || focusSignal === lastFocusSignal.current) return;
    lastFocusSignal.current = focusSignal;
    requestAnimationFrame(() => chatInputRef.current?.focus());
  }, [focusSignal]);

  const currentUser = useAuthStore((s) => s.user);
  const serverUrl = useConnectionStore((s) => s.serverUrl);
  const wsUserId = useConnectionStore((s) => s.wsUserId);

  const isAdmin = useIsAdmin();
  const messages = useChatMessages(channelId);
  const hasMore = useHasMoreHistory(channelId);
  const isLoading = useIsLoadingHistory(channelId);
  const loadMoreHistory = useChannelStore((s) => s.loadChatHistory);
  const sendMessage = useChannelStore((s) => s.sendChatMessage);
  const editMessage = useChannelStore((s) => s.editChatMessage);
  const deleteMessage = useChannelStore((s) => s.deleteChatMessage);

  const handleEditMessage = useCallback((messageId: string, content: string) => {
    editMessage(messageId, content);
  }, [editMessage]);

  const handleDeleteMessage = useCallback((messageId: string) => {
    deleteMessage(messageId);
  }, [deleteMessage]);

  // Load initial chat history when channel changes and no messages are cached
  useEffect(() => {
    if (channelId && messages.length === 0) {
      loadMoreHistory(channelId);
    }
  }, [channelId]); // eslint-disable-line react-hooks/exhaustive-deps
  const rawUsers = usePresenceStore((s) => s.users);
  const onlineUsers = Array.isArray(rawUsers) ? rawUsers : [];

  // Server members for name resolution
  const wsId = useConnectionStore((s) => s.serverId);
  const [serverMembers, setServerMembers] = useState<Array<{ user: { id: string; email: string | null; username: string | null; name: string | null; avatarUrl: string | null }; role: string }>>([]);

  useEffect(() => {
    if (!wsId) return;
    let cancelled = false;
    window.server?.cloud?.getServerMembers(wsId).then((result: any) => {
      if (cancelled) return;
      if (result?.success && result.members) {
        const seen = new Set<string>();
        const dedupedMembers: typeof result.members = [];
        for (const m of result.members) {
          if (!seen.has(m.user.id)) { seen.add(m.user.id); dedupedMembers.push(m); }
        }
        setServerMembers(dedupedMembers.map((m: any) => ({
          user: { id: m.user.id, email: m.user.email || null, username: m.user.username || null, name: m.user.name || null, avatarUrl: m.user.avatarUrl || null },
          role: m.role,
        })));
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [wsId]);

  const userNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const u of onlineUsers) map.set(u.userId, u.name);
    for (const m of serverMembers) { const n = m.user.username || m.user.name; if (n) map.set(m.user.id, n); }
    return map;
  }, [serverMembers, onlineUsers]);

  // Who can be @mentioned, and how a mention token renders: the same server
  // member directory, so a pill always shows the member's current handle.
  const mentionables = useMemo<MentionableMember[]>(
    () => serverMembers.map((m) => ({ id: m.user.id, username: m.user.username, name: m.user.name, avatarUrl: m.user.avatarUrl })),
    [serverMembers],
  );
  const viewerId = wsUserId || currentUser?.id;
  const mentionResolver = useMemo<MentionResolver>(() => ({
    nameFor: (userId) => userNameMap.get(userId),
    viewerId,
  }), [userNameMap, viewerId]);
  const mentionCandidates = useMemo(
    () => (mentionQuery ? filterMentionCandidates(mentionables, mentionQuery.query) : []),
    [mentionables, mentionQuery],
  );
  const pickMention = useCallback((member: MentionableMember) => {
    if (!mentionQuery) return;
    const next = applyMentionPick(input, mentionQuery, member);
    editDraft(next.value);
    setMentionQuery(null);
    requestAnimationFrame(() => {
      const el = chatInputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.caret, next.caret);
    });
  }, [input, mentionQuery, editDraft]);
  /** Re-read the `@query` under the caret after any edit or caret move. */
  const syncMentionQuery = useCallback((el: HTMLTextAreaElement) => {
    const next = mentionQueryAt(el.value, el.selectionStart ?? el.value.length);
    setMentionQuery((prev) => {
      if (!next) return null;
      if (prev && prev.query === next.query && prev.start === next.start) return prev;
      return next;
    });
    if (!next) setMentionIndex(0);
  }, []);
  useEffect(() => { setMentionIndex(0); }, [mentionQuery?.query]);

  const typingAgentIds = useTypingAgents(channelId);

  // The turn an agent is working on in this room, shown live under the last
  // message. Events go to the per-turn store (deduped by seq); the block is
  // keyed by turnId, so a new turn replaces the old, and it goes when the
  // turn ends — `trace_end`, or the reply carrying its turnId, whichever
  // this socket sees first.
  const [pendingTurn, setPendingTurn] = useState<PendingTurn | null>(null);
  useEffect(() => {
    setPendingTurn(null);
    const assistant = window.server?.assistant;
    if (!assistant?.onTrace) return;
    const offTrace = assistant.onTrace((data: { channelId: string; turnId: string; agentId: string; seq: number; event: AssistantTraceEvent }) => {
      if (data.channelId !== channelId) return;
      appendTraceEvent(data.turnId, data.seq, data.event);
      setPendingTurn((current) => (current?.turnId === data.turnId ? current : { turnId: data.turnId, agentId: data.agentId, startedAt: Date.now() }));
    });
    const offEnd = assistant.onTraceEnd?.((data: { channelId: string; turnId: string }) => {
      if (data.channelId !== channelId) return;
      setPendingTurn((current) => (current?.turnId === data.turnId ? null : current));
    });
    return () => { offTrace(); offEnd?.(); };
  }, [channelId]);
  useEffect(() => {
    if (!pendingTurn) return;
    if (messages.some((msg) => replyMetadata(msg)?.turnId === pendingTurn.turnId)) setPendingTurn(null);
  }, [messages, pendingTurn]);
  const pendingEvents = useTurnTrace(pendingTurn?.turnId ?? null);

  const messageGroups = useMemo(() => {
    const groups: ChatChannelMessage[][] = [];
    let currentGroup: ChatChannelMessage[] = [];
    for (const msg of messages) {
      if (currentGroup.length === 0) {
        currentGroup = [msg];
      } else {
        const prev = currentGroup[currentGroup.length - 1];
        const timeDiff = new Date(msg.createdAt).getTime() - new Date(prev.createdAt).getTime();
        const sameAuthor = (msg as any).agentChannelId
          ? (msg as any).agentChannelId === (prev as any).agentChannelId
          : msg.userId === prev.userId && !(prev as any).agentChannelId;
        if (sameAuthor && timeDiff < 5 * 60 * 1000) {
          currentGroup.push(msg);
        } else {
          groups.push(currentGroup);
          currentGroup = [msg];
        }
      }
    }
    if (currentGroup.length > 0) groups.push(currentGroup);
    return groups;
  }, [messages]);

  useLayoutEffect(() => {
    if (!messagesContainerRef.current || !shouldAutoScroll.current) return;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (messagesContainerRef.current) {
          messagesContainerRef.current.scrollTop = messagesContainerRef.current.scrollHeight;
        }
      });
    });
  }, [messages.length, pendingEvents?.length]);

  const handleScroll = useCallback(() => {
    const container = messagesContainerRef.current;
    if (!container) return;
    const nearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 100;
    shouldAutoScroll.current = nearBottom;
    if (container.scrollTop < 100 && hasMore && !isLoading) loadMoreHistory(channelId);
  }, [channelId, hasMore, isLoading, loadMoreHistory]);

  // Someone speaking into the composer is words on their way, like typed ones.
  const canSend = (input.trim().length > 0 || files.attachments.length > 0 || dictation.listening) && !files.isUploading && !files.isLoadingAttachments;

  const handleSend = async () => {
    if (!canSend) return;
    // Mid-dictation, Send is Stop then Send: the words still in flight land
    // first, and the whole of what was said goes.
    const spoken = await dictation.finish();
    // A Send pressed while the last words land: the first press sends.
    if (spoken === null) return;
    const trimmed = spoken.trim();
    if (!trimmed && files.attachments.length === 0) return;

    // Typed `@username`s become `<@id>` tokens — what the server notifies
    // from and what every viewer renders as a pill.
    let content = encodeMentions(trimmed, mentionables);
    if (files.attachments.length > 0) {
      let markers: string[];
      try {
        markers = await files.uploadAll(channelId);
      } catch (err) {
        // Never send a message stripped of the files it was about, and never
        // drop what was typed. Keep everything (the hook says what failed),
        // let them retry.
        console.error('[ChatPanel] Attachment upload failed:', err);
        return;
      }
      content = content ? `${content}\n${markers.join('\n')}` : markers.join('\n');
    }
    if (!content) return;
    // What the sender is looking at travels with the message: an agent chat
    // (and any `/agent` here) resolves "this job", "this project" from it.
    // Read now, not at render — the page may have changed since.
    sendMessage(channelId, content, currentViewingContext());
    setInput('');
    setMentionQuery(null);
    files.clear();
    files.dismissNotices();
    shouldAutoScroll.current = true;
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // While the mention picker is open the arrow keys, Enter and Tab belong
    // to it; Escape closes it and nothing else.
    if (mentionQuery && mentionCandidates.length > 0) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setMentionIndex((i) => (i + 1) % mentionCandidates.length); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); setMentionIndex((i) => (i - 1 + mentionCandidates.length) % mentionCandidates.length); return; }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pickMention(mentionCandidates[mentionIndex] ?? mentionCandidates[0]); return; }
      if (e.key === 'Escape') { e.preventDefault(); setMentionQuery(null); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSend(); }
  };

  const handleInputChange = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    editDraft(e.target.value);
    syncMentionQuery(e.target);
  }, [syncMentionQuery, editDraft]);

  const handleUserContextMenu = useCallback((e: React.MouseEvent, userId: string, userName: string) => {
    // Find this user's role from serverMembers
    const member = serverMembers.find((m) => m.user.id === userId);
    const memberRole = member?.role || 'guest';
    if (!canShowContextMenu(userId, memberRole, serverMembers)) return;
    setContextMenu({ x: e.clientX, y: e.clientY, userId, userName, memberRole });
  }, [serverMembers, canShowContextMenu]);

  // The composer's controls, placed by whichever layout is up (see the box
  // below): the attach button, dictation and send.
  const attachButton = (
    <button onClick={() => document.getElementById(fileInputId)?.click()}
      className="shrink-0 self-end p-2.5 lg:p-2 text-slate-400 hover:text-slate-200 hover:bg-slate-700 rounded-lg transition-colors" title={t('attachFile')}>
      <Paperclip className="w-5 h-5 lg:w-4 lg:h-4" />
    </button>
  );
  const dictateButton = <DictateButton dictation={dictation} fieldRef={chatInputRef} className="self-end mb-1.5 lg:mb-1" />;
  const sendButton = (
    <button onClick={handleSend} disabled={!canSend}
      className="shrink-0 self-end p-2.5 lg:p-2 text-blue-500 hover:text-blue-400 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
      aria-label={t('sendMessage')} title={t('sendMessage')}>
      {/* Spins from the press while the dictation's last words land. */}
      {dictation.finishing
        ? <Loader2 className="w-6 h-6 lg:w-5 lg:h-5 animate-spin" />
        : <ArrowUpCircle className="w-6 h-6 lg:w-5 lg:h-5" />}
    </button>
  );

  return (
    // A room belongs to a project, and that project's repo is what a bare
    // `#123` in it means. Ids carry their own project; a PR number does not.
    <ChatEntityProjectScope projectId={roomProjectId}>
    <div className="h-full flex flex-col min-w-0">
      {/* Drop target — the message list AND the composer, so a drop anywhere in
          the channel lands rather than only on the tiny input strip. */}
      <div
        data-testid="chat-dropzone"
        className="relative flex-1 flex flex-col min-h-0"
        {...files.dropHandlers}
      >
      {/* Messages */}
      <div ref={messagesContainerRef} onScroll={handleScroll} className="flex-1 overflow-y-auto selectable-content">
        {isLoading && (
          <div className="flex justify-center py-3">
            <div className="w-5 h-5 border-2 border-slate-600 border-t-slate-300 rounded-full animate-spin" />
          </div>
        )}
        {messageGroups.length === 0 && !isLoading && (
          <div className="flex flex-col items-center justify-center h-full text-slate-500">
            <Hash className="w-12 h-12 mb-3 opacity-30" />
            <p className="text-lg font-medium">{t('welcomeTo', { name: channelName })}</p>
            <p className="text-sm mt-1">{t('emptyStateText')}</p>
          </div>
        )}
        {messageGroups.map((group, i) => (
          <MessageGroup key={group[0].id} messages={group} isFirst={i === 0}
            isOwn={(wsUserId || currentUser?.id) === group[0].userId && !(group[0] as any).agentChannelId}
            serverUrl={serverUrl} userNameMap={userNameMap} agentChannelMap={authors}
            onUserContextMenu={handleUserContextMenu}
            currentUserId={wsUserId || currentUser?.id} isAdmin={isAdmin}
            onEdit={handleEditMessage} onDelete={handleDeleteMessage} t={t} mentions={mentionResolver} />
        ))}
        {pendingTurn && pendingEvents && pendingEvents.length > 0 && (
          <PendingTurnGroup turn={pendingTurn} events={pendingEvents} agentChannelMap={authors} isFirst={messageGroups.length === 0} t={t} />
        )}
        {typingAgentIds.size > 0 && (
          <div className="px-2 lg:px-4 py-1">
            <span className="text-xs text-purple-400 italic">
              {typingAgentIds.size === 1
                ? t('isTyping', { names: Array.from(typingAgentIds.values()).join(', ') })
                : t('areTyping', { names: Array.from(typingAgentIds.values()).join(', ') })}
            </span>
          </div>
        )}
        <div ref={messagesEndRef} />
      </div>

      {/* Input */}
      <div className={`${compact ? 'px-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))]' : 'px-2 lg:px-4 pb-[calc(0.5rem+env(safe-area-inset-bottom))] lg:pb-4'} pt-2 shrink-0`}>
        <AttachmentTray
          attachments={files.attachments}
          rejections={files.rejections}
          uploadError={files.uploadError}
          onRemove={files.removeAttachment}
          onDismissNotices={files.dismissNotices}
        />
        <div className="relative">
          {mentionQuery && (
            <MentionPicker
              candidates={mentionCandidates}
              activeIndex={mentionIndex}
              onPick={pickMention}
              onHover={setMentionIndex}
            />
          )}
          <div data-testid="composer-box" className="rounded-xl border-2 border-slate-600 bg-slate-800 focus-within:border-blue-500 transition-colors"
            onClick={(e) => { const target = e.target as HTMLElement; if (!target.closest('button') && !target.closest('input')) chatInputRef.current?.focus(); }}>
            <input type="file" id={fileInputId} multiple accept={ACCEPT_ATTRIBUTE} onChange={files.onFileSelect} className="hidden" />
            {/* With a picker (the chat dock) the box is text over ONE tool
                row — attach + agent, send at its right; without one the
                older single row stands, unchanged for every channel view. */}
            <div className={coderSignIn ? '' : 'flex items-end gap-1'}>
              {!coderSignIn && attachButton}
              <textarea ref={chatInputRef} value={input} onChange={handleInputChange}
                onKeyDown={handleKeyDown} onPaste={files.onPaste} autoFocus
                onKeyUp={(e) => { if (e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End') syncMentionQuery(e.currentTarget); }}
                onClick={(e) => syncMentionQuery(e.currentTarget)}
                onBlur={() => setMentionQuery(null)}
                aria-autocomplete="list" aria-expanded={!!mentionQuery && mentionCandidates.length > 0}
                onFocus={() => setTimeout(() => chatInputRef.current?.scrollIntoView({ block: 'end', behavior: 'smooth' }), 300)}
                placeholder={files.attachments.length === 0
                  ? t('messagePlaceholder', { name: channelName })
                  : files.attachments.length === 1 ? t('addMessageAboutAttachment') : t('addMessageAboutAttachments')}
                rows={3} className={`${coderSignIn ? 'w-full px-2.5 pt-2' : 'flex-1 py-2'} min-w-0 resize-none bg-transparent text-sm text-slate-100 placeholder-slate-400`}
                style={{ minHeight: '72px', maxHeight: '200px', outline: 'none', border: 'none', boxShadow: 'none' }} />
              {!coderSignIn && dictateButton}
              {!coderSignIn && sendButton}
            </div>
            {coderSignIn && (
              <div className="flex items-center gap-1 px-1 pb-1">
                {attachButton}
                <div className="min-w-0 flex-1">{coderSignIn}</div>
                {dictateButton}
                {sendButton}
              </div>
            )}
          </div>
        </div>
        <DictationError dictation={dictation} />
      </div>

      {/* Drop affordance. pointer-events-none is load-bearing: an overlay that
          accepts pointer events eats the dragleave and the drop itself. */}
      {files.isDraggingFiles && <DropAffordance />}
      </div>

      {/* User context menu */}
      {contextMenu && (
        <UserContextMenu
          target={contextMenu}
          onClose={() => setContextMenu(null)}
          serverMembers={serverMembers}
        />
      )}
    </div>
    </ChatEntityProjectScope>
  );
};

// ============================================================================
// ChannelView (unified)
// ============================================================================

interface ChannelViewProps {
  channel: Channel;
  hideHeader?: boolean;
  jobId?: string;
  tabBarRight?: React.ReactNode;
}

export const ChannelView: React.FC<ChannelViewProps> = ({ channel, hideHeader, jobId, tabBarRight }) => {
  const { t } = useTranslation('channels');
  const isMobile = useIsMobile();
  const isAdmin = useIsAdmin();
  const setCurrentPage = useAppStore((state) => state.setCurrentPage);

  // Channel capabilities (treat legacy 'terminal' channels as agent channels)
  const hasAgent = channel.enabledFeatures.includes('agent') || channel.enabledFeatures.includes('terminal');
  const hasPreview = channel.enabledFeatures.includes('preview') || !!channel.previewUrl;
  const agentRuntime = channel.agentRuntime;
  const agentConfig = channel.agentConfig;
  const status = agentRuntime?.status;
  const currentNode = agentRuntime?.currentNode;
  const currentNodeType = agentRuntime?.currentNodeType;
  const isOpenClaw = agentConfig?.runtime === 'openclaw';

  // Inline editing state for name
  const [isEditingName, setIsEditingName] = useState(false);
  const [editedName, setEditedName] = useState('');
  const nameInputRef = useRef<HTMLInputElement>(null);
  const updateChannel = useChannelStore((state) => state.updateChannel);
  const updateAgent = useAgentStore((state) => state.updateAgent);

  const handleNameDoubleClick = useCallback(() => {
    if (!isAdmin) return;
    setEditedName(channel.name);
    setIsEditingName(true);
  }, [channel.name, isAdmin]);

  const handleNameSave = useCallback(async () => {
    if (!editedName.trim()) { setIsEditingName(false); return; }
    await updateChannel(channel.id, { name: editedName.trim() });
    if (hasAgent) updateAgent(channel.id, { name: editedName.trim() });
    setIsEditingName(false);
  }, [channel.id, editedName, updateChannel, updateAgent, hasAgent]);

  const handleNameKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Enter') handleNameSave();
    else if (e.key === 'Escape') setIsEditingName(false);
  }, [handleNameSave]);

  useEffect(() => {
    if (isEditingName && nameInputRef.current) {
      nameInputRef.current.focus();
      nameInputRef.current.select();
    }
  }, [isEditingName]);

  // Channel icon
  const ChannelIcon = () => {
    if (hasAgent) {
      return <span className="mr-2"><AgentSprite status={status || 'idle'} character={agentConfig?.character || 'bot'} size={isMobile ? 24 : 32} /></span>;
    }
    if (channel.isPrivate) {
      return <Lock className="w-5 h-5 text-amber-400 mr-2" />;
    }
    return <Hash className="w-5 h-5 text-slate-400 mr-2" />;
  };

  // Build agent channel map for group chat (all agents on server, shown when 'agents' feature enabled)
  const hasAgentsFeature = channel.enabledFeatures.includes('agents');
  // Only subscribe to channels store when we actually need agent data (avoids re-renders from agent ticks)
  const allChannels = useChannelStore((s) => hasAgentsFeature ? s.channels : null);
  const channelAgentsList = useChannelStore((s) => hasAgentsFeature ? (s.channelAgents.get(channel.id) || []) : []);

  const EMPTY_AGENT_MAP = useMemo((): AgentAuthorMap => new Map(), []);
  const agentChannelMap = useMemo(() => {
    if (!hasAgentsFeature || !allChannels) return EMPTY_AGENT_MAP;
    const map: AgentAuthorMap = new Map();
    for (const [id, ch] of allChannels) {
      if (ch.enabledFeatures.includes('agent') && id !== channel.id) {
        map.set(id, { name: ch.name, character: ch.agentConfig?.character as string | null });
      }
    }
    // Overlay with channelAgentsList data (more reliably has agentConfig)
    for (const ch of channelAgentsList) {
      const existing = map.get(ch.id);
      if (!existing || !existing.character) {
        map.set(ch.id, { name: ch.name, character: ch.agentConfig?.character as string | null });
      }
    }
    return map;
  }, [hasAgentsFeature, allChannels, channel.id, channelAgentsList, EMPTY_AGENT_MAP]);

  // For non-agent channels, provide the multi-user ChatPanel as the chat content
  const chatPanelNode = useMemo(() => !hasAgent ? (
    <ChatPanel channelId={channel.id} channelName={channel.name} agentChannelMap={agentChannelMap} />
  ) : undefined, [hasAgent, channel.id, channel.name, agentChannelMap]);

  // Preview panel — available as a tool tab via [+] button
  // Memoize to prevent iframe remounting on unrelated channel updates (e.g. agent status ticks)
  const previewPanelNode = useMemo(() => hasPreview ? (
    <PreviewPanel previewUrl={channel.previewUrl} />
  ) : undefined, [hasPreview, channel.previewUrl]);

  return (
    <div className="absolute inset-0 flex flex-col min-w-0 overflow-hidden">
      {/* Header */}
      {!hideHeader && <div className="h-12 border-b border-slate-700 flex items-center px-2 lg:px-4 pr-28 lg:pr-40 shrink-0 min-w-0 overflow-hidden">
        <ChannelIcon />

        {isEditingName && isAdmin ? (
          <input ref={nameInputRef} type="text" value={editedName}
            onChange={(e) => setEditedName(e.target.value)} onBlur={handleNameSave} onKeyDown={handleNameKeyDown}
            className="text-sm font-semibold text-white bg-slate-700 border border-slate-600 rounded px-1.5 py-0.5 outline-none focus:border-blue-500 w-40" />
        ) : (
          <span className={`font-semibold text-white truncate${isAdmin ? ' cursor-pointer hover:text-blue-300' : ''}`}
            onDoubleClick={isAdmin ? handleNameDoubleClick : undefined} title={isAdmin ? t('editNameHint') : undefined}>
            {channel.name}
          </span>
        )}

        {isAdmin && (
          <button onClick={() => setCurrentPage('channel-settings')}
            className="p-1.5 hover:bg-slate-700 rounded transition-colors ml-1" title={t('channelSettings')}>
            <Settings className="w-4 h-4 text-slate-400" />
          </button>
        )}

        {/* Status badge + summary next to agent name, or channel description for non-agent channels */}
        {hasAgent && status && status !== 'idle' ? (
          <>
            <div className="w-px h-5 bg-slate-700 mx-2 lg:mx-3 shrink-0" />
            <span className={`px-1.5 py-0.5 rounded text-xs shrink-0 ${
              status === 'working' ? 'bg-green-500/20 text-green-400'
              : status === 'needs_help' ? 'bg-amber-500/20 text-amber-400 animate-pulse'
              : status === 'completed' ? 'bg-blue-500/20 text-blue-400'
              : 'bg-slate-500/20 text-slate-400'
            }`}>{status === 'completed' ? t('statusDone') : status === 'needs_help' ? t('statusNeedsHelp') : status}</span>
            {agentRuntime?.statusSummary && (
              <span className="hidden sm:inline text-xs text-slate-400 truncate ml-2" title={agentRuntime.statusSummary}>{agentRuntime.statusSummary}</span>
            )}
          </>
        ) : channel.description ? (
          <>
            <div className="hidden sm:block w-px h-5 bg-slate-700 mx-3" />
            <span className="hidden sm:inline text-sm text-slate-400 truncate">{channel.description}</span>
          </>
        ) : null}

        <div className="flex-1" />

        {hasAgent && !isMobile && isOpenClaw && (
          <div className="flex items-center gap-1.5 px-2 py-0.5 rounded bg-violet-500/20 text-violet-400 text-xs mr-2">
            <Cpu className="w-3 h-3" />
            <span>OpenClaw</span>
          </div>
        )}

      </div>}

      {/* Tab bar + content — unified for all channel types */}
      <div className="flex-1 min-h-0 min-w-0 overflow-hidden">
        {isOpenClaw ? (
          <OpenClawPanel agentId={channel.id} />
        ) : (
          <ModalityServer
            agentId={channel.id}
            jobId={jobId}
            channel={channel}
            chatPanel={chatPanelNode}
            previewPanel={previewPanelNode}
            tabBarRight={tabBarRight}
          />
        )}
      </div>
    </div>
  );
};

export default ChannelView;
