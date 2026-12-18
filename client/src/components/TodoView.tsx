import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { useSearchParams, useNavigate, useLocation } from 'react-router-dom';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { Channel, TicketCategory, Todo, TodoAttachment, TodoType, TodoVisibility } from '@runhq/server-protocol';
import { isActiveTodoStatus, isTerminalStatus, parseTicketCategory, TICKET_CATEGORIES } from '@runhq/server-protocol';
import { useTodosByChannels, useActiveTodoIdsKeyMulti, useTodoStore, useTodoIndexByChannels } from '../stores/todoStore';
import {
  useJobStore,
  TICKET_GROUP_BYS, creatorMemberId, groupTickets, isTicketFilterEmpty, matchesTicketFilter,
  creatorRank, ticketAgent, ticketCreatorKey, ticketSource, ticketStage, ticketView,
  type SortMode, type TicketAgent, type TicketFilter, type TicketGroupBy, type TicketStage, type TicketStageInfo, type TicketView,
} from '@runhq/ui';
import { useAgentEntityList } from '@runhq/ui';
import { useAuthStore } from '@runhq/ui';
import { useConnectionStore, useHasPermission } from '@runhq/ui';
import { useChannelStore } from '@runhq/ui';
import { useProjectStore } from '@runhq/ui';
import { useTabStore } from '@runhq/ui';
import { taskModalCloseTarget } from './taskModalReturn';
import { useAssignAgentFlow } from '../hooks/useAssignAgentFlow';
import { countCommentEntries, sortTodos, inferAgentTask } from './TodoView.helpers';
import { copyImageBlobToClipboard, copyImageToClipboard } from '../lib/clipboard';
import { openImageInNewTab } from '../lib/openImage';
import { TodoModalShell, pushEscape, popEscape } from './TodoModalShell';
import { TodoEmptyState } from './TodoEmptyState';
import { TodoItem } from './TodoItem';
import { CreateTodoPanel } from './CreateTodoPanel';
import { DiscardCreateTodoConfirm } from './DiscardCreateTodoConfirm';
import { discardFormDraft } from '../stores/formDraftSync';
import { rememberTodoView } from '../stores/todoTabMemory';
import { parseTabPath } from '../pages/serverPath';
import { usePaneVisible } from './navbar/paneVisibility';
import { TodoDetailPanel } from './TodoDetailPanel';
import { TerminateJobPrompt, isJobSessionLive } from './TerminateJobPrompt';
import { useServerMemberMap } from '../hooks/useServerMemberMap';
import { todoStatusMeta, type DeployEnvLite } from './TodoView.constants';
import {
  Plus,
  X,
  ChevronRight,
  Copy,
  FileText,
  ExternalLink,
} from 'lucide-react';
import { PRIMARY_BUTTON, SearchBox } from './users/crmControls';
import { loadTicketPrefs, saveTicketPrefs, type TicketPrefs } from './tickets/ticketPrefs';
import {
  AGENT_GROUP_LABEL, CATEGORY_LABEL, SourceGlyph, StageIcon, VIEW_LABEL, creatorGlyphKind, creatorLabel, stageLabel,
} from './tickets/ticketPresentation';
import {
  FilterChips, FilterMenu, GroupByMenu, SORT_OPTIONS, TicketTabs,
  type FilterChip, type MenuSection,
} from './tickets/TicketsToolbar';
import { useIsMobile } from '../hooks/useIsMobile';
import { Avatar } from './Avatar';

// ============================================================
// TodoImage — fetches via JS with routing headers, displays as blob
// ============================================================

// Shared blob URL cache so thumbnails and lightbox don't re-fetch
const blobCache = new Map<string, string>();

function attachmentCacheKey(attachment: TodoAttachment): string {
  return attachment.url || attachment.storageKey || attachment.filename;
}

function useTodoImageSrc(attachment: TodoAttachment): string | null {
  const cacheKey = attachmentCacheKey(attachment);
  const [src, setSrc] = useState<string | null>(blobCache.get(cacheKey) ?? attachment.url ?? null);
  useEffect(() => {
    if (attachment.url) { setSrc(attachment.url); return; }
    if (blobCache.has(cacheKey)) { setSrc(blobCache.get(cacheKey)!); return; }
    let cancelled = false;
    window.server.todos.fetchImageBlob(attachment).then(url => {
      if (url && !cancelled) { blobCache.set(cacheKey, url); setSrc(url); }
    });
    return () => { cancelled = true; };
  }, [attachment.url, attachment.filename, attachment.storageKey, cacheKey]);
  return src;
}

const TodoImage: React.FC<{ attachment: TodoAttachment; className?: string; onClick?: () => void }> = ({ attachment, className, onClick }) => {
  const src = useTodoImageSrc(attachment);
  const cls = className || 'w-20 h-20 object-cover rounded';
  if (!src) return <div className={cls} style={{ background: '#1e293b' }} />;
  return <img src={src} className={`${cls} cursor-pointer`} onClick={onClick} />;
};

// ============================================================
// TodoAttachmentThumb — renders image thumbnail or file icon
// ============================================================

function isImageAttachment(att: TodoAttachment): boolean {
  if (att.mimeType) return att.mimeType.startsWith('image/');
  // Fallback for old attachments without mimeType: check filename prefix
  return att.filename.startsWith('img-');
}

function isLocalWorkspaceAttachment(att: TodoAttachment): boolean {
  return !att.storageProvider || att.storageProvider === 'workspace-local';
}

export const TodoAttachmentThumb: React.FC<{
  attachment: TodoAttachment;
  className?: string;
  onClick?: () => void;
}> = ({ attachment, className, onClick }) => {
  if (isImageAttachment(attachment)) {
    return <TodoImage attachment={attachment} className={className} onClick={onClick} />;
  }
  // Non-image file: show icon + truncated name
  const sizeClass = className || 'w-20 h-20';
  const isSmall = className?.includes('w-10') || className?.includes('w-8');
  return (
    <div
      className={`flex flex-col items-center justify-center bg-slate-800 rounded-lg cursor-pointer hover:border-slate-500 transition-colors ${sizeClass}`}
      onClick={onClick}
      title={attachment.originalName || attachment.filename}
    >
      <FileText className={`${isSmall ? 'w-4 h-4' : 'w-6 h-6 mb-1.5'} text-slate-400`} />
      {!isSmall && (
        <span className="text-[11px] text-slate-300 px-2 text-center truncate w-full">
          {attachment.originalName || attachment.filename}
        </span>
      )}
    </div>
  );
};

// ============================================================
// AttachmentLightbox — Discord-style fullscreen overlay (images) / download trigger (files)
// ============================================================

/**
 * The attachment's bytes for copying, as the page may read them. A stored
 * attachment displays from a presigned storage link the bucket sends no CORS
 * headers for, so `fetch(src)` is refused — its bytes come from the workspace,
 * which needs the task it belongs to. Anything else (a blob URL of a local
 * upload) reads directly. Not awaited by the caller: Safari wants
 * clipboard.write() inside the click, with the bytes still on their way.
 */
