import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowUp,
  GripVertical,
  Pin,
  Archive,
  Globe,
  Lock,
  MessageCircle,
  Play,
  RefreshCw,
  ChevronRight,
  ArrowRightLeft,
  ListTodo,
  Send,
  Trash2,
  FileText,
} from 'lucide-react';
import type { Todo } from '@runhq/server-protocol';
import { isTerminalStatus, isDeployedStatus } from '@runhq/server-protocol';
import { ticketSource, useChannelStore, useProjectStore, type TicketAgent, type TicketStageInfo } from '@runhq/ui';
import { useTodoStore } from '../stores/todoStore';
import { buildTodoStatusOptions, StatusOptionRow, STATUS_MENU_CLASS, type DeployEnvLite } from './TodoView.constants';
import { formatTime, formatCommentCount } from './TodoView.helpers';
import { Avatar, GuestAvatar } from './Avatar';
import { AgentPill, SourceGlyph, StageChip, StageIcon, stageLabel } from './tickets/ticketPresentation';
import { useTaskJobToOpen } from '../hooks/useTaskJobToOpen';

// Stable empty reference so the project-store selector never returns a fresh
// array (which would re-render every tick).
const EMPTY_ENVIRONMENTS: DeployEnvLite[] = [];

/**
 * One ticket in the Tickets list: where it stands (the stage icon), what it
 * is, and — at the right edge, always in the same place — whether an agent is
 * on it. "No agent" is said only where one is wanted (waiting, or stopped):
 * finished work has no agent and needs none. The line under it says who filed it, and the stage in words when the
 * list is not already grouped by stage.
 */