function copyAttachmentImage(attachment: TodoAttachment, src: string, todoId: string | undefined): Promise<boolean> {
  if (attachment.url && attachment.canonicalAttachmentId && todoId) {
    return copyImageBlobToClipboard(window.server.todos.fetchAttachmentBlob(todoId, attachment.canonicalAttachmentId));
  }
  return copyImageToClipboard(src);
}

export const AttachmentLightbox: React.FC<{
  attachment: TodoAttachment;
  /** The task the attachment is on (or on one of its comments); stored attachments need it to be copied. */
  todoId?: string;
  onClose: () => void;
}> = ({ attachment, todoId, onClose }) => {
  const isImage = isImageAttachment(attachment);
  const src = useTodoImageSrc(attachment);
  // Right-click menu on the previewed image. The app suppresses the native
  // context menu globally (App.tsx), so without this the only way to copy the
  // image was opening the original in a new tab first.
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null);
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copyStatusTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    pushEscape(onClose);
    return () => popEscape(onClose);
  }, [onClose]);

  useEffect(() => () => window.clearTimeout(copyStatusTimer.current), []);

  const handleCopyImage = useCallback(async () => {
    if (!src) return;
    setCtxMenu(null);
    const ok = await copyAttachmentImage(attachment, src, todoId);
    setCopyStatus(ok ? 'copied' : 'failed');
    window.clearTimeout(copyStatusTimer.current);
    copyStatusTimer.current = window.setTimeout(() => setCopyStatus('idle'), 2000);
  }, [src, attachment, todoId]);

  // For non-image files, trigger download and close
  useEffect(() => {
    if (!isImage) {
      window.server.todos.fetchFileBlob(attachment).then(blobUrl => {
        if (blobUrl) {
          const a = document.createElement('a');
          a.href = blobUrl;
          a.download = attachment.originalName || attachment.filename;
          a.click();
        }
      });
      onClose();
    }
  }, [isImage, attachment.url, attachment.filename, attachment.originalName, onClose]);

  if (!isImage) return null;

  return createPortal(
    <div className="fixed inset-0 z-[9999] flex flex-col items-center justify-center bg-black/80 backdrop-blur-sm" onClick={onClose}>
      <div className="relative max-w-[90vw] max-h-[85vh] flex flex-col items-center" onClick={e => e.stopPropagation()}>
        {src ? (
          <img
            src={src}
            className="max-w-full max-h-[85vh] rounded-lg shadow-2xl object-contain"
            onContextMenu={e => { e.preventDefault(); e.stopPropagation(); setCtxMenu({ x: e.clientX, y: e.clientY }); }}
          />
        ) : (
          <div className="w-64 h-64 bg-slate-800 rounded-lg animate-pulse" />
        )}
        <div className="flex items-center gap-3 mt-3">
          <a
            href={src || '#'}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs text-slate-300 hover:text-white bg-slate-800/80 hover:bg-slate-700/80 rounded-md transition-colors"
            onClick={e => { if (!src) e.preventDefault(); }}
          >
            <ExternalLink className="w-3.5 h-3.5" />
            Open original
          </a>
          {copyStatus !== 'idle' && (
            <span className={`text-xs ${copyStatus === 'copied' ? 'text-emerald-400' : 'text-red-400'}`}>
              {copyStatus === 'copied' ? 'Image copied' : 'Copy failed'}
            </span>
          )}
        </div>
      </div>
      <button onClick={onClose} className="absolute top-4 right-4 text-slate-400 hover:text-white transition-colors">
        <X className="w-6 h-6" />
      </button>
      {ctxMenu && src && (
        <>
          <div
            className="fixed inset-0 z-[10000]"
            onClick={e => { e.stopPropagation(); setCtxMenu(null); }}
            onContextMenu={e => { e.preventDefault(); e.stopPropagation(); setCtxMenu(null); }}
          />
          <div
            className="fixed bg-slate-700 rounded-lg shadow-lg overflow-hidden border border-slate-600 z-[10000] min-w-[160px]"
            style={{ left: ctxMenu.x, top: ctxMenu.y }}
            onClick={e => e.stopPropagation()}
          >
            <button
              onClick={handleCopyImage}
              className="w-full flex items-center gap-2 px-3 py-1.5 text-sm text-slate-300 hover:bg-slate-600"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>Copy image</span>
            </button>
            <button
              onClick={() => { openImageInNewTab(src); setCtxMenu(null); }}
              className="w-full flex items-center gap-2 px-3 py-1.5 text-sm text-slate-300 hover:bg-slate-600"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>Open original</span>
            </button>
          </div>
        </>
      )}
    </div>,
    document.body
  );
};

// ============================================================
// TodoView -- standalone view for a todo-type channel
// ============================================================

function settledScopeKeyForEffect(isAll: boolean, projectId: string, channelId: string): string {
  return isAll ? `p:${projectId}` : `c:${channelId}`;
}

/** One line of the virtualized list: a group heading, or a ticket with what the list decided about it. */
type ListRow =
  | { kind: 'header'; key: string; count: number }
  | { kind: 'ticket'; todo: Todo; stage: TicketStageInfo; agent: TicketAgent };

interface TodoViewProps {
  channels: Channel[];
  activeChannelId: string | 'all';
  projectId: string;
  isAdmin?: boolean;
  onSelectChannel?: (id: string | 'all') => void;
  onSelectJob?: (jobId: string) => void;
}

/** The workspace server's cap on one `POST /api/todos/batch-activity` (server/src/http/routes/todos.ts). */
const ACTIVITY_BATCH_MAX = 500;

export const TodoView: React.FC<TodoViewProps> = ({ channels, activeChannelId, projectId, isAdmin: isAdminProp = false, onSelectChannel, onSelectJob }) => {
  const canManageTodos = useHasPermission('manage_todos');
  const isAdmin = isAdminProp || canManageTodos;
  const isMobile = useIsMobile();

  const isAll = activeChannelId === 'all';
  const channelIds = useMemo(() => channels.map((c) => c.id), [channels]);
  const activeIds = useMemo(() => (isAll ? channelIds : [activeChannelId]), [isAll, channelIds, activeChannelId]);
  const singleChannel = useMemo(() => (isAll ? undefined : channels.find((c) => c.id === activeChannelId)), [isAll, channels, activeChannelId]);
  const channelNameById = useMemo(() => { const m = new Map<string, string>(); for (const c of channels) m.set(c.id, c.name); return m; }, [channels]);
  const prefsKey = isAll ? `${projectId}:all` : activeChannelId;

  const [createTargetChannelId, setCreateTargetChannelId] = useState<string>('');

  const createTargetChannel = useMemo(
    () => (isAll ? channels.find((c) => c.id === (createTargetChannelId || channelIds[0])) : singleChannel),
    [isAll, channels, createTargetChannelId, channelIds, singleChannel],
  );
  const channelOptions = useMemo(
    () => (isAll ? channels.map((c) => ({ id: c.id, name: c.name })) : undefined),
    [isAll, channels],
  );

  // Every row the store holds for the channel(s): what the user sees, counts
  // or filters is derived from it.
  const allTodos = useTodosByChannels(activeIds);
  const createTodo = useTodoStore((s) => s.createTodo);
  const deleteTodo = useTodoStore((s) => s.deleteTodo);
  const toggleUpvote = useTodoStore((s) => s.toggleUpvote);
  const fetchTodos = useTodoStore((s) => s.fetchTodos);
  const reorderTodos = useTodoStore((s) => s.reorderTodos);
  const endJob = useJobStore((s) => s.endJob);
  const updateTodo = useTodoStore((s) => s.updateTodo);
  const agents = useAgentEntityList();
  const userId = useAuthStore((s) => s.user?.id);
  const wsId = useConnectionStore((s) => s.serverId);

  // Live jobs decide each ticket's agent and stage (see @runhq/ui tickets):
  // only a job the store holds as live counts, never a bare `jobId`.
  const jobsMap = useJobStore((s) => s.jobs);
  const jobOf = useCallback((id: string) => jobsMap.get(id), [jobsMap]);

  // Server members (same source as the member sidebar) for name + avatar resolution
  const memberMap = useServerMemberMap(wsId);

  // Other todo channels for "Move to" feature
  const allChannels = useChannelStore((s) => s.channels);
  const projects = useProjectStore((s) => s.projects);
  const otherTodoChannels = useMemo(() => {
    const result: { id: string; name: string; projectName?: string }[] = [];
    for (const [id, ch] of allChannels) {
      if (ch.type === 'todo' && !activeIds.includes(id)) {
        const proj = ch.projectId ? projects.get(ch.projectId) : undefined;
        result.push({ id, name: ch.name, projectName: proj?.name });
      }
    }
    return result.sort((a, b) => a.name.localeCompare(b.name));
  }, [allChannels, activeIds, projects]);

  const currentProjectName = useMemo(() => projects.get(projectId)?.name, [projectId, projects]);
  // Deploy environments for this project drive the per-env "Deployed → <env>"
  // rows in the status filter, kanban columns, and status pickers.
  const environments = useMemo(
    () => (projects.get(projectId)?.deployConfig?.environments ?? []) as DeployEnvLite[],
    [projectId, projects],
  );
  // Tab, grouping, sort and narrowing: per person, per project (ticketPrefs).
  // `latest` is the newest choice, kept in step with every set below, so an
  // update builds on it and saves it outside React's (pure) state updater.
  const [prefs, setPrefs] = useState<TicketPrefs>(() => loadTicketPrefs(userId, projectId));
  const latest = useRef(prefs);
  useEffect(() => {
    const loaded = loadTicketPrefs(userId, projectId);
    latest.current = loaded;
    setPrefs(loaded);
  }, [userId, projectId]);
  const updatePrefs = useCallback((patch: Partial<TicketPrefs>) => {
    const next = { ...latest.current, ...patch };
    latest.current = next;
    setPrefs(next);
    saveTicketPrefs(userId, projectId, next);
  }, [userId, projectId]);
  const sortMode = prefs.sort;

  const [showCreatePanel, setShowCreatePanel] = useState(false);
  const [initialDescription, setInitialDescription] = useState('');
  const [createPanelDirty, setCreatePanelDirty] = useState(false);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [searchParams, setSearchParams] = useSearchParams();
  // Derive selectedTodoId directly from URL — single source of truth prevents
  // the bidirectional sync race that caused flickering when switching tasks.
  //
  // But only while the URL IS this project's Todo tab. The pane stays mounted
  // behind other tools (TabContent's keep-alive), and another tool's URL
  // carries no `?todo=` — read literally it would close the task, unmounting
  // the detail panel so every return re-fetched its activity from scratch.
  // Another tool's URL says nothing about this tab, so the task last named by
  // a Todo URL is held until a Todo URL speaks again.
  const location = useLocation();
  const parsedPath = parseTabPath(wsId ?? '', location.pathname);
  const urlIsTodoTab = parsedPath.projectId === projectId
    && parsedPath.selection?.kind === 'tab' && parsedPath.selection.tab === 'todo';
  const heldTodoIdRef = useRef<string | null>(searchParams.get('todo') || null);
  if (urlIsTodoTab) heldTodoIdRef.current = searchParams.get('todo') || null;
  const selectedTodoId = heldTodoIdRef.current;
  const paneVisible = usePaneVisible();
  const navigate = useNavigate();
  const setSelectedTodoId = useCallback((id: string | null) => {
    // Closing a task opened from a job's "View Task" link must return to that
    // job page (the `fromJob` param rode along through the channel→todo bridge),
    // not strand the user on the Todo tab. In-modal todo switches (id set)
    // preserve `fromJob` so the return target survives.
    if (!id) {
      const target = taskModalCloseTarget(
        window.location.search,
        useConnectionStore.getState().serverId,
        (jobId) => useJobStore.getState().getJob(jobId)?.projectId,
      );
      if (target) {
        // This close leaves the Todo tab without ever showing its bare URL,
        // so record it here — re-entering the tab must not reopen the task.
        rememberTodoView(projectId, null);
        useProjectStore.getState().selectProject(target.projectId);
        useTabStore.getState().selectTab(target.projectId, 'jobs');
        useJobStore.getState().selectJob(target.jobId);
        navigate(target.path, { replace: true });
        return;
      }
    }
    // Opening, switching and closing a ticket are steps the member took, so
    // each gets its own history entry: the browser's (and Android's) Back
    // returns to the list instead of leaving the app. A call that changes
    // nothing (closing with no ticket open) writes nothing, or it would leave
    // a Back stop that goes nowhere.
    if ((searchParams.get('todo') || null) === id && !searchParams.has('channel')) return;
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (id) {
        next.set('todo', id);
      } else {
        next.delete('todo');
      }
      next.delete('channel');
      return next;
    });
  }, [searchParams, setSearchParams, navigate, projectId]);
  const [searchQuery, setSearchQuery] = useState('');
  // Rows carry no body (see todoStore): a query is answered by the server over
  // title + body, and the answer's ids narrow the list. Title matches on the
  // rows already here show at once while the answer is in flight.
  const [searchHits, setSearchHits] = useState<{ q: string; ids: Set<string> } | null>(null);
  const searchTodos = useTodoStore((s) => s.searchTodos);
  useEffect(() => {
    const q = searchQuery.trim();
    if (!q) { setSearchHits(null); return; }
    let cancelled = false;
    const timer = setTimeout(() => {
      const scope = isAll ? { projectId } : { channelId: activeChannelId };
      searchTodos(scope, q).then((ids) => { if (!cancelled) setSearchHits({ q, ids }); }).catch(() => {});
    }, 250);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [searchQuery, isAll, projectId, activeChannelId, searchTodos]);

  // The agent-assignment flow (picker + assign/unassign + the worktree/GitHub
  // affordances it gates on) is shared with ViewTaskModal, so a task assigned
  // from the list and one assigned from the page-level modal behave identically.
  // Assigning hands the task off, so drop the detail panel back to the list.
  const {
    worktreeAvailable,
    githubConnected,
    connectGithub,
    startTaskJob,
    unassignAgent,
    startJob,
  } = useAssignAgentFlow({
    projectId,
    fallbackChannelId: activeIds[0],
    onAssigned: () => setSelectedTodoId(null),
  });

  // The Ctrl+Shift+K shortcut no longer opens this inline panel: it drives the
  // page-level CreateTodoModal (mounted in ServerPage) so the new-task modal
  // appears over the current tab without navigating to the Todo tab. The inline
  // "+ New Task" button below still uses showCreatePanel directly.

  // Per-task activity count tracking (for notification badges)
  const [todoActivityCounts, setTodoActivityCounts] = useState<Map<string, number>>(new Map());
  const [todoCommentCounts, setTodoCommentCounts] = useState<Map<string, number>>(new Map());

  // Stable string of active todo IDs — derived inside the Zustand selector so it returns
  // the same string reference when the set of IDs hasn't changed, avoiding spurious re-fetches.
  const activeTodoIdsKey = useActiveTodoIdsKeyMulti(activeIds);

  // Fetch activity counts per todo (batch) — total activity + comments only.
  //
  // Only for tasks not counted yet: once counted, the live `activityLog`
  // listener below keeps a task's count current, so a task appearing (or the
  // filter changing) must not re-read every other task's whole feed. Re-sending
  // the whole list on every change overloaded the cloud API.
  // Chunked to the server's batch cap (larger batches are refused outright).
  const countedTodoIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!activeTodoIdsKey) return;
    const uncounted = activeTodoIdsKey.split(',').filter((id) => id && !countedTodoIdsRef.current.has(id));
    if (uncounted.length === 0) return;
    let cancelled = false;
    const fetchCounts = async () => {
      for (let i = 0; i < uncounted.length && !cancelled; i += ACTIVITY_BATCH_MAX) {
        const chunk = uncounted.slice(i, i + ACTIVITY_BATCH_MAX);
        let batchResult: Record<string, unknown[]> | undefined;
        try {
          batchResult = await window.server?.todos?.listActivityBatch?.(chunk);
        } catch (err) {
          console.warn('[TodoView] activity counts failed:', err);
          return;
        }
        if (cancelled || !batchResult) return;
        const result = batchResult;
        for (const id of chunk) countedTodoIdsRef.current.add(id);
        setTodoActivityCounts((prev) => {
          const next = new Map(prev);
          for (const [todoId, activities] of Object.entries(result)) next.set(todoId, Array.isArray(activities) ? activities.length : 0);
          return next;
        });
        setTodoCommentCounts((prev) => {
          const next = new Map(prev);
          for (const [todoId, activities] of Object.entries(result)) next.set(todoId, countCommentEntries(activities as unknown[]));
          return next;
        });
      }
    };
    void fetchCounts();
    return () => { cancelled = true; };
  }, [activeTodoIdsKey]);

  // Listen for real-time activity events to increment counts.
  useEffect(() => {
    const unsub = window.server?.activityLog?.onCreated?.((data: any) => {
      const entry = data.entry;
      if (!entry?.todoId) return;
      setTodoActivityCounts(prev => {
        const next = new Map(prev);
        next.set(entry.todoId, (next.get(entry.todoId) ?? 0) + 1);
        return next;
      });
      if (entry.type === 'comment') {
        setTodoCommentCounts(prev => {
          const next = new Map(prev);
          next.set(entry.todoId, (next.get(entry.todoId) ?? 0) + 1);
          return next;
        });
      }
    });
    return () => unsub?.();
  }, []);

  // When a todo is selected, mark its activity as "seen"
  useEffect(() => {
    if (!selectedTodoId || !userId) return;
    const count = todoActivityCounts.get(selectedTodoId) ?? 0;
    if (count > 0) {
      const key = `runhq:todo-seen:${userId}`;
      try {
        const raw = localStorage.getItem(key);
        const data = raw ? JSON.parse(raw) : {};
        data[selectedTodoId] = count;
        localStorage.setItem(key, JSON.stringify(data));
      } catch {}
    }
  }, [selectedTodoId, todoActivityCounts, userId]);

  // Modal state for "terminate job?" prompt when changing to terminal status
  const [terminateJobPrompt, setTerminateJobPrompt] = useState<{ todoId: string; jobId: string; statusLabel: string } | null>(null);

  const handleStatusChangeWithPrompt = useCallback((todoId: string, newStatus: string) => {
    const todo = allTodos.find(t => t.id === todoId);
    if (todo?.jobId && isTerminalStatus(newStatus) && isJobSessionLive(useJobStore.getState().jobs.get(todo.jobId))) {
      // Update the status first, then prompt about closing the job
      updateTodo(todoId, { status: newStatus });
      const label = todoStatusMeta(newStatus, environments).label;
      setTerminateJobPrompt({ todoId, jobId: todo.jobId, statusLabel: label });
    } else {
      updateTodo(todoId, { status: newStatus });
    }
  }, [allTodos, updateTodo, environments]);

  const handleMoveTodo = useCallback(async (todoId: string, targetChannelId: string) => {
    await updateTodo(todoId, { channelId: targetChannelId });
    // If the moved todo was selected, deselect it
    if (selectedTodoId === todoId) setSelectedTodoId(null);
  }, [updateTodo, selectedTodoId, setSelectedTodoId]);

  // DnD state
  const [dragId, setDragId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);

  // Refetch when the SET of active channels changes. Keyed on the joined-id STRING, not the `activeIds` array: that
  // array is rebuilt from the `channels` prop every render, and callers (e.g.
  // ServerPage's persistent channel layer) pass `channels={[ch]}` inline — a
  // new array identity per parent render. Depending on the array identity made
  // this effect refire on every parent re-render, and since fetchTodos()
  // synchronously notifies the todo store (re-rendering subscribed ancestors),
  // it closed a synchronous render→effect→setState loop that crashed the app
  // with React #185 ("Maximum update depth exceeded") during server switches.
  const activeIdsKey = activeIds.join(',');
  useEffect(() => {
    for (const id of activeIdsKey.split(',')) {
      // Lean rows (the active + recently settled window): this refresh is what
      // pulls BE-side changes in (the server re-fetches its snapshot behind
      // it); bodies are fetched on open, older and archived rows are paged.
      if (id) fetchTodos({ channelId: id, includeArchived: false, lean: true });
    }
  }, [activeIdsKey, fetchTodos]);

  // Counts per tab — from the index, which covers every ticket, where the rows
  // held here are only the active + recently settled.
  const indexEntries = useTodoIndexByChannels(activeIds);
  // Whether the view has ANY ticket — the same source the counts read, so the
  // empty state never says "nothing yet" beside a tab that counts some.
  const hasAnyTodo = (indexEntries ?? allTodos.filter(t => !t.isDeleted)).length > 0;
  const viewCounts = useMemo(() => {
    const counts: Record<TicketView, number> = { open: 0, closed: 0, archived: 0 };
    for (const t of indexEntries ?? allTodos.filter(t => !t.isDeleted)) counts[ticketView(t)]++;
    return counts;
  }, [indexEntries, allTodos]);

  // A search looks through every tab: it is how a ticket is found wherever it
  // got to, so the tabs stand back (none selected) while it is on.
  const searching = searchQuery.trim().length > 0;
  const view: TicketView | null = searching ? null : prefs.view;

  // History beyond what the hydration carried is paged in from the server:
  // settled tickets (done or beyond, cancelled) for Open and Closed — an old
  // merged-but-not-deployed ticket is Open — archived ones for Archived. The
  // control shows while the tab's index entries outnumber its rows here.
  const settledLoaded = useTodoStore((s) => s.settledLoaded);
  const fetchSettledPage = useTodoStore((s) => s.fetchSettledPage);
  const pageScope = useMemo(() => (isAll ? { projectId } : { channelId: activeChannelId }), [isAll, projectId, activeChannelId]);
  const pageKind: 'settled' | 'archived' = prefs.view === 'archived' ? 'archived' : 'settled';
  const pageState = settledLoaded.get(`${pageKind}:${isAll ? projectId : activeChannelId}`);
  const missingInView = useMemo(() => {
    if (!indexEntries || view === null) return 0;
    const held = new Set(allTodos.map(t => t.id));
    let n = 0;
    for (const e of indexEntries) if (ticketView(e) === view && !held.has(e.id)) n++;
    return n;
  }, [indexEntries, view, allTodos]);
  // Paging is measured over the page kind's whole set: the server pages the
  // scope's history, whichever tab is asking.
  const heldOfKind = useMemo(
    () => allTodos.filter(t => (pageKind === 'archived' ? !!t.isArchived : !t.isArchived && !isActiveTodoStatus(t.status))).length,
    [allTodos, pageKind],
  );
  const hasMoreSettled = missingInView > 0 && !(pageState && pageState.loaded >= pageState.total);
  const [loadingMore, setLoadingMore] = useState(false);
  const loadMoreSettled = useCallback(async () => {
    if (loadingMore) return;
    setLoadingMore(true);
    try {
      await fetchSettledPage(pageScope, pageState?.loaded ?? heldOfKind, pageKind);
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, fetchSettledPage, pageScope, pageState, heldOfKind, pageKind]);
  // Archived starts empty (no hydration carries archived rows): fetch its first page on entry.
  useEffect(() => {
    if (view === 'archived' && indexEntries && !pageState && missingInView > 0) void loadMoreSettled();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, settledScopeKeyForEffect(isAll, projectId, activeChannelId)]);

  // Who filed what: colleagues by name (you as "You"), each widget reporter by
  // the name they gave, automations as one bucket.
  // The directory names members as they are now; a ticket's own `createdByName`
  // covers anyone it no longer lists and every widget reporter. Names are kept
  // per creator key, so a member id and a widget-user id never share one.
  const ticketCreatorNames = useMemo(() => {
    const m = new Map<string, string>();
    for (const t of allTodos) {
      if (!t.createdByName) continue;
      const key = ticketCreatorKey(t);
      if (!m.has(key)) m.set(key, t.createdByName);
    }
    return m;
  }, [allTodos]);
  const creatorKnownName = useCallback((key: string) => {
    const id = creatorMemberId(key);
    return (id ? memberMap.get(id)?.name : undefined) ?? ticketCreatorNames.get(key);
  }, [memberMap, ticketCreatorNames]);
  const creatorName = useCallback((key: string) => creatorLabel(key, userId, creatorKnownName), [userId, creatorKnownName]);

  // Sort, then the tab and the search, then the narrowing. Memoized on its
  // inputs: hundreds of tickets on a busy project, and the list is redrawn
  // for reasons that touch none of them.
  const sorted = useMemo(() => sortTodos(allTodos.filter(t => !t.isDeleted), sortMode), [allTodos, sortMode]);
  const inView = useMemo(() => {
    const byView = view === null ? sorted : sorted.filter(t => ticketView(t) === view);
    const q = searchQuery.trim().toLowerCase();
    if (!q) return byView;
    const hits = searchHits && searchHits.q === searchQuery.trim() ? searchHits.ids : null;
    return byView.filter(t => hits?.has(t.id) || t.title.toLowerCase().includes(q) || ((t.descriptionPreview ?? t.description ?? '').toLowerCase().includes(q)));
  }, [sorted, view, searchQuery, searchHits]);
  const filter = useMemo<TicketFilter>(
    () => ({ creator: prefs.creator, agent: prefs.agent, channelId: null, category: prefs.category }),
    [prefs.creator, prefs.agent, prefs.category],
  );
  const todos = useMemo(
    () => (isTicketFilterEmpty(filter) ? inView : inView.filter(t => matchesTicketFilter(t, filter, jobOf))),
    [inView, filter, jobOf],
  );

  // The creators the filter offers: everyone with a ticket in this tab, with
  // how many, so "Created by" never offers an empty choice. "Public" is the
  // whole widget, every reporter in it.
  const creatorOptions = useMemo(() => {
    const counts = new Map<string, number>();
    let fromWidget = 0;
    for (const t of inView) {
      const k = ticketCreatorKey(t);
      if (k !== 'public') counts.set(k, (counts.get(k) ?? 0) + 1);
      if (ticketSource(t) === 'public') fromWidget += 1;
    }
    if (fromWidget > 0) counts.set('public', fromWidget);
    if (prefs.creator && !counts.has(prefs.creator)) counts.set(prefs.creator, 0);
    return [...counts.entries()]
      .map(([key, count]) => ({ key, count, label: creatorName(key) }))
      .sort((a, b) => creatorRank(a.key, userId) - creatorRank(b.key, userId) || a.label.localeCompare(b.label));
  }, [inView, prefs.creator, userId, creatorName]);

  // The categories the filter offers: those the cloud gave a ticket in this
  // tab, with how many. None where no ticket has one (a project without the widget).
  const categoryOptions = useMemo(() => {
    const counts = new Map<TicketCategory, number>();
    for (const t of inView) if (t.category) counts.set(t.category, (counts.get(t.category) ?? 0) + 1);
    if (prefs.category && !counts.has(prefs.category)) counts.set(prefs.category, 0);
    return TICKET_CATEGORIES.filter(c => counts.has(c)).map(c => ({ key: c, label: CATEGORY_LABEL[c], count: counts.get(c) }));
  }, [inView, prefs.category]);

  // Grouping. Channel is a grouping only where there are channels to tell apart.
  const groupByOptions = useMemo(
    () => TICKET_GROUP_BYS.filter(g => g !== 'channel' || (isAll && channels.length > 1)),
    [isAll, channels.length],
  );
  const groupBy: TicketGroupBy = groupByOptions.includes(prefs.groupBy) ? prefs.groupBy : 'stage';
  const environmentIds = useMemo(() => environments.map(e => e.id), [environments]);
  const groups = useMemo(
    () => groupTickets(todos, groupBy, { jobOf, environmentIds, viewerId: userId, creatorName, channelIds }),
    [todos, groupBy, jobOf, environmentIds, userId, creatorName, channelIds],
  );
  // Folded groups are remembered per tab; a search folds nothing.
  const collapsed = useMemo(() => new Set(view ? prefs.collapsed[view] ?? [] : []), [view, prefs.collapsed]);
  const toggleGroup = useCallback((key: string) => {
    if (!view) return;
    const next = new Set(prefs.collapsed[view] ?? []);
    if (next.has(key)) next.delete(key); else next.add(key);
    updatePrefs({ collapsed: { ...prefs.collapsed, [view]: [...next] } });
  }, [view, prefs.collapsed, updatePrefs]);

  const rows = useMemo<ListRow[]>(() => {
    const out: ListRow[] = [];
    for (const g of groups) {
      if (groupBy !== 'none') out.push({ kind: 'header', key: g.key, count: g.items.length });
      if (groupBy !== 'none' && collapsed.has(g.key)) continue;
      for (const t of g.items) out.push({ kind: 'ticket', todo: t, stage: ticketStage(t, jobOf), agent: ticketAgent(t, jobOf) });
    }
    return out;
  }, [groups, groupBy, collapsed, jobOf]);

  const groupHeading = useCallback((key: string): { label: string; icon: React.ReactNode } => {
    if (key.startsWith('stage:')) {
      const [, stage, ...env] = key.split(':');
      const info = { stage: stage as TicketStage, envId: env.join(':') || null };
      return { label: stageLabel(info, environments), icon: <StageIcon info={info} environments={environments} /> };
    }
    if (key.startsWith('agent:')) return { label: AGENT_GROUP_LABEL[key.slice(6) as TicketAgent], icon: null };
    if (key.startsWith('channel:')) return { label: `#${channelNameById.get(key.slice(8)) ?? 'channel'}`, icon: null };
    const id = creatorMemberId(key);
    const label = creatorName(key);
    return {
      label,
      icon: id
        ? <Avatar name={label} imageUrl={memberMap.get(id)?.avatarUrl ?? undefined} size="xs" />
        : <SourceGlyph kind={creatorGlyphKind(key)} />,
    };
  }, [environments, channelNameById, creatorName, memberMap]);

  const selectedTodo = useMemo(
    () => (selectedTodoId ? sorted.find(t => t.id === selectedTodoId) ?? null : null),
    [sorted, selectedTodoId],
  );

  // Virtualize the list: render only the rows on screen (+overscan). A busy
  // project runs to hundreds of tickets, and mounting every row froze the tab
  // on job creation once. Heights are measured (`measureElement`).
  const listScrollRef = useRef<HTMLDivElement>(null);
  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => listScrollRef.current,
    estimateSize: (index) => (rows[index]?.kind === 'header' ? 34 : 60),
    overscan: 12,
    getItemKey: (index) => {
      const r = rows[index];
      return !r ? index : r.kind === 'header' ? `h:${r.key}` : r.todo.id;
    },
  });

  // Unconditionally tear down the create panel. Used after a successful
  // submission and as the final step of a confirmed discard.
  const closeCreatePanel = useCallback(() => {
    setShowCreatePanel(false);
    setInitialDescription('');
    setCreatePanelDirty(false);
    setDiscardConfirmOpen(false);
  }, []);

  // Single gated entry point for every close path that targets the create
  // panel (X button, ESC; a backdrop click only while it is empty — see the
  // shell's backdropCloses). When the user has unsaved content
  // we surface a confirmation instead of dropping the draft on the floor.
  const requestCloseCreatePanel = useCallback(() => {
    if (createPanelDirty) {
      setDiscardConfirmOpen(true);
      return;
    }
    closeCreatePanel();
  }, [createPanelDirty, closeCreatePanel]);

  // Modal shell shares one onClose between the create panel and the detail
  // panel — dispatch to the right handler based on which is visible.
  const handleModalShellClose = useCallback(() => {
    if (showCreatePanel) {
      requestCloseCreatePanel();
      return;
    }
    setSelectedTodoId(null);
  }, [showCreatePanel, requestCloseCreatePanel, setSelectedTodoId]);

  const handleCreateTodo = async (title: string | undefined, description?: string, attachments?: TodoAttachment[], visibility?: TodoVisibility, useWorktree?: boolean) => {
    const targetChannelId = isAll ? (createTargetChannelId || channelIds[0]) : activeChannelId;
    if (!targetChannelId) return false; // no todo channel to create into
    const newId = await createTodo({ channelId: targetChannelId, title, description, attachments, visibility, useWorktree });
    // Not created (e.g. the workspace is unreachable): the form stays open
    // with what was typed.
    if (!newId) return false;
    closeCreatePanel();
    if (!isMobile) setSelectedTodoId(newId);
    return true;
  };

  const handleCreateAndAssignTodo = async (title: string | undefined, description?: string, attachments?: TodoAttachment[], visibility?: TodoVisibility, useWorktree?: boolean) => {
    const targetChannelId = isAll ? (createTargetChannelId || channelIds[0]) : activeChannelId;
    if (!targetChannelId) return false; // no todo channel to create into
    const newId = await createTodo({ channelId: targetChannelId, title, description, attachments, visibility, useWorktree });
    if (!newId) return false;
    // Once an agent is assigned the task is handed off — drop every modal
    // layer so the user lands on the list instead of a detail panel they
    // have to close manually.
    closeCreatePanel();
    setSelectedTodoId(null);
    const { command } = inferAgentTask(title, description);
    // In the background: the form is done the moment the task exists, so
    // its draft is cleared now rather than once a slow job start settles.
    void startTaskJob(newId, !!useWorktree, command)
      .catch((err) => console.error('[TodoView] Failed to start the new task:', err));
    return true;
  };

  // DnD handlers
  const handleDragStart = useCallback((todoId: string) => {
    setDragId(todoId);
  }, []);

  const handleDragOver = useCallback((todoId: string) => {
    setDragOverId(todoId);
  }, []);

  const handleDragEnd = useCallback(() => {
    if (dragId && dragOverId && dragId !== dragOverId) {
      const oldIndex = todos.findIndex(t => t.id === dragId);
      const newIndex = todos.findIndex(t => t.id === dragOverId);
      if (oldIndex !== -1 && newIndex !== -1) {
        const reordered = [...todos];
        const [moved] = reordered.splice(oldIndex, 1);
        reordered.splice(newIndex, 0, moved);
        reorderTodos(reordered.map(t => t.id));
      }
    }
    setDragId(null);
    setDragOverId(null);
  }, [dragId, dragOverId, todos, reorderTodos]);

  const handleDragCancel = useCallback(() => {
    setDragId(null);
    setDragOverId(null);
  }, []);

  // Manual drag-reorder writes per-todo sortOrder; in the merged "All" view a
  // reorder would mix channels and scramble each channel's manual order, so it's
  // only allowed when a single channel is active — and only in one ungrouped
  // list, where the order dragged is the order shown.
  const canDrag = !isAll && sortMode === 'manual' && groupBy === 'none' && isAdmin;

  // Desktop: the list is a column and the open ticket reads beside it, as the
  // CRM Inbox does. A phone has no room for two panes: the ticket opens over it.
  const splitDetail = !isMobile;

  const narrowed = searching || !isTicketFilterEmpty(filter);
  const clearNarrowing = () => {
    setSearchQuery('');
    updatePrefs({ creator: null, agent: null, category: null });
    if (!isAll) onSelectChannel?.('all');
  };

  const openCreatePanel = () => { setShowCreatePanel(true); setSelectedTodoId(null); };

  // Why the list is empty, said once. "New ticket" is already in the toolbar.
  const emptyState = (
    <TodoEmptyState
      variant={!hasAnyTodo ? 'no-todos' : narrowed || !isAll ? 'no-matches' : 'empty-tab'}
      tabLabel={view ? VIEW_LABEL[view].toLowerCase() : undefined}
      onClearFilters={hasAnyTodo && (narrowed || !isAll) ? clearNarrowing : undefined}
    />
  );

  const detailPanel = selectedTodo ? (
    <TodoDetailPanel
      todo={selectedTodo}
      agents={agents}
      isAdmin={isAdmin}
      memberNameMap={new Map(Array.from(memberMap, ([id, v]) => [id, v.name]))}
      onClose={() => setSelectedTodoId(null)}
      onSelectJob={onSelectJob}
      onAssign={isAdmin ? (todoId, opts) => { const t = allTodos.find(x => x.id === todoId); if (t) startJob(t, opts); } : undefined}
      onUnassign={isAdmin ? unassignAgent : undefined}
      onStatusChange={handleStatusChangeWithPrompt}
      onSelectTodo={setSelectedTodoId}
      findTodoByCanonicalId={(cid) => allTodos.find(t => t.canonicalTaskId === cid)}
    />
  ) : null;

  const filterSections: MenuSection[] = [
    {
      title: 'Created by',
      value: prefs.creator ?? '',
      onChange: (k) => updatePrefs({ creator: k || null }),
      options: [
        { key: '', label: 'Anyone' },
        ...creatorOptions.map((c) => {
          const id = creatorMemberId(c.key);
          return {
            key: c.key,
            label: c.label,
            count: c.count,
            icon: id
              ? <Avatar name={c.label} imageUrl={memberMap.get(id)?.avatarUrl ?? undefined} size="xs" />
              : <SourceGlyph kind={creatorGlyphKind(c.key)} />,
          };
        }),
      ],
    },
    {
      title: 'Agent',
      value: prefs.agent ?? '',
      onChange: (k) => updatePrefs({ agent: k === 'assigned' || k === 'unassigned' ? k : null }),
      options: [
        { key: '', label: 'Any' },
        { key: 'assigned', label: 'Has an agent' },
        { key: 'unassigned', label: 'No agent' },
      ],
    },
    ...(categoryOptions.length > 0 ? [{
      title: 'Category',
      value: prefs.category ?? '',
      onChange: (k: string) => updatePrefs({ category: parseTicketCategory(k) }),
      options: [{ key: '', label: 'Any' }, ...categoryOptions],
    }] : []),
    ...(channels.length > 1 && onSelectChannel ? [{
      title: 'Channel',
      value: isAll ? '' : activeChannelId,
      onChange: (k: string) => onSelectChannel(k || 'all'),
      options: [{ key: '', label: 'All channels' }, ...channels.map((c) => ({ key: c.id, label: `#${c.name}` }))],
    }] : []),
    {
      title: 'Sort',
      value: sortMode,
      onChange: (k) => updatePrefs({ sort: k as SortMode }),
      options: SORT_OPTIONS,
    },
  ];

  const chips: FilterChip[] = [
    ...(prefs.creator ? [{
      key: 'creator',
      label: `Created by ${creatorName(prefs.creator)}`,
      onClear: () => updatePrefs({ creator: null }),
    }] : []),
    ...(prefs.agent ? [{
      key: 'agent',
      label: prefs.agent === 'assigned' ? 'Has an agent' : 'No agent',
      onClear: () => updatePrefs({ agent: null }),
    }] : []),
    ...(prefs.category ? [{
      key: 'category',
      label: CATEGORY_LABEL[prefs.category],
      onClear: () => updatePrefs({ category: null }),
    }] : []),
    ...(!isAll && channels.length > 1 && onSelectChannel ? [{
      key: 'channel',
      label: `#${channelNameById.get(activeChannelId) ?? 'channel'}`,
      onClear: () => onSelectChannel('all'),
    }] : []),
  ];

  return (
    <div className="flex flex-col h-full">
      <div className="flex-1 relative min-h-0 overflow-hidden">
        <div className="relative z-10 flex h-full min-w-0">
        {/* The list (and its toolbar) */}
        <div
          className={splitDetail
            ? 'flex w-[26rem] shrink-0 flex-col border-r border-slate-700/70 bg-slate-900 xl:w-[30rem]'
            : 'flex min-w-0 flex-1 flex-col bg-slate-900'}
        >
          {/* Search and New ticket; then the tabs, Group and the filter; then what narrows the list. */}
          <div className="relative z-10 shrink-0 border-b border-slate-700/70 px-3 pt-3">
            <div className="flex items-center gap-2">
              <SearchBox value={searchQuery} onChange={setSearchQuery} placeholder="Search tickets" />
              <button
                type="button"
                onClick={openCreatePanel}
                className={`${PRIMARY_BUTTON} ml-auto shrink-0`}
                title="New ticket"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden />
                <span>New ticket</span>
              </button>
            </div>
            <div className="mt-2 flex items-center gap-1">
              <TicketTabs
                view={view}
                counts={viewCounts}
                onChange={(v) => { setSearchQuery(''); updatePrefs({ view: v }); }}
              />
              <div className="ml-auto flex items-center gap-0.5">
                <GroupByMenu value={groupBy} options={groupByOptions} onChange={(by) => updatePrefs({ groupBy: by })} />
                <FilterMenu sections={filterSections} narrowing={chips.length > 0} />
              </div>
            </div>
            {(chips.length > 0 || searching) && (
              <div className="flex flex-wrap items-center gap-1.5 pb-2.5 pt-0.5">
                {searching && <span className="text-[12px] text-slate-400">Searching every tab</span>}
                <FilterChips chips={chips} />
              </div>
            )}
          </div>

          <div ref={listScrollRef} className="flex-1 overflow-y-auto" data-testid="ticket-list">
            {rows.length === 0 ? (
              // Beside the reading pane, the pane says why the list is empty.
              !splitDetail && emptyState
            ) : (
              <ul className="relative" style={{ height: rowVirtualizer.getTotalSize() }}>
                {rowVirtualizer.getVirtualItems().map((vItem) => {
                  const row = rows[vItem.index];
                  if (!row) return null;
                  if (row.kind === 'header') {
                    const { label, icon } = groupHeading(row.key);
                    const folded = collapsed.has(row.key);
                    return (
                      <li
                        key={vItem.key}
                        data-index={vItem.index}
                        ref={rowVirtualizer.measureElement}
                        className="absolute left-0 top-0 w-full"
                        style={{ transform: `translateY(${vItem.start}px)` }}
                      >
                        <button
                          type="button"
                          data-testid="ticket-group"
                          data-group={row.key}
                          aria-expanded={view ? !folded : true}
                          disabled={!view}
                          onClick={() => toggleGroup(row.key)}
                          className="flex h-[34px] w-full items-center gap-2 border-b border-slate-800 bg-slate-900 px-3 text-left text-xs font-medium text-slate-300 transition-colors hover:bg-slate-800/60 disabled:cursor-default disabled:hover:bg-slate-900"
                        >
                          <ChevronRight
                            className={`h-3.5 w-3.5 shrink-0 text-slate-500 transition-transform motion-reduce:transition-none ${folded ? '' : 'rotate-90'}`}
                            aria-hidden
                          />
                          {icon && <span className="flex shrink-0 items-center">{icon}</span>}
                          <span className="min-w-0 truncate">{label}</span>
                          <span className="tabular-nums text-slate-500">{row.count}</span>
                        </button>
                      </li>
                    );
                  }
                  const todo = row.todo;
                  return (
                    <li
                      key={vItem.key}
                      data-index={vItem.index}
                      ref={rowVirtualizer.measureElement}
                      className="absolute left-0 top-0 w-full border-b border-slate-800"
                      style={{ transform: `translateY(${vItem.start}px)` }}
                    >
                      <TodoItem
                        todo={todo}
                        stage={row.stage}
                        agent={row.agent}
                        showStage={groupBy !== 'stage'}
                        isAdmin={isAdmin}
                        isOwner={!!userId && todo.createdBy === userId}
                        isSelected={selectedTodoId === todo.id}
                        activityCount={todoActivityCounts.get(todo.id) ?? 0}
                        commentCount={todoCommentCounts.get(todo.id) ?? 0}
                        creatorDisplayName={
                          (todo.createdBy && memberMap.get(todo.createdBy)?.name) ||
                          todo.createdByName ||
                          undefined
                        }
                        creatorAvatarUrl={
                          todo.createdBy ? memberMap.get(todo.createdBy)?.avatarUrl ?? null : null
                        }
                        creatorIsMember={
                          todo.createdByType === 'member' ||
                          (!!todo.createdBy && memberMap.has(todo.createdBy))
                        }
                        currentUserId={userId}
                        onUpvote={() => toggleUpvote(todo.id)}
                        onClick={() => { setSelectedTodoId(todo.id); setShowCreatePanel(false); }}
                        onAssign={() => startJob(todo)}
                        onDelete={() => deleteTodo(todo.id)}
                        onArchive={() => updateTodo(todo.id, { isArchived: !todo.isArchived })}
                        onStatusChange={(status) => handleStatusChangeWithPrompt(todo.id, status)}
                        onMove={isAdmin && otherTodoChannels.length > 0 ? (targetChannelId) => handleMoveTodo(todo.id, targetChannelId) : undefined}
                        otherTodoChannels={otherTodoChannels}
                        onSelectJob={onSelectJob}
                        canDrag={canDrag}
                        isDragging={dragId === todo.id}
                        isDragOver={dragOverId === todo.id}
                        onDragStart={() => handleDragStart(todo.id)}
                        onDragOver={() => handleDragOver(todo.id)}
                        onDragEnd={handleDragEnd}
                        onDragCancel={handleDragCancel}
                        timestampMode={sortMode === 'updated' ? 'updated' : 'created'}
                        channelName={isAll && channels.length > 1 && groupBy !== 'channel' ? channelNameById.get(todo.channelId) : undefined}
                        onChannelClick={isAll && onSelectChannel ? (cid) => onSelectChannel(cid) : undefined}
                      />
                    </li>
                  );
                })}
              </ul>
            )}
            {hasMoreSettled && (
              <div className="flex justify-center py-3">
                <button
                  type="button"
                  onClick={loadMoreSettled}
                  disabled={loadingMore}
                  className="text-xs text-slate-400 hover:text-slate-200 disabled:opacity-50"
                >
                  {loadingMore ? 'Loading…' : `Load older (${missingInView} more)`}
                </button>
              </div>
            )}
          </div>
        </div>

        {/* The open ticket, beside the list. */}
        {splitDetail && (
          <div className="min-w-0 flex-1" data-testid="todo-detail-pane">
            {detailPanel ?? (rows.length === 0 && (
              <div className="flex h-full items-center justify-center">{emptyState}</div>
            ))}
          </div>
        )}
        </div>

        {/* New task — and, without the side pane, the open task — in a modal. */}
        <TodoModalShell
          open={showCreatePanel || (!splitDetail && !!selectedTodo)}
          suspended={!paneVisible}
          onClose={handleModalShellClose}
          backdropCloses={!(showCreatePanel && createPanelDirty)}
          fitContent={showCreatePanel}
        >
          {showCreatePanel ? (
            <CreateTodoPanel
              onClose={requestCloseCreatePanel}
              onCreate={handleCreateTodo}
              onCreateAndAssign={isAdmin ? handleCreateAndAssignTodo : undefined}
              initialDescription={initialDescription}
              projectName={currentProjectName}
              projectId={projectId}
              defaultVisibility={createTargetChannel?.todoConfig?.defaultVisibility ?? 'private'}
              worktreeAvailable={worktreeAvailable}
              githubConnected={githubConnected}
              onConnectGithub={connectGithub}
              onDirtyChange={setCreatePanelDirty}
              channelOptions={channelOptions}
              defaultChannelId={isAll ? channelIds[0] : undefined}
              onTargetChannelChange={isAll ? setCreateTargetChannelId : undefined}
            />
          ) : splitDetail ? null : detailPanel}
        </TodoModalShell>
      </div>
      {discardConfirmOpen && (
        <DiscardCreateTodoConfirm
          onCancel={() => setDiscardConfirmOpen(false)}
          onConfirm={() => { discardFormDraft('todo'); closeCreatePanel(); }}
        />
      )}
      {terminateJobPrompt && (
        <TerminateJobPrompt
          statusLabel={terminateJobPrompt.statusLabel}
          onKeepRunning={() => setTerminateJobPrompt(null)}
          onCloseJob={() => { void endJob(terminateJobPrompt.jobId); setTerminateJobPrompt(null); }}
        />
      )}
    </div>
  );
};


export default TodoView;