export const TodoItem: React.FC<{
  todo: Todo;
  /** Where it stands ({@link ticketStage}), decided once by the list for grouping and passed down. */
  stage: TicketStageInfo;
  /** Whether an agent is on it ({@link ticketAgent}). */
  agent: TicketAgent;
  /** Say the stage on the row: off when the group heading already says it. */
  showStage?: boolean;
  isAdmin: boolean;
  isOwner: boolean;
  activityCount?: number;
  commentCount?: number;
  creatorDisplayName?: string;
  creatorAvatarUrl?: string | null;
  creatorIsMember?: boolean;
  currentUserId?: string;
  onUpvote: () => void;
  /** Open the task itself. A click on a row whose job can be opened opens the job instead (see useTaskJobToOpen). */
  onClick: () => void;
  onAssign: () => void;
  onDelete: () => void;
  onArchive: () => void;
  onStatusChange?: (status: string) => void;
  onMove?: (targetChannelId: string) => void;
  otherTodoChannels?: { id: string; name: string; projectName?: string }[];
  onSelectJob?: (jobId: string) => void;
  isSelected?: boolean;
  canDrag?: boolean;
  isDragging?: boolean;
  isDragOver?: boolean;
  onDragStart?: () => void;
  onDragOver?: () => void;
  onDragEnd?: () => void;
  onDragCancel?: () => void;
  /** Which timestamp the row should surface — pairs with the active sort mode
   *  so the user can verify the order they asked for. */
  timestampMode?: 'created' | 'updated';
  /** When set, render a small channel chip in the meta line (Todo-tab "All" view). */
  channelName?: string;
  /** Click handler for the channel chip — receives this todo's channelId. */
  onChannelClick?: (channelId: string) => void;
}> = ({ todo, stage, agent, showStage = true, isAdmin, isOwner, activityCount, commentCount, creatorDisplayName, creatorAvatarUrl, creatorIsMember, currentUserId, onUpvote, onClick, onAssign, onDelete, onArchive, onStatusChange, onMove, otherTodoChannels, onSelectJob, isSelected, canDrag, isDragging, isDragOver, onDragStart, onDragOver, onDragEnd, onDragCancel, timestampMode = 'created', channelName, onChannelClick }) => {
  const [showMoveSubmenu, setShowMoveSubmenu] = useState(false);
  const [showStatusSubmenu, setShowStatusSubmenu] = useState(false);
  // Deploy environments for this todo's project drive the per-env "Deployed →
  // <env>" rows in the status submenu and the row's status chip label.
  const projectId = useChannelStore((s) => s.channels.get(todo.channelId)?.projectId) ?? null;
  const environments = useProjectStore((s) =>
    (projectId ? s.projects.get(projectId)?.deployConfig?.environments : undefined) ?? EMPTY_ENVIRONMENTS,
  ) as DeployEnvLite[];
  const canShowAssign = isAdmin && agent === 'none';
  const assignBlockReason =
    isDeployedStatus(todo.status) ? "Can't start a job on a task that's deployed"
    : todo.status === 'cancelled' ? "Can't start a job on a task that's cancelled"
    : todo.isArchived ? "Can't start a job on an archived task"
    : null;
  const assignDisabled = assignBlockReason !== null;

  // Compute unseen activity count for this todo
  const unseenCount = useMemo(() => {
    if (!activityCount || !currentUserId) return 0;
    try {
      const raw = localStorage.getItem(`runhq:todo-seen:${currentUserId}`);
      const data = raw ? JSON.parse(raw) : {};
      const lastSeen = data[todo.id] ?? 0;
      return Math.max(0, activityCount - lastSeen);
    } catch { return 0; }
  }, [activityCount, currentUserId, todo.id]);

  // Context menu state
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null);
  const ctxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!ctxMenu) return;
    const handler = (e: MouseEvent) => {
      if (ctxRef.current && !ctxRef.current.contains(e.target as Node)) setCtxMenu(null);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [ctxMenu]);

  // The status submenu sizes to its widest row (deploy env names are user data),
  // so which side it opens on has to be measured rather than guessed.
  const statusSubmenuRef = useRef<HTMLDivElement>(null);
  const [statusSubmenuFlipped, setStatusSubmenuFlipped] = useState(false);
  useLayoutEffect(() => {
    if (!ctxMenu || !showStatusSubmenu) return;
    const submenu = statusSubmenuRef.current;
    const menu = ctxRef.current;
    if (!submenu || !menu) return;
    const menuRight = menu.getBoundingClientRect().right;
    setStatusSubmenuFlipped(menuRight + submenu.offsetWidth + 8 > window.innerWidth);
  }, [ctxMenu, showStatusSubmenu]);

  const settled = isTerminalStatus(todo.status) || !!todo.isArchived;
  const creator = creatorDisplayName || todo.createdByName || 'Unknown';
  const source = ticketSource(todo);
  // A tool that filed a ticket in nobody's name is named for what it is.
  const shownCreator = source === 'automation' && !creatorDisplayName && !todo.createdByName ? 'Automation' : creator;
  // The timestamp the active sort uses, so the order the user asked for can be
  // checked at a glance (sorting by "Last updated" shows when each changed).
  const showUpdated = timestampMode === 'updated';
  const at = showUpdated ? todo.updatedAt : todo.createdAt;
  const commentsLabel = formatCommentCount(commentCount ?? 0);
  // The row opens the task's job when there is one to open — that is what a
  // click on a task with a job is for nearly every time. The ticket button in
  // the meta line is then the way into the task itself.
  const jobToOpen = useTaskJobToOpen(todo);
  const opensJob = !!(jobToOpen && onSelectJob);
  const handleRowClick = opensJob ? () => onSelectJob!(jobToOpen!) : onClick;
  const commentsHighlighted = unseenCount > 0;

  return (
    <div
      data-testid="ticket-row"
      className={`group relative px-3 py-2.5 transition-colors cursor-pointer ${
        isSelected ? 'bg-blue-900/40' : 'hover:bg-slate-800/70'
      } ${isDragging ? 'opacity-40' : ''
      } ${isDragOver ? 'border-t-2 border-blue-300' : ''
      } ${canDrag ? 'select-none' : ''}`}
      aria-current={isSelected || undefined}
      draggable={canDrag}
      onDragStart={(e) => {
        if (!canDrag) return;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('application/x-runhq-todo', todo.id);
        onDragStart?.();
      }}
      onDragOver={(e) => {
        if (!canDrag) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        onDragOver?.();
      }}
      onDrop={(e) => {
        e.preventDefault();
        onDragEnd?.();
      }}
      onDragEnd={() => {
        onDragCancel?.();
      }}
      onContextMenu={(e) => { if (isAdmin || isOwner) { e.preventDefault(); e.stopPropagation(); setCtxMenu({ x: e.clientX, y: e.clientY }); } }}
    >
      {isSelected && <span aria-hidden className="absolute inset-y-0 left-0 w-0.5 bg-blue-300" />}
      <div className="flex items-start gap-2.5">
        {canDrag && (
          <div className="shrink-0 mt-0.5 -mr-1 cursor-grab active:cursor-grabbing text-slate-500 hover:text-slate-300 transition-colors">
            <GripVertical className="w-3.5 h-3.5" />
          </div>
        )}
        <span className="mt-[3px] flex shrink-0" title={stageLabel(stage, environments)}>
          <StageIcon info={stage} environments={environments} />
        </span>

        <div
          className="flex-1 min-w-0"
          onClick={handleRowClick}
          title={opensJob ? 'Open the job' : undefined}
          data-testid="todo-row-open"
        >
          <div className="flex items-start gap-2">
            {todo.isPinned && (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  useTodoStore.getState().updateTodo(todo.id, { isPinned: false });
                }}
                className="shrink-0 mt-[2px] p-0 text-amber-300 hover:text-amber-200 transition-colors"
                title="Unpin ticket"
              >
                <Pin className="w-3.5 h-3.5" />
              </button>
            )}
            <span className={`flex-1 min-w-0 truncate text-[13px] font-medium leading-5 ${settled ? 'text-slate-400' : 'text-slate-100'}`} title={todo.title}>
              {todo.title}
            </span>
            {(agent !== 'none' || stage.stage === 'waiting' || stage.stage === 'stalled') && <AgentPill
              agent={agent}
              onClick={agent !== 'none' && todo.jobId && onSelectJob ? () => onSelectJob(todo.jobId!) : undefined}
              onStart={canShowAssign && !assignDisabled ? onAssign : undefined}
            />}
          </div>
          <div className="mt-1 flex min-w-0 items-center gap-x-2.5 text-xs text-slate-400">
            <span className="flex min-w-0 items-center gap-1.5" data-testid="ticket-creator">
              {source === 'staff'
                ? (creatorIsMember
                  ? <Avatar name={creator} imageUrl={creatorAvatarUrl ?? undefined} size="xs" />
                  : <GuestAvatar size="xs" />)
                : <SourceGlyph kind={source === 'public' ? 'public' : 'automation'} />}
              <span className="truncate" title={`${source === 'public' ? 'Public ticket from' : 'Filed by'} ${shownCreator}`}>
                {shownCreator}
              </span>
            </span>
            {showStage && <StageChip info={stage} environments={environments} />}
            {todo.isArchived && <span className="shrink-0 text-[11px] text-slate-500">Archived</span>}
            {channelName && (
              <button
                type="button"
                data-testid="todo-channel-chip"
                onClick={(e) => { e.stopPropagation(); onChannelClick?.(todo.channelId); }}
                className="min-w-0 shrink truncate text-[11px] text-slate-400 transition-colors hover:text-slate-100"
                title={`Show only ${channelName}`}
              >
                #{channelName}
              </button>
            )}
            <span
              className="shrink-0 tabular-nums"
              title={`${showUpdated ? 'Updated' : 'Created'} ${new Date(at).toLocaleString()}`}
            >
              {formatTime(at)}
            </span>
            {commentsLabel && (
              <span
                className={`inline-flex shrink-0 items-center gap-1 tabular-nums ${commentsHighlighted ? 'font-semibold text-blue-300' : ''}`}
                title={commentsHighlighted ? `${unseenCount} new activit${unseenCount === 1 ? 'y' : 'ies'}` : commentsLabel}
              >
                <MessageCircle className="w-3 h-3" aria-hidden />
                {commentCount}
              </span>
            )}
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onUpvote(); }}
              aria-pressed={!!todo.upvotedByMe}
              aria-label={`Upvote (${todo.upvotes})`}
              title={todo.upvotedByMe ? 'Remove your vote' : 'Upvote'}
              className={`inline-flex shrink-0 items-center gap-0.5 rounded px-1 -mx-1 tabular-nums transition-colors ${
                todo.upvotedByMe ? 'text-blue-300' : todo.upvotes > 0 ? 'text-slate-300 hover:text-slate-100' : 'text-slate-500 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:text-slate-200'
              }`}
            >
              <ArrowUp className="w-3 h-3" aria-hidden />
              {todo.upvotes > 0 && todo.upvotes}
            </button>
            {todo.visibility === 'public' && source !== 'public' && (
              <span className="inline-flex shrink-0" role="img" aria-label="Public" title="Public: shown on the project page">
                <Globe className="w-3 h-3" aria-hidden />
              </span>
            )}
            {opensJob && (
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); onClick(); }}
                className="ml-auto -my-1 inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-slate-100"
                aria-label="Open ticket"
                title="Open the ticket"
              >
                <FileText className="w-3 h-3" aria-hidden />
                <span>Ticket</span>
              </button>
            )}
          </div>
        </div>
      </div>
      {/* Context menu */}
      {ctxMenu && createPortal(
        <>
          <div className="fixed inset-0 z-50" onClick={() => { setCtxMenu(null); setShowMoveSubmenu(false); setShowStatusSubmenu(false); }} />
          <div
            ref={ctxRef}
            className="fixed z-50 min-w-[11rem] overflow-visible rounded-lg border border-slate-700 bg-slate-800 py-1 shadow-xl"
            style={{ left: ctxMenu.x, top: ctxMenu.y }}
          >
            {canShowAssign && (
              <button
                onClick={() => { if (assignDisabled) return; setCtxMenu(null); onAssign(); }}
                disabled={assignDisabled}
                title={assignBlockReason ?? undefined}
                className={`w-full flex items-center gap-2 px-3 py-1.5 text-sm ${
                  assignDisabled
                    ? 'text-slate-500 cursor-not-allowed opacity-60'
                    : 'text-slate-300 hover:bg-slate-700/60'
                }`}
              >
                <Play className="w-3.5 h-3.5" />
                <span>Start job</span>
              </button>
            )}
            {onStatusChange && (isAdmin || isOwner) && (
              <div
                className="relative"
                onMouseEnter={() => setShowStatusSubmenu(true)}
                onMouseLeave={() => setShowStatusSubmenu(false)}
              >
                <button className="w-full flex items-center justify-between px-3 py-1.5 text-sm text-slate-300 hover:bg-slate-700/60">
                  <span className="flex items-center gap-2">
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>Status</span>
                  </span>
                  <ChevronRight className="w-3.5 h-3.5 text-slate-400" />
                </button>
                {showStatusSubmenu && (
                  <div
                    className="absolute top-0 z-50"
                    style={statusSubmenuFlipped ? { right: '100%', paddingRight: 4 } : { left: '100%', paddingLeft: 4 }}
                  >
                    <div ref={statusSubmenuRef} className={STATUS_MENU_CLASS}>
                      {buildTodoStatusOptions(environments).map((style) => (
                        <button
                          key={style.value}
                          onClick={() => { setCtxMenu(null); setShowMoveSubmenu(false); setShowStatusSubmenu(false); onStatusChange(style.value); }}
                          className={`w-full flex items-center gap-2 px-3 py-1.5 text-sm hover:bg-slate-600 ${
                            todo.status === style.value ? 'text-slate-100 bg-slate-600/50' : 'text-slate-300'
                          }`}
                        >
                          <StatusOptionRow option={style} />
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
            {onMove && otherTodoChannels && otherTodoChannels.length > 0 && (
              <div
                className="relative"
                onMouseEnter={() => setShowMoveSubmenu(true)}
                onMouseLeave={() => setShowMoveSubmenu(false)}
              >
                <button className="w-full flex items-center justify-between px-3 py-1.5 text-sm text-slate-300 hover:bg-slate-700/60">
                  <span className="flex items-center gap-2">
                    <ArrowRightLeft className="w-3.5 h-3.5" />
                    <span>Move to</span>
                  </span>
                  <ChevronRight className="w-3.5 h-3.5 text-slate-400" />
                </button>
                {showMoveSubmenu && (
                  <div
                    className="absolute top-0 z-50"
                    style={ctxMenu.x + 140 + 160 > window.innerWidth ? { right: '100%', paddingRight: 4 } : { left: '100%', paddingLeft: 4 }}
                  >
                    <div className="min-w-[160px] max-h-[300px] overflow-y-auto rounded-lg border border-slate-700 bg-slate-800 py-1 shadow-xl">
                      {otherTodoChannels.map((ch) => (
                        <button
                          key={ch.id}
                          onClick={() => { setCtxMenu(null); setShowMoveSubmenu(false); onMove(ch.id); }}
                          className="w-full flex items-center gap-2 px-3 py-1.5 text-sm text-slate-300 hover:bg-slate-700/60"
                        >
                          <ListTodo className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                          <span className="truncate">{ch.name}</span>
                          {ch.projectName && (
                            <span className="text-xs text-slate-400 shrink-0 ml-auto">{ch.projectName}</span>
                          )}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
            {(isAdmin || isOwner) && (
              <button
                onClick={() => {
                  setCtxMenu(null); setShowMoveSubmenu(false); setShowStatusSubmenu(false);
                  useTodoStore.getState().updateTodo(todo.id, { visibility: todo.visibility === 'public' ? 'private' : 'public' });
                }}
                className="w-full flex items-center gap-2 px-3 py-1.5 text-sm text-slate-300 hover:bg-slate-700/60"
              >
                {todo.visibility === 'public' ? <Lock className="w-3.5 h-3.5" /> : <Globe className="w-3.5 h-3.5" />}
                <span>{todo.visibility === 'public' ? 'Make private' : 'Make public'}</span>
              </button>
            )}
            {isAdmin && (
              <button
                onClick={() => {
                  setCtxMenu(null); setShowMoveSubmenu(false); setShowStatusSubmenu(false);
                  useTodoStore.getState().updateTodo(todo.id, { isPublished: !todo.isPublished });
                }}
                className={`w-full flex items-center gap-2 px-3 py-1.5 text-sm hover:bg-slate-700/60 ${todo.isPublished ? 'text-emerald-300 hover:text-emerald-200' : 'text-slate-300 hover:text-slate-100'}`}
              >
                <Send className="w-3.5 h-3.5" />
                <span>{todo.isPublished ? 'Unpublish' : 'Publish as update'}</span>
              </button>
            )}
            {(isAdmin || isOwner) && (
              <button
                onClick={() => { setCtxMenu(null); setShowMoveSubmenu(false); setShowStatusSubmenu(false); onArchive(); }}
                className="w-full flex items-center gap-2 px-3 py-1.5 text-sm text-slate-300 hover:bg-slate-700/60"
              >
                <Archive className="w-3.5 h-3.5" />
                <span>{todo.isArchived ? 'Unarchive' : 'Archive'}</span>
              </button>
            )}
            {(isAdmin || isOwner) && (
              <button
                onClick={() => { setCtxMenu(null); setShowMoveSubmenu(false); setShowStatusSubmenu(false); onDelete(); }}
                className="w-full flex items-center gap-2 px-3 py-1.5 text-sm text-rose-300 hover:bg-slate-700/60"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Delete</span>
              </button>
            )}
          </div>
        </>,
        document.body
      )}

    </div>
  );
};
