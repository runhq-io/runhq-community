import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { createPortal } from 'react-dom';
import type { Todo, AgentEntity, TodoAttachment } from '@runhq/server-protocol';
import type { ActivityLogEntry, ActivityType } from '@runhq/server-protocol';
import { useTodoStore } from '../stores/todoStore';
import { useChannelStore } from '@runhq/ui';
import { useConnectionStore } from '@runhq/ui';
import { useJobStore, useMayManageJob } from '@runhq/ui';
import { useProjectStore } from '@runhq/ui';
import { isDeployedStatus, makeDeployedStatus, todoStatusRank, isRejectableStatus } from '@runhq/server-protocol';
import { useProjectGithub } from '../hooks/useProjectGithub';
import { useLiveBranchPr } from '../hooks/useLiveBranchPr';
import { usePrMerge, usePrMergeStore, runPrMerge, useMergeBusyLabel } from '../stores/prMergeStore';
import { usePrAudit } from '../hooks/usePrAudit';
import { isAutoAuditPending } from './github/autoAuditPending';
import { PrAuditChip } from './github/PrAuditBadge';
import { MergeButton, AlreadyMergedChip, MergeStatusHint, MergeStatusPendingChip, mergeErrorIsConflict } from './github/MergeButton';
import { useMarkPrReady } from '../hooks/useMarkPrReady';
import { shouldShowMergeHint } from './jobPrStatus';
import { JobPreviewControl, jobPreviewAvailable } from './JobPreviewControl';
import { JobHeaderMenu, type JobHeaderMenuItem } from './JobHeaderMenu';
import { BaseSyncChip } from './github/BaseSyncFeedback';
import { useBaseBranchSyncStore, standingAlertIn } from '../stores/baseBranchSyncStore';
import { runConflictResolution, serverSupportsGithubJobDispatch, shouldOfferConflictResolutionJob } from '../hooks/resolveConflicts';
import { useServerStatusStore } from '@runhq/ui';
import { useOpenPullRequest } from '../pages/useOpenPullRequest';
import { useServerHomeNav } from '../pages/useServerHomeNav';
import { taskSharePath } from '../utils/taskLink';
import { copyShareLink } from '../lib/shareLink';
import { parseAutoAssignOutcome, type AutoAssignOutcomeView, type AutoAssignStatus } from '../lib/autoAssignOutcome';
import { AgentSprite } from './AgentSprite';
import { buildTodoStatusOptions, StatusOptionRow, STATUS_MENU_CLASS, ticketStatusTone, todoStatusMeta, type DeployEnvLite } from './TodoView.constants';
import { StatusChangeActivity } from './StatusChangeActivity';
import { TodoAttachmentThumb, AttachmentLightbox } from './TodoView';
import { EditorButton, PRIMARY_BUTTON, SECONDARY_BUTTON, StatusChip } from './users/crmControls';
import { useHasOwnBrowser } from '../hooks/useRemoteBrowsers';
import { useBrowserJobMember } from './remoteBrowser/jobAccess';
import { messageTime } from '@/lib/messageTime';
import {
  Plus,
  Bot,
  ArrowUp,
  CheckCircle,
  XCircle,
  Clock,
  X,
  Send,
  MessageSquare,
  Play,
  UserX,
  Archive,
  ChevronDown,
  ChevronRight,
  Paperclip,
  ExternalLink,
  ArrowRightLeft,
  Trash2,
  Pin,
  Link2,
  Download,
  FolderOpen,
  Activity,
  Pencil,
  Globe,
  Lock,
  GitPullRequest,
  GitBranch,
  Loader,
  Wrench,
  Copy as CopyIcon,
  ShieldAlert,
  AlertTriangle,
  Rocket,
  Ban,
  RefreshCw,
} from 'lucide-react';

// Stable empty reference so the project-store selector never returns a fresh
// array (which would re-render every tick).
const EMPTY_ENVIRONMENTS: DeployEnvLite[] = [];

function isLocalWorkspaceAttachment(att: TodoAttachment): boolean {
  return !att.storageProvider || att.storageProvider === 'workspace-local';
}

const ACTIVITY_ICONS: Partial<Record<ActivityType, React.ReactNode>> = {
  task_created: <Plus className="w-3 h-3" />,
  status_change: <ArrowRightLeft className="w-3 h-3" />,
  agent_assigned: <Bot className="w-3 h-3" />,
  agent_unassigned: <Bot className="w-3 h-3" />,
  task_archived: <Archive className="w-3 h-3" />,
  task_unarchived: <Archive className="w-3 h-3" />,
  task_deleted: <Trash2 className="w-3 h-3" />,
  branch_pushed: <GitBranch className="w-3 h-3" />,
  pr_linked: <GitPullRequest className="w-3 h-3" />,
  agent_update: <MessageSquare className="w-3 h-3" />,
  coder_followup: <Wrench className="w-3 h-3" />,
};

function renderActivityEntry(entry: ActivityLogEntry, memberNameMap: Map<string, string>, environments: DeployEnvLite[]): React.ReactNode {
  const actor = (entry.createdBy && memberNameMap.get(entry.createdBy)) || entry.createdByName || 'Someone';

  switch (entry.type) {
    case 'status_change':
      return <StatusChangeActivity actor={actor} entry={entry} environments={environments} />;
    case 'agent_assigned':
      return <span>{actor} assigned <span className="text-slate-200">{entry.metadata?.agentName}</span></span>;
    case 'agent_unassigned':
      return <span>{actor} unassigned <span className="text-slate-200">{entry.metadata?.agentName}</span></span>;
    case 'task_created':
      return <span>{actor} created this task</span>;
    case 'task_archived':
      return <span>{actor} archived this task</span>;
    case 'task_unarchived':
      return <span>{actor} unarchived this task</span>;
    case 'task_deleted':
      return <span>{actor} deleted this task</span>;
    case 'branch_pushed':
      return <span>Pushed <span className="font-mono text-slate-200">{entry.metadata?.branch || 'branch'}</span></span>;
    case 'agent_update':
      // Agent-authored, screened, public-facing status update. The content is
      // already plain-language prose cleared by the status-update gate.
      return <span><span className="text-slate-200">{actor}</span> posted an update: {entry.content}</span>;
    case 'coder_followup': {
      // A fix / conflict-resolution was dispatched onto the coder. The trigger
      // (auto vs manual) is the point of this log, so it leads the sentence.
      const auto = entry.metadata?.trigger === 'auto';
      const lead = auto
        ? <span className="text-slate-200">Automatically</span>
        : <span>{actor} <span className="text-slate-200">manually</span></span>;
      if (entry.metadata?.kind === 'resolve_conflicts') {
        const base = typeof entry.metadata?.baseBranch === 'string' ? entry.metadata.baseBranch : null;
        return <span>{lead} started resolving merge conflicts{base ? <> with <span className="font-mono text-slate-200">{base}</span></> : null}</span>;
      }
      const count = typeof entry.metadata?.issueCount === 'number' ? entry.metadata.issueCount : null;
      const findings = count != null ? `${count} audit finding${count === 1 ? '' : 's'}` : 'the audit findings';
      return <span>{lead} started fixing {findings}</span>;
    }
    case 'pr_linked': {
      const number = entry.metadata?.number;
      const url = httpUrlOrNull(entry.metadata?.url);
      const label = number ? `Pull request #${number}` : 'Pull request';
      return (
        <span>
          Opened{' '}
          {url ? (
            <a href={url} target="_blank" rel="noopener noreferrer" className="text-blue-300 hover:text-blue-200">{label}</a>
          ) : (
            <span className="text-slate-200">{label}</span>
          )}
        </span>
      );
    }
    default:
      // Any unhandled type still renders its server-provided summary instead of
      // a blank row (e.g. future activity types added to the protocol).
      return entry.content ? <span>{entry.content}</span> : null;
  }
}

/**
 * `value` as an http(s) URL fit for a link, or null. Task metadata can come
 * from anyone who files a ticket (the widget's reporter context), and React
 * does not block a `javascript:` href.
 */
function httpUrlOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : null;
  } catch {
    return null; // malformed URL — render as plain text
  }
}

const BrowserContextSection: React.FC<{ metadata: Record<string, unknown> }> = ({ metadata }) => {
  const [expanded, setExpanded] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const [showErrors, setShowErrors] = useState(false);

  const url = typeof metadata.url === 'string' ? metadata.url : null;
  const urlHref = httpUrlOrNull(url);
  const referrer = typeof metadata.referrer === 'string' ? metadata.referrer : null;
  const userAgent = typeof metadata.userAgent === 'string' ? metadata.userAgent : null;
  const viewport = metadata.viewport as { width: number; height: number } | undefined;
  const screenSize = metadata.screenSize as { width: number; height: number } | undefined;
  const locale = typeof metadata.locale === 'string' ? metadata.locale : null;
  const timestamp = typeof metadata.timestamp === 'string' ? metadata.timestamp : null;
  const consoleLogs = Array.isArray(metadata.consoleLogs) ? metadata.consoleLogs as Array<{ level: string; message: string; ts: string }> : [];
  const errors = Array.isArray(metadata.errors) ? metadata.errors as Array<{ type: string; message: string; source?: string; line?: number; col?: number; stack?: string; ts: string }> : [];

  const logLevelColor: Record<string, string> = {
    error: 'text-rose-300',
    warn: 'text-amber-300',
    info: 'text-blue-300',
    log: 'text-slate-400',
  };

  return (
    <div>
      <button
        type="button"
        aria-expanded={expanded}
        className="flex items-center gap-2 w-full px-4 py-3 text-xs font-medium text-slate-300 hover:text-slate-100 transition-colors"
        onClick={() => setExpanded(!expanded)}
      >
        <Globe className="w-3.5 h-3.5 text-slate-400" />
        Reporter's browser
        {expanded ? <ChevronDown className="ml-auto w-3.5 h-3.5 text-slate-400" /> : <ChevronRight className="ml-auto w-3.5 h-3.5 text-slate-400" />}
      </button>

      {expanded && (
        <div className="px-4 pb-3 space-y-1.5 text-xs text-slate-300">
          {url && (
            <div className="flex gap-2">
              <span className="text-slate-400 shrink-0 w-16">URL</span>
              {urlHref
                ? <a href={urlHref} target="_blank" rel="noopener noreferrer" className="text-blue-300 hover:text-blue-200 truncate">{url}</a>
                : <span className="truncate">{url}</span>}
            </div>
          )}
          {referrer && (
            <div className="flex gap-2">
              <span className="text-slate-400 shrink-0 w-16">Referrer</span>
              <span className="truncate">{referrer}</span>
            </div>
          )}
          {userAgent && (
            <div className="flex gap-2">
              <span className="text-slate-400 shrink-0 w-16">Browser</span>
              <span className="truncate">{userAgent}</span>
            </div>
          )}
          {(viewport || screenSize) && (
            <div className="flex gap-2">
              <span className="text-slate-400 shrink-0 w-16">Display</span>
              <span>
                {viewport ? `${viewport.width}\u00d7${viewport.height}` : ''}
                {viewport && screenSize ? ' \u00b7 ' : ''}
                {screenSize ? `Screen ${screenSize.width}\u00d7${screenSize.height}` : ''}
              </span>
            </div>
          )}
          {locale && (
            <div className="flex gap-2">
              <span className="text-slate-400 shrink-0 w-16">Locale</span>
              <span>{locale}</span>
            </div>
          )}
          {timestamp && (
            <div className="flex gap-2">
              <span className="text-slate-400 shrink-0 w-16">Sent</span>
              <span>{new Date(timestamp).toLocaleString()}</span>
            </div>
          )}

          {consoleLogs.length > 0 && (
            <div className="mt-2">
              <button
                className="flex items-center gap-1 text-xs text-slate-400 hover:text-slate-300"
                onClick={() => setShowLogs(!showLogs)}
              >
                {showLogs ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                Console ({consoleLogs.length})
              </button>
              {showLogs && (
                <div className="mt-1 max-h-48 overflow-y-auto rounded bg-slate-900/60 p-2 font-mono text-[11px] space-y-0.5">
                  {consoleLogs.map((log: any, i: number) => (
                    <div key={i} className={logLevelColor[log.level] || 'text-slate-400'}>
                      <span className="text-slate-500 mr-1.5">[{log.level}]</span>
                      {log.message}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {errors.length > 0 && (
            <div className="mt-2">
              <button
                className="flex items-center gap-1 text-xs text-rose-300 hover:text-rose-200"
                onClick={() => setShowErrors(!showErrors)}
              >
                {showErrors ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                Errors ({errors.length})
              </button>
              {showErrors && (
                <div className="mt-1 max-h-48 overflow-y-auto rounded bg-slate-900/60 p-2 font-mono text-[11px] space-y-1.5">
                  {errors.map((err: any, i: number) => (
                    <div key={i} className="text-rose-300">
                      <div>{err.message}</div>
                      {err.source && (
                        <div className="text-slate-400 ml-2">
                          at {err.source}{err.line != null ? `:${err.line}` : ''}{err.col != null ? `:${err.col}` : ''}
                        </div>
                      )}
                      {err.stack && (
                        <pre className="text-slate-400 ml-2 whitespace-pre-wrap text-[11px]">{err.stack}</pre>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

// Auto-assign outcome row — answers "why was (or wasn't) this widget ticket
// auto-handled?" for the owner. The BE records every outcome on
// metadata.autoAssign; this is the surfacing the data was recorded for.
const AutoAssignSection: React.FC<{
  outcome: AutoAssignOutcomeView;
  agents: AgentEntity[];
  duplicateTodo?: Todo | null;
  onSelectTodo?: (todoId: string) => void;
}> = ({ outcome, agents, duplicateTodo, onSelectTodo }) => {
  const agentName = outcome.agentId
    ? agents.find((a) => a.id === outcome.agentId)?.name ?? outcome.agentId
    : null;

  const duplicateRef = duplicateTodo ? (
    onSelectTodo ? (
      <button
        type="button"
        onClick={() => onSelectTodo(duplicateTodo.id)}
        className="text-blue-300 hover:text-blue-200 truncate max-w-[16rem] text-left"
        title={duplicateTodo.title}
      >
        {duplicateTodo.title}
      </button>
    ) : (
      <span className="text-slate-300 truncate max-w-[16rem]" title={duplicateTodo.title}>{duplicateTodo.title}</span>
    )
  ) : (
    <span className="text-slate-400">an existing ticket{outcome.duplicateOf ? ` (${outcome.duplicateOf.slice(0, 8)})` : ''}</span>
  );

  const view: Record<AutoAssignStatus, { icon: React.ReactNode; body: React.ReactNode }> = {
    assigned: {
      icon: <Bot className="w-3.5 h-3.5 text-emerald-300" />,
      body: <span>Auto-assigned{agentName && <> to <span className="text-slate-100">{agentName}</span></>}</span>,
    },
    skipped_duplicate: {
      icon: <CopyIcon className="w-3.5 h-3.5 text-amber-300" />,
      body: <span className="inline-flex items-baseline gap-1 min-w-0">Skipped — duplicate of {duplicateRef}</span>,
    },
    needs_clarification: {
      icon: <MessageSquare className="w-3.5 h-3.5 text-blue-300" />,
      body: <span>Waiting on reporter — clarifying questions pending</span>,
    },
    skipped_unsafe: {
      icon: <ShieldAlert className="w-3.5 h-3.5 text-rose-300" />,
      body: <span>Blocked — content flagged by the safety guard</span>,
    },
    skipped_no_agent: {
      icon: <Bot className="w-3.5 h-3.5 text-slate-400" />,
      body: <span>Skipped — no matching agent for this request</span>,
    },
    skipped_anon: {
      icon: <Lock className="w-3.5 h-3.5 text-slate-400" />,
      body: <span>Not auto-assigned — anonymous reporter</span>,
    },
    skipped_unauthorized: {
      icon: <Lock className="w-3.5 h-3.5 text-amber-300" />,
      body: <span>Awaiting assignment — reporter can't assign agents</span>,
    },
    skipped_unreviewed_attachments: {
      icon: <Lock className="w-3.5 h-3.5 text-amber-300" />,
      body: <span>Voted in — awaiting assignment: has attachments from a reporter who can't assign agents</span>,
    },
    failed: {
      icon: <AlertTriangle className="w-3.5 h-3.5 text-rose-300" />,
      body: <span>Auto-assign failed — check server logs</span>,
    },
  };

  const { icon, body } = view[outcome.status];

  return (
    <div className="px-4 py-3">
      <div className="flex items-center gap-2 text-xs">
        {icon}
        <span className="text-slate-400 shrink-0">Auto-assign</span>
        <span className="text-slate-200 min-w-0 truncate">{body}</span>
        {outcome.at && (
          <EntryTime at={outcome.at} className="ml-auto shrink-0" />
        )}
      </div>
      {outcome.status === 'skipped_unsafe' && outcome.reasons.length > 0 && (
        <ul className="mt-1.5 ml-[1.375rem] space-y-0.5 text-xs text-slate-400 list-disc list-inside">
          {outcome.reasons.map((r, i) => <li key={i}>{r}</li>)}
        </ul>
      )}
    </div>
  );
};

const validTime = (at: number | string): boolean => Number.isFinite(new Date(at).getTime());

/** When an activity entry happened: short ("Thu 2:10 PM"), the full date on hover. */
const EntryTime: React.FC<{ at: number | string; className?: string }> = ({ at, className = '' }) =>
  validTime(at) ? (
    <time dateTime={new Date(at).toISOString()} title={new Date(at).toLocaleString()} className={`tabular-nums ${className}`}>
      {messageTime(at)}
    </time>
  ) : null;

/** The one destructive action of a confirm: End job, Reject job. */
const DANGER_BUTTON =
  'inline-flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-rose-300 px-3.5 text-xs font-semibold text-slate-950 transition-colors hover:bg-rose-200 disabled:cursor-not-allowed disabled:opacity-40';

/** A small confirm over the panel: a question, what to know, the choices. */
const ConfirmDialog: React.FC<{ title: string; onCancel: () => void; children: React.ReactNode }> = ({ title, onCancel, children }) => (
  <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60" onClick={onCancel}>
    <div
      role="alertdialog"
      aria-modal="true"
      aria-label={title}
      className="text-roomy mx-4 w-full max-w-md rounded-xl border border-slate-700 bg-slate-800 p-5 shadow-2xl"
      onClick={(e) => e.stopPropagation()}
    >
      <h3 className="mb-2 text-[15px] font-semibold text-slate-100">{title}</h3>
      {children}
    </div>
  </div>
);

const ConfirmDialogFooter: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="mt-5 flex justify-end gap-2">{children}</div>
);

const StatusDropdown: React.FC<{
  todo: Todo;
  isAdmin: boolean;
  environments: DeployEnvLite[];
  onStatusChange?: (newStatus: string) => void;
}> = ({ todo, isAdmin, environments, onStatusChange }) => {
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const updateTodo = useTodoStore((s) => s.updateTodo);
  const style = todoStatusMeta(todo.status, environments);
  const options = buildTodoStatusOptions(environments);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  const handleStatusChange = async (newStatus: string) => {
    setOpen(false);
    if (newStatus !== todo.status) {
      if (onStatusChange) {
        onStatusChange(newStatus);
      } else {
        await updateTodo(todo.id, { status: newStatus });
      }
    }
  };

  const chip = <StatusChip tone={ticketStatusTone(todo.status)}>{style.label}</StatusChip>;

  // Read-only label for non-admins
  if (!isAdmin) return chip;

  return (
    <div className="relative shrink-0" ref={wrapperRef}>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Change status"
        onClick={() => setOpen(!open)}
        className="inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-600 bg-slate-800/60 pl-1.5 pr-2 transition-colors hover:border-slate-500 hover:bg-slate-700/60"
      >
        {chip}
        <ChevronDown className={`h-3.5 w-3.5 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden />
      </button>
      {open && (
        <div className={`absolute top-full right-0 mt-1 z-50 ${STATUS_MENU_CLASS}`}>
          {options.map((s) => (
            <React.Fragment key={s.value}>
              <button
                onClick={() => handleStatusChange(s.value)}
                className={`w-full flex items-center gap-2 px-3 py-1.5 text-sm transition-colors ${
                  s.value === todo.status
                    ? 'bg-slate-600 text-slate-100'
                    : 'text-slate-300 hover:bg-slate-600 hover:text-slate-100'
                }`}
              >
                <StatusOptionRow option={s} />
              </button>
            </React.Fragment>
          ))}
        </div>
      )}
    </div>
  );
};

/** "Local base wasn't updated" by this task's own merge, as its own row under
 *  the header. Only takes space while there is one (see `BaseSyncScope`). */
const BaseSyncStrip: React.FC<{ projectId: string | null | undefined; branch: string | null }> = ({ projectId, branch }) => {
  const standing = useBaseBranchSyncStore((s) => (projectId ? standingAlertIn(s, projectId, { branch }) : null));
  if (!standing) return null;
  return (
    <div className="shrink-0 px-5 py-2 sm:px-6 bg-slate-800/40 border-b border-slate-700/70">
      <BaseSyncChip projectId={projectId} scope={{ branch }} />
    </div>
  );
};

export const TodoDetailPanel: React.FC<{
  todo: Todo;
  agents: AgentEntity[];
  isAdmin: boolean;
  memberNameMap: Map<string, string>;
  onClose: () => void;
  onSelectJob?: (jobId: string) => void;
  /** Start the task's job (opts.remoteBrowser: with the member's own browser; only they instruct it). */
  onAssign?: (todoId: string, opts?: { remoteBrowser?: boolean }) => void;
  onUnassign?: (todoId: string, jobId?: string, terminateJob?: boolean) => void;
  onStatusChange?: (todoId: string, newStatus: string) => void;
  onOpenInChannel?: () => void;
  /** Open another todo's detail (used by the duplicate-of link). */
  onSelectTodo?: (todoId: string) => void;
  /** Resolve a BE canonical task id to its workspace todo (duplicate-of link). */
  findTodoByCanonicalId?: (canonicalTaskId: string) => Todo | undefined;
}> = ({ todo, agents, isAdmin, memberNameMap, onClose, onSelectJob, onAssign, onUnassign, onStatusChange, onOpenInChannel, onSelectTodo, findTodoByCanonicalId }) => {
  // "Use my browser": offered only when the member has a browser connected here, of either kind.
  const hasBrowser = useHasOwnBrowser();
  const [comments, setComments] = useState<ActivityLogEntry[]>([]);
  const [newComment, setNewComment] = useState('');
  const [commentAttachments, setCommentAttachments] = useState<TodoAttachment[]>([]);
  const [uploadingCommentFile, setUploadingCommentFile] = useState(false);
  const [commentUploadProgress, setCommentUploadProgress] = useState(0);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [showUnassignConfirm, setShowUnassignConfirm] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [editingDesc, setEditingDesc] = useState(false);
  const [titleDraft, setTitleDraft] = useState(todo.title);
  const [descDraft, setDescDraft] = useState(todo.description || '');
  const [uploadingImage, setUploadingImage] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [lightboxAttachment, setLightboxAttachment] = useState<TodoAttachment | null>(null);
  const [copiedId, setCopiedId] = useState(false);
  const [dragOverDesc, setDragOverDesc] = useState(false);
  const [shareOutcome, setShareOutcome] = useState<'copied' | 'failed' | null>(null);
  const [showRejectConfirm, setShowRejectConfirm] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [rejecting, setRejecting] = useState(false);
  const [attCtxMenu, setAttCtxMenu] = useState<{ x: number; y: number; attachment: TodoAttachment; index: number } | null>(null);
  const [attDragIdx, setAttDragIdx] = useState<number | null>(null);
  const [attDragOverIdx, setAttDragOverIdx] = useState<number | null>(null);
  const [resolvingConflicts, setResolvingConflicts] = useState(false);
  const [openingPr, setOpeningPr] = useState(false);
  const [openPrError, setOpenPrError] = useState<string | null>(null);
  const commentsEndRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const commentFileInputRef = useRef<HTMLInputElement>(null);
  const commentTextareaRef = useRef<HTMLTextAreaElement>(null);
  const pickingFileRef = useRef(false);
  const updateTodo = useTodoStore((s) => s.updateTodo);
  const deleteTodo = useTodoStore((s) => s.deleteTodo);
  const wsId = useConnectionStore((s) => s.serverId);
  // Canonical "open a job" navigation (select project + Jobs tab + job + URL).
  const homeNav = useServerHomeNav(wsId ?? undefined);
  const { open: openPullRequest, openBranch } = useOpenPullRequest();

  // Derive the owning project from the todo's channel (the file's existing
  // convention — todo.projectId is deprecated).
  const projectId = useChannelStore((s) => s.channels.get(todo.channelId)?.projectId) ?? null;

  // Deploy environments for the owning project drive the per-env "Deployed → <env>"
  // rows in the status picker and the "Mark as shipped" target.
  const environments = useProjectStore((s) =>
    (projectId ? s.projects.get(projectId)?.deployConfig?.environments : undefined) ?? EMPTY_ENVIRONMENTS,
  ) as DeployEnvLite[];

  // If this task's coder job ran on a git branch and a pull request was opened
  // for that branch, surface a clickable link to the in-app Pull Requests tab.
  const job = useJobStore((s) => (todo.jobId ? s.jobs.get(todo.jobId) : undefined));
  const jobInstructable = useBrowserJobMember(job).mayInstruct;
  const gitBranch = job?.gitBranch ?? null;
  const { link, loading: linkLoading, mergePullRequest, requestConflictResolution, requestAuditFix } = useProjectGithub(projectId ?? '');
  const canDispatchGithubJob = useServerStatusStore((s) => serverSupportsGithubJobDispatch(s.features));
  const [fixingAudit, setFixingAudit] = useState(false);
  const [fixAuditError, setFixAuditError] = useState<string | null>(null);

  // Keep the branch's PR state + "already merged into base" signal live, so the
  // Merge button reflects merges done elsewhere (GitHub, `gh`, a direct push or
  // cherry-pick) without a manual refresh. Backed by the project-scoped
  // branch-status store — see useLiveBranchPr.
  const { pr, markMerged, mergedIntoBase, conflictsWithBase, ahead, prsPending, statusLoading, mergeControlsReady, refresh: refreshBranchPr, probeConflicts } = useLiveBranchPr({
    projectId,
    gitBranch,
  });

  // The merge's in-flight flag and last failure, keyed by the PULL REQUEST
  // rather than by this panel — which is reused across tasks, so view-local
  // state used to be thrown away (spinner and all) the moment the user looked at
  // another task mid-merge. See `prMergeStore`.
  const mergeRef = useMemo(
    () => ({ serverId: wsId, projectId: projectId ?? '', prNumber: pr?.number ?? 0 }),
    [wsId, projectId, pr?.number],
  );
  const { merging, mergedBy, error: mergeError } = usePrMerge(mergeRef);
  // Same PR, same words as the job header — see useMergeBusyLabel.
  const mergeBusyLabel = useMergeBusyLabel(mergedBy);
  // The one-click un-draft beside a draft-locked Merge button — same rule and
  // same write as the job header's, so a task stuck at Done + draft PR has a way
  // out from this panel too (its status dropdown ignores re-picking Done).
  const markPrReady = useMarkPrReady(todo, !!pr?.isDraft);
  const setMergeError = useCallback(
    (message: string | null) => usePrMergeStore.getState().setError(mergeRef, message),
    [mergeRef],
  );
  // A stored refusal stops being true once the PR lands (merged here, on GitHub,
  // or by a direct push) — gate it on the same signals the Merge button uses.
  const showMergeError = !!mergeError && !mergedIntoBase && pr?.state === 'open';

  // Live AI-audit status for this PR, shown next to the "PR #N" chip.
  const { audit: prAudit, loaded: prAuditLoaded, refresh: refreshAudit } = usePrAudit(projectId, pr?.number ?? null);

  // Manual "refresh merge status" — re-reads merge-ability + the stored audit on
  // demand (mirrors the job header's refresh; see JobView.handleRefreshStatus).
  const [refreshingStatus, setRefreshingStatus] = useState(false);
  const handleRefreshStatus = () => {
    setRefreshingStatus(true);
    refreshBranchPr();
    refreshAudit();
    window.setTimeout(() => setRefreshingStatus(false), 600);
  };

  // "Fix issues" from the audit chip popover — reopen the PR's coder without a
  // trip to the Pull Requests tab. Opens the coder's job so the user can watch
  // it work the findings (the task panel itself is a transient overlay).
  const handleFixAudit = async () => {
    if (!pr) return;
    setFixingAudit(true);
    setFixAuditError(null);
    try {
      const result = await requestAuditFix(pr.number);
      if (result && 'needsAgent' in result) {
        setFixAuditError('No agent is assigned to this pull request — open it in the Git tab to assign one.');
        return;
      }
      if (result && 'jobId' in result && projectId) {
        homeNav?.onOpenJobById(projectId, result.jobId);
        onClose();
      }
    } catch (err) {
      setFixAuditError(err instanceof Error ? err.message : 'Could not start the fix');
    } finally {
      setFixingAudit(false);
    }
  };

  // Spin up the coder to rebase the branch and resolve its conflicts with base.
  const handleResolveConflicts = async () => {
    if (!pr || !gitBranch) return;
    setResolvingConflicts(true);
    await runConflictResolution(
      () => requestConflictResolution(pr.number, gitBranch, pr.baseRef || undefined),
      {
        wsId,
        setError: setMergeError,
        // Open the coder's job so the user can watch it work — on the canonical
        // job route (right project every time), not the bare-channel navigation
        // that resolved to an unrelated project when the channel wasn't loaded.
        navigateToCoder: ({ jobId }) => {
          if (projectId) homeNav?.onOpenJobById(projectId, jobId);
        },
      },
    );
    setResolvingConflicts(false);
  };

  // The row the list holds carries no body (see todoStore): fetch it on open.
  // Until it lands the panel shows the preview and offers no edit, so a draft
  // can never be seeded from a preview and saved over the real body.
  const ensureTodoBody = useTodoStore((s) => s.ensureTodoBody);
  const bodyLoaded = todo.description !== undefined;
  useEffect(() => {
    if (!bodyLoaded) void ensureTodoBody(todo.id);
  }, [todo.id, bodyLoaded, ensureTodoBody]);
  useEffect(() => {
    if (bodyLoaded && !editingDesc) setDescDraft(todo.description || '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bodyLoaded, todo.id]);

  // Sync drafts when switching between todos
  useEffect(() => {
    setTitleDraft(todo.title);
    setDescDraft(todo.description || '');
    setEditingTitle(false);
    setEditingDesc(false);
  }, [todo.id]);

  const saveTitle = async () => {
    const trimmed = titleDraft.trim();
    if (trimmed && trimmed !== todo.title) {
      await updateTodo(todo.id, { title: trimmed });
    } else {
      setTitleDraft(todo.title);
    }
    setEditingTitle(false);
  };

  const saveDesc = async () => {
    if (pickingFileRef.current) return;
    const trimmed = descDraft.trim();
    if (trimmed !== (todo.description || '')) {
      await updateTodo(todo.id, { description: trimmed || undefined });
    } else {
      setDescDraft(todo.description || '');
    }
    setEditingDesc(false);
  };

  const handleFileUpload = async (files: File[]) => {
    setUploadingImage(true);
    setUploadProgress(0);
    const results = [];
    for (const file of files) {
      const result = await window.server.todos.uploadFile(file, file.name, (pct) => setUploadProgress(pct));
      if (result) results.push(result);
    }
    if (results.length > 0) {
      const current = todo.attachments || [];
      await updateTodo(todo.id, { attachments: [...current, ...results] });
    }
    setUploadingImage(false);
  };

  const handleRemoveAttachment = async (index: number) => {
    const current = todo.attachments || [];
    await updateTodo(todo.id, { attachments: current.filter((_, i) => i !== index) });
  };

  const handleAttDragEnd = () => {
    if (attDragIdx !== null && attDragOverIdx !== null && attDragIdx !== attDragOverIdx) {
      const current = [...(todo.attachments || [])];
      const [moved] = current.splice(attDragIdx, 1);
      current.splice(attDragOverIdx, 0, moved);
      updateTodo(todo.id, { attachments: current });
    }
    setAttDragIdx(null);
    setAttDragOverIdx(null);
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    // If paste originated from the comment textarea, attach to comment instead of todo
    const isCommentFocused = document.activeElement === commentTextareaRef.current;
    const files: File[] = [];
    for (const item of items) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      if (isCommentFocused) {
        handleCommentFileUpload(files);
      } else {
        handleFileUpload(files);
      }
    }
  };

  const handleFileDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOverDesc(false);
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length === 0) return;
    handleFileUpload(files);
  };

  const handleCommentDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length === 0) return;
    handleCommentFileUpload(files);
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    pickingFileRef.current = false;
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;
    handleFileUpload(files);
    e.target.value = '';
  };

  // Reset pickingFile flag when file dialog is cancelled (no change event fires)
  useEffect(() => {
    const resetPickingFile = () => { pickingFileRef.current = false; };
    window.addEventListener('focus', resetPickingFile);
    return () => window.removeEventListener('focus', resetPickingFile);
  }, []);

  const assignedAgent = agents.find(a => a.id === todo.assignedAgentId);

  useEffect(() => {
    setLoading(true);
    (async () => {
      const data = await window.server.todos.listComments(todo.id);
      setComments(data as unknown as ActivityLogEntry[]);
      setLoading(false);
    })();
  }, [todo.id]);

  // Real-time activity updates
  useEffect(() => {
    const todosAny = window.server?.todos as any;
    const unsubCreated = todosAny?.activityLog?.onCreated?.((data: any) => {
      const entry = data.entry as ActivityLogEntry;
      if (entry && entry.todoId === todo.id) {
        setComments(prev => [...prev, entry]);
      }
    });
    const unsubDeleted = todosAny?.activityLog?.onDeleted?.((data: any) => {
      if (data.todoId === todo.id) {
        setComments(prev => prev.filter(c => c.id !== data.entryId));
      }
    });
    return () => { unsubCreated?.(); unsubDeleted?.(); };
  }, [todo.id]);

  useEffect(() => {
    // Only scroll the comments container, not the whole modal
    const el = commentsEndRef.current;
    if (el) {
      const container = el.closest('.overflow-y-auto');
      if (container) container.scrollTop = container.scrollHeight;
    }
  }, [comments.length]);

  // A task and its job are one piece of work: on a task with a job, writing
  // here continues that job — the comment stays on the task, and the same
  // words resume the job's coder in its own conversation, even after the job
  // closed and was archived. Driving a job is its own people's whatever their
  // roles, else `manage_jobs` (the server's rule: requireJobPermission) — and
  // never another member's browser job. The job may be archived, so its row is
  // fetched rather than assumed to be in the store.
  const continuedJob = useJobStore((s) => (todo.jobId ? s.jobs.get(todo.jobId) : undefined));
  useEffect(() => { if (todo.jobId && !continuedJob) void useJobStore.getState().ensureJob(todo.jobId); }, [todo.jobId, continuedJob]);
  const mayManageContinuedJob = useMayManageJob(continuedJob);
  const mayInstructContinuedJob = useBrowserJobMember(continuedJob).mayInstruct;
  const mayDriveJob = mayManageContinuedJob && mayInstructContinuedJob;
  const continuesJob = !!todo.jobId && mayDriveJob;
  /** Why the last message didn't reach (or start) the agent; cleared on the next send. */
  const [jobNotice, setJobNotice] = useState<string | null>(null);
  useEffect(() => { setJobNotice(null); }, [todo.id]);

  const handleSubmitComment = async () => {
    const text = newComment.trim();
    if ((!text && commentAttachments.length === 0) || submitting) return;
    setSubmitting(true);
    setJobNotice(null);
    const attachments = commentAttachments.length > 0 ? commentAttachments : undefined;
    if (continuesJob) {
      const outcome = await window.server.todos.continueJob(todo.id, text, attachments);
      if ('error' in outcome) {
        // Nothing was recorded: keep the draft so it can be sent again.
        setJobNotice(outcome.error);
        setSubmitting(false);
        return;
      }
      setComments(prev => [...prev, outcome.comment]);
      if (!outcome.job.dispatched) {
        setJobNotice(`Saved, but the agent didn't start${outcome.job.error ? ` — ${outcome.job.error}` : ''}.`);
      }
    } else {
      const comment = await window.server.todos.addComment(todo.id, text, attachments);
      if (comment) setComments(prev => [...prev, comment as unknown as ActivityLogEntry]);
    }
    setNewComment('');
    setCommentAttachments([]);
    setSubmitting(false);
  };

  // Reject the ticket: pull it out of development (`→ cancelled`) and fire the
  // rejection economics via the `rejected` flag — the BE refunds every external
  // down-voter their vote and awards each the configured ⭐, and holds up-voters'
  // votes for the penalty window. An optional reason is recorded as a comment so
  // the community can see why. Only reachable while the ticket is still in flight
  // (isRejectableStatus gates the menu item).
  const handleReject = async () => {
    if (rejecting) return;
    setRejecting(true);
    try {
      await updateTodo(todo.id, { status: 'cancelled', rejected: true });
      const reason = rejectReason.trim();
      if (reason) {
        const comment = await window.server.todos.addComment(todo.id, `Rejected — ${reason}`);
        if (comment) setComments(prev => [...prev, comment as unknown as ActivityLogEntry]);
      }
      setShowRejectConfirm(false);
      setRejectReason('');
    } finally {
      setRejecting(false);
    }
  };

  const handleCommentFileUpload = async (files: File[]) => {
    setUploadingCommentFile(true);
    setCommentUploadProgress(0);
    for (const file of files) {
      const result = await window.server.todos.uploadFile(file, file.name, (pct) => setCommentUploadProgress(pct));
      if (result) {
        setCommentAttachments(prev => [...prev, result]);
      }
    }
    setUploadingCommentFile(false);
  };

  const handleCommentFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;
    handleCommentFileUpload(files);
    e.target.value = '';
  };

  // --- The ⋯ menu: everything in the header that is not the merge status or
  // the task status. Same order as the job header's: what you can DO, then the
  // live controls, then what there is to KNOW (JobHeaderMenu rules off between
  // the three). Destructive and moderation commands come last among the actions.
  // "View process" is NOT in here: it is the most-used command, so it sits on
  // the header row as its own button (see below).
  const menuItems: JobHeaderMenuItem[] = [];
  if (pr && projectId && wsId) {
    menuItems.push({
      kind: 'action',
      id: 'view-pr',
      label: `View pull request #${pr.number}`,
      title: `View pull request #${pr.number} (${pr.state}) in Pull Requests`,
      icon: <GitPullRequest className="w-3.5 h-3.5" />,
      // The project's in-app Git tab, deep-linked to this PR's diff.
      onClick: () => { openPullRequest(projectId, pr.number); onClose(); },
    });
  }
  if (gitBranch && projectId && wsId) {
    // The job header's ⋯ menu sends its work rows (PR, commits, refresh,
    // audit, preview) here — Details is where a job's work is looked at.
    menuItems.push({
      kind: 'action',
      id: 'branch',
      label: `View commits on ${gitBranch}`,
      icon: <GitBranch className="w-3.5 h-3.5" />,
      onClick: () => { openBranch(projectId, gitBranch); onClose(); },
    }, {
      kind: 'action',
      id: 'refresh-merge-status',
      label: refreshingStatus ? 'Refreshing merge status…' : 'Refresh merge status',
      icon: <RefreshCw className={`w-3.5 h-3.5 ${refreshingStatus ? 'animate-spin' : ''}`} />,
      onClick: handleRefreshStatus,
      disabled: refreshingStatus,
    });
  }
  // One-click "Mark as shipped" for widget-submitted tickets that are ready to
  // ship: the manual deploy signal the partner sees as the "Shipped" milestone
  // (real-time via SSE). Only from done/reviewed/merged — you don't ship work
  // still in progress. Same status-update path as the status dropdown's
  // deployed option, targeting the last configured environment (or the legacy
  // bare `deployed` when none exist).
  if (isAdmin && todo.sourceType === 'widget'
    && (todo.status === 'done' || todo.status === 'reviewed' || todo.status === 'merged')) {
    menuItems.push({
      kind: 'action',
      id: 'mark-shipped',
      label: 'Mark as shipped',
      title: 'Mark this job as shipped — the submitter sees the “Shipped” milestone',
      icon: <Rocket className="w-3.5 h-3.5" />,
      onClick: () => {
        const shipped = environments.length
          ? makeDeployedStatus(environments[environments.length - 1].id)
          : 'deployed';
        if (onStatusChange) onStatusChange(todo.id, shipped);
        else updateTodo(todo.id, { status: shipped });
      },
    });
  }
  if (isAdmin) {
    const isPublic = todo.visibility === 'public';
    menuItems.push({
      kind: 'action',
      id: 'visibility',
      label: isPublic ? 'Make private' : 'Make public',
      title: isPublic ? 'Public — make private' : 'Private — make public',
      icon: isPublic ? <Lock className="w-3.5 h-3.5" /> : <Globe className="w-3.5 h-3.5" />,
      onClick: () => updateTodo(todo.id, { visibility: isPublic ? 'private' : 'public' }),
    });
  }
  menuItems.push(
    {
      kind: 'action',
      id: 'pin',
      label: todo.isPinned ? 'Unpin' : 'Pin to top',
      icon: <Pin className="w-3.5 h-3.5" />,
      onClick: () => updateTodo(todo.id, { isPinned: !todo.isPinned }),
    },
    {
      kind: 'action',
      id: 'copy-link',
      label: shareOutcome === 'copied' ? 'Copied!' : shareOutcome === 'failed' ? "Couldn't copy" : 'Copy link',
      icon: <Link2 className="w-3.5 h-3.5" />,
      keepOpen: true,
      onClick: () => {
        void copyShareLink(taskSharePath(todo.id)).then((ok) => {
          setShareOutcome(ok ? 'copied' : 'failed');
          setTimeout(() => setShareOutcome(null), 1200);
        });
      },
    },
    {
      kind: 'action',
      id: 'copy-id',
      label: copiedId ? 'Copied!' : 'Copy job ID',
      title: todo.id,
      icon: <CopyIcon className="w-3.5 h-3.5" />,
      keepOpen: true,
      onClick: () => {
        navigator.clipboard?.writeText(todo.id);
        setCopiedId(true);
        window.setTimeout(() => setCopiedId(false), 1200);
      },
    },
  );
  if (isAdmin) {
    menuItems.push(
      {
        kind: 'action',
        id: 'publish',
        label: todo.isPublished ? 'Unpublish' : 'Publish as update',
        icon: <Send className="w-3.5 h-3.5" />,
        onClick: () => updateTodo(todo.id, { isPublished: !todo.isPublished }),
      },
      {
        kind: 'action',
        id: 'comments',
        label: todo.commentsDisabled ? 'Enable comments' : 'Disable comments',
        icon: <MessageSquare className="w-3.5 h-3.5" />,
        onClick: () => updateTodo(todo.id, { commentsDisabled: !todo.commentsDisabled }),
      },
    );
    // Reject — pull the ticket out of development and reward its down-voters.
    // Only while the ticket is still in flight (not shipped or cancelled).
    if (isRejectableStatus(todo.status)) {
      menuItems.push({
        kind: 'action',
        id: 'reject',
        label: 'Reject job',
        icon: <Ban className="w-3.5 h-3.5" />,
        onClick: () => { setRejectReason(''); setShowRejectConfirm(true); },
      });
    }
    menuItems.push({
      kind: 'action',
      id: 'archive',
      label: todo.isArchived ? 'Unarchive' : 'Archive',
      icon: <Archive className="w-3.5 h-3.5" />,
      onClick: () => updateTodo(todo.id, { isArchived: !todo.isArchived }),
    });
  }
  // The task's job may use another member's own browser: only they take it off its agent.
  if (onUnassign && (assignedAgent || todo.assignedAgentId) && jobInstructable) {
    menuItems.push({
      kind: 'action',
      id: 'unassign',
      label: assignedAgent ? `Unassign ${assignedAgent.name}` : 'Unassign deleted agent',
      icon: <UserX className="w-3.5 h-3.5" />,
      onClick: () => setShowUnassignConfirm(true),
    });
  }
  if (isAdmin) {
    menuItems.push({
      kind: 'action',
      id: 'delete',
      label: 'Delete',
      icon: <Trash2 className="w-3.5 h-3.5" />,
      tone: 'danger',
      onClick: () => { deleteTodo(todo.id); onClose(); },
    });
  }
  if (pr && projectId && wsId) {
    // The real audit chip — its popover (findings, "Open in Pull Requests",
    // "Fix issues") is why it is hosted rather than summarised.
    menuItems.push({
      kind: 'control',
      id: 'pr-audit',
      label: 'PR audit',
      control: (
        <PrAuditChip
          size="md"
          audit={prAudit ?? undefined}
          pending={isAutoAuditPending({
            prState: pr.state,
            autoAuditEnabled: !!link?.autoAuditEnabled,
            settled: !linkLoading && prAuditLoaded,
            audit: prAudit,
            // The PR is looked up by this task's job branch (`gitBranch`
            // above), so the task's job IS the branch job. Undefined when the
            // task has no job — nothing will complete, so nothing will audit.
            branchJobStatus: job?.status,
          })}
          onOpen={() => {
            openPullRequest(projectId, pr.number);
            onClose();
          }}
          onFix={canDispatchGithubJob ? () => void handleFixAudit() : undefined}
          fixing={fixingAudit}
        />
      ),
    });
  }
  if (jobPreviewAvailable({ projectId, gitBranch, previewUrl: job?.previewUrl })) {
    // "Run this branch in a live preview" — the exact control the job header
    // hosts. See {@link JobPreviewControl}: for a branch it delegates to the
    // Pull Requests tab's own preview button (same single slot, same
    // start/stop, same logs), and every path opens through the workspace proxy.
    menuItems.push({
      kind: 'control',
      id: 'preview',
      label: 'Preview',
      control: (
        <JobPreviewControl
          projectId={projectId}
          gitBranch={gitBranch}
          previewUrl={job?.previewUrl}
          jobId={job?.id}
        />
      ),
    });
  }
  if (assignedAgent || todo.assignedAgentId) {
    menuItems.push({
      kind: 'info',
      id: 'assigned-to',
      label: 'Assigned to',
      value: assignedAgent ? assignedAgent.name : 'Deleted agent',
      mono: false,
    });
  }
  if (!isAdmin) {
    menuItems.push({
      kind: 'info',
      id: 'visibility',
      label: 'Visibility',
      value: todo.visibility === 'public' ? 'Public' : 'Private',
      title: todo.visibility === 'public' ? 'Visible on the public project page' : 'Visible only inside the workspace',
      mono: false,
    });
    if (todo.isArchived) {
      menuItems.push({ kind: 'info', id: 'archived', label: 'Archived', value: 'Yes', mono: false });
    }
  }
  return (
    <div className="text-roomy flex flex-col h-full bg-slate-900" onPaste={handlePaste}>
      <input ref={fileInputRef} type="file" className="hidden" onChange={handleFileSelect} />
      {/* Header — ONE row: the title, then the two things a task's header
          exists to answer: can this work land (the merge status) and where is
          the task (its status). Everything else — the PR, its audit, the
          preview, the agent, visibility, pin/share/archive — is in the [⋯]
          menu (`menuItems` above), the same menu the job header mounts. The
          one exception is "Assign Agent": on an unassigned task it IS the next
          step, not a detail. `flex-wrap` alone decides the shape: the cluster
          sits on the title's line when both fit and drops below it, still
          right-aligned, when they do not — the close button stays put. */}
      <div className="shrink-0 flex items-start gap-3 border-b border-slate-700/70 px-5 py-3.5 sm:px-6">
        <div className="flex flex-1 min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
          <div className="flex-[1_1_16rem] min-w-0">
            {editingTitle ? (
              <input
                autoFocus
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={saveTitle}
                onKeyDown={(e) => { if (e.key === 'Enter') saveTitle(); if (e.key === 'Escape') { setTitleDraft(todo.title); setEditingTitle(false); } }}
                aria-label="Title"
                className="-ml-2 h-9 w-[calc(100%+0.5rem)] rounded-lg border border-slate-600 bg-slate-900 px-2 text-[17px] font-semibold tracking-tight text-slate-100 focus:border-blue-300 focus:outline-none"
              />
            ) : (
              <h2
                className="line-clamp-2 cursor-text text-[17px] font-semibold leading-snug tracking-tight text-slate-100 transition-colors hover:text-blue-200"
                onClick={() => setEditingTitle(true)}
                title={todo.title + ' (click to edit)'}
              >
                {todo.title}
              </h2>
            )}
            <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-slate-400">
              {(todo.createdBy || todo.createdByName) && (
                <>
                  <span className="min-w-0 truncate">{(todo.createdBy && memberNameMap.get(todo.createdBy)) || todo.createdByName}</span>
                  <span aria-hidden>·</span>
                </>
              )}
              {validTime(todo.createdAt) && (
                <>
                  <time dateTime={new Date(todo.createdAt).toISOString()} title={new Date(todo.createdAt).toLocaleString()}>
                    {new Date(todo.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: new Date(todo.createdAt).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' })}
                  </time>
                  <span aria-hidden>·</span>
                </>
              )}
              <span className={`inline-flex items-center gap-0.5 tabular-nums ${todo.upvotedByMe ? 'text-blue-300' : ''}`} title={`${todo.upvotes} vote${todo.upvotes === 1 ? '' : 's'}`}>
                <ArrowUp className="h-3.5 w-3.5" aria-hidden />
                {todo.upvotes}
              </span>
              {todo.visibility === 'public' && (
                <>
                  <span aria-hidden>·</span>
                  <span title="Shown on the project page">Public</span>
                </>
              )}
            </div>
          </div>
          <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
            {onAssign && !todo.assignedAgentId && !assignedAgent && (() => {
              const blockReason =
                isDeployedStatus(todo.status) ? "Can't start a job on a task that's deployed"
                : todo.status === 'cancelled' ? "Can't start a job on a task that's cancelled"
                : todo.isArchived ? "Can't start a job on an archived task"
                : null;
              const disabled = blockReason !== null;
              return (
                <>
                  {hasBrowser && (
                    <button
                      type="button"
                      onClick={() => { if (!disabled) onAssign(todo.id, { remoteBrowser: true }); }}
                      disabled={disabled}
                      title={blockReason ?? 'Start the job with your own browser, signed in as you. Your team can read what it does; only you can instruct it, and you approve what matters on your computer.'}
                      className={SECONDARY_BUTTON}
                      data-testid="task-start-with-browser"
                    >
                      <Globe className="w-3.5 h-3.5" aria-hidden />
                      Use my browser
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => { if (!disabled) onAssign(todo.id); }}
                    disabled={disabled}
                    title={blockReason ?? undefined}
                    className={PRIMARY_BUTTON}
                  >
                    <Play className="w-3.5 h-3.5" aria-hidden />
                    Start job
                  </button>
                </>
              );
            })()}
            {/* The task's job, one click away — the most-used command, so it is
                on the row rather than behind [⋯]. */}
            {todo.jobId && onSelectJob && (
              <button
                type="button"
                onClick={() => { onSelectJob(todo.jobId!); onClose(); }}
                className={SECONDARY_BUTTON}
                title="View the agent's process for this job"
              >
                <Activity className="w-3.5 h-3.5" aria-hidden />
                <span>View process</span>
              </button>
            )}
            {/* Why there is no Merge button, for as long as there is no answer to
                give — the same guarantee the job header makes (see JobView): the
                merge controls are withheld without the branch's git signals, and
                withholding them silently reads as the Merge button having
                disappeared. A known PR is NOT an answer about the branch. */}
            {gitBranch && !mergeControlsReady && (
              <MergeStatusPendingChip pending={statusLoading || prsPending} onRetry={handleRefreshStatus} />
            )}
            {mergeControlsReady && pr && pr.state === 'open' && !mergedIntoBase && projectId && (
              <MergeButton
                size="md"
                busy={merging}
                busyLabel={mergeBusyLabel}
                disabled={pr.isDraft}
                disabledReason={markPrReady.disabledReason}
                onMarkReady={markPrReady.onMarkReady}
                markReadyBusy={markPrReady.busy}
                onMerge={async (method) => {
                  // `runPrMerge` owns the spinner and the failure message and
                  // publishes both against the PR, so they outlive this panel being
                  // reused for another task — and it refuses to start a second
                  // merge for a PR that is already merging elsewhere on screen.
                  const outcome = await runPrMerge(mergeRef, async () => {
                    const res = await mergePullRequest(pr.number, method, { baseRef: pr.baseRef, headRef: pr.headRef });
                    if (!res?.merged) throw new Error(res?.message || 'GitHub refused the merge');
                    return res;
                  });
                  if (outcome.status === 'busy') return;
                  if (outcome.status === 'failed') {
                    // See JobView: the conflict probe is fetched on the failure path,
                    // not on open, because nothing renders it until a merge fails.
                    probeConflicts();
                    return;
                  }
                  // `markMerged` is keyed by the branch it applies to, so a merge
                  // that resolves after the user switched tasks lands on ITS OWN
                  // branch in the store, never on the task now in view. Likewise
                  // the local base-sync outcome goes to the project-keyed store —
                  // where the workspace's broadcast of this same merge lands too.
                  markMerged({ projectId, gitBranch, prNumber: pr.number });
                  if (outcome.result.baseSync && projectId) {
                    useBaseBranchSyncStore.getState().apply(
                      { projectId, trigger: 'pr_merged', sync: outcome.result.baseSync, branch: gitBranch ?? null },
                      { live: true },
                    );
                  }
                }}
              />
            )}
            {/* Branch already landed in base outside the in-app button — nothing to
                merge or PR. Shown in place of the Merge / Open-PR controls. */}
            {mergeControlsReady && gitBranch && mergedIntoBase === true && (!pr || pr.state === 'open') && (
              <AlreadyMergedChip />
            )}
            {/* Offer a PR only when the branch has unmerged work to open one for:
                no live PR (none yet, or the last was merged/closed) AND it's ahead
                of base (`ahead !== 0` — real file changes). Disappears after a
                merge (ahead 0) and reappears on its own when new commits land, via
                the live branch-summary poll. Mirrors the job header. */}
            {mergeControlsReady && (!pr || pr.state !== 'open') && gitBranch && projectId && mergedIntoBase !== true && ahead !== 0 && (
              <button
                onClick={async () => {
                  setOpeningPr(true);
                  setOpenPrError(null);
                  try {
                    const res = await window.server?.jobs?.openPr?.(todo.jobId!);
                    if (!res || res.success === false) setOpenPrError(res?.error || 'Failed to open pull request');
                  } catch {
                    setOpenPrError('Failed to open pull request');
                  } finally {
                    setOpeningPr(false);
                  }
                }}
                disabled={openingPr || !todo.jobId}
                className={SECONDARY_BUTTON}
                title={pr
                  ? 'Open a new pull request for the work pushed since the last one was resolved'
                  : "Open a pull request for this job's branch"}
              >
                <GitPullRequest className="w-3.5 h-3.5" />
                <span>{openingPr ? 'Opening…' : pr ? 'New PR' : 'Open PR'}</span>
              </button>
            )}
            {/* Actionable status for the silent state: a git task with no PR and
                nothing pushed to open one for. Complement of the controls above, so
                it never sits beside them. Mirrors the job header. */}
            {mergeControlsReady && gitBranch && projectId && shouldShowMergeHint(pr, { mergedIntoBase, ahead }) && (
              <MergeStatusHint
                githubLinked={!!link}
                ahead={ahead}
                taskDone={todoStatusRank(todo.status) >= todoStatusRank('done')}
              />
            )}
            <StatusDropdown todo={todo} isAdmin={isAdmin} environments={environments} onStatusChange={onStatusChange ? (s) => onStatusChange(todo.id, s) : undefined} />
            <JobHeaderMenu items={menuItems} ariaLabel="More job actions" />
          </div>
        </div>
        {onOpenInChannel && (
          <button onClick={onOpenInChannel} className="mt-1 shrink-0 rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-slate-100" title="Open in task channel">
            <ExternalLink className="w-4 h-4" />
          </button>
        )}
        <button onClick={onClose} className="mt-1 shrink-0 rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-slate-100" title="Close" aria-label="Close">
          <X className="w-4 h-4" />
        </button>
      </div>

      {showMergeError && (
        <div className="shrink-0 px-5 py-2.5 sm:px-6 bg-rose-900/30 border-b border-rose-300/20 flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-xs text-rose-300 whitespace-pre-wrap break-words">{mergeError}</p>
            <div className="mt-1.5 flex flex-wrap items-center gap-3">
              {shouldOfferConflictResolutionJob({
                canDispatchGithubJob,
                conflictsWithBase,
                mergeErrorIndicatesConflict: mergeErrorIsConflict(mergeError),
              }) && (
                <button
                  type="button"
                  onClick={() => { if (!resolvingConflicts) void handleResolveConflicts(); }}
                  disabled={resolvingConflicts}
                  className={PRIMARY_BUTTON}
                >
                  {resolvingConflicts ? <Loader className="w-3.5 h-3.5 animate-spin" /> : <Wrench className="w-3.5 h-3.5" />}
                  {resolvingConflicts ? 'Starting job…' : 'Resolve conflicts in a job'}
                </button>
              )}
              {pr?.url && (
                <a
                  href={pr.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-300 hover:text-blue-200 transition-colors"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  Open on GitHub
                </a>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={() => setMergeError(null)}
            className="text-rose-300/70 hover:text-rose-200 shrink-0 transition-colors"
            title="Dismiss"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      {fixAuditError && (
        <div className="shrink-0 px-5 py-2.5 sm:px-6 bg-rose-900/30 border-b border-rose-300/20 flex items-start justify-between gap-2">
          <p className="text-xs text-rose-300 whitespace-pre-wrap break-words min-w-0">{fixAuditError}</p>
          <button
            type="button"
            onClick={() => setFixAuditError(null)}
            className="text-rose-300/70 hover:text-rose-200 shrink-0 transition-colors"
            title="Dismiss"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      {!showMergeError && <BaseSyncStrip projectId={projectId} branch={gitBranch} />}
      {openPrError && (
        <div className="shrink-0 px-5 py-2.5 sm:px-6 bg-rose-900/30 border-b border-rose-300/20 flex items-center justify-between gap-2">
          <p className="text-xs text-rose-300">{openPrError}</p>
          <button
            type="button"
            onClick={() => setOpenPrError(null)}
            className="text-rose-300/70 hover:text-rose-200 shrink-0 transition-colors"
            title="Dismiss"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Scrollable content: description, attachments, then the activity */}
      <div className="flex-1 overflow-y-auto min-h-0 selectable-content">
      <div className="px-5 py-5 sm:px-6">
      {/* Description + attachments (a drop zone for files) */}
      <div
        className={`-m-2 rounded-xl p-2 transition-colors ${dragOverDesc ? 'bg-blue-900/30 ring-1 ring-blue-300/40 ring-inset' : ''}`}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('Files')) {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
            setDragOverDesc(true);
          }
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOverDesc(false);
        }}
        onDrop={handleFileDrop}
      >
        <div>
          {editingDesc ? (
            <textarea
              autoFocus
              value={descDraft}
              onChange={(e) => setDescDraft(e.target.value)}
              onBlur={saveDesc}
              onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); saveDesc(); } if (e.key === 'Escape') { setDescDraft(todo.description || ''); setEditingDesc(false); } }}
              rows={6}
              aria-label="Description"
              className="w-full resize-none rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm leading-relaxed text-slate-100 focus:border-blue-300 focus:outline-none"
            />
          ) : !bodyLoaded ? (
            <p className="text-sm leading-relaxed text-slate-400 whitespace-pre-wrap">
              {todo.descriptionPreview || ''}
            </p>
          ) : todo.description ? (
            <p
              className="-mx-2 cursor-text rounded-lg px-2 py-1 text-sm leading-relaxed text-slate-200 whitespace-pre-wrap transition-colors hover:bg-slate-800/60"
              onClick={() => setEditingDesc(true)}
              title="Click to edit"
            >
              {todo.description}
            </p>
          ) : (
            <p
              className="-mx-2 cursor-text rounded-lg px-2 py-1 text-sm text-slate-500 transition-colors hover:bg-slate-800/60 hover:text-slate-400"
              onClick={() => setEditingDesc(true)}
            >
              Add a description…
            </p>
          )}
        </div>
        {/* Attachments */}
        {(editingDesc || uploadingImage || (todo.attachments?.length ?? 0) > 0) && (
          <div className="mt-4">
            {(editingDesc || uploadingImage) && (
              <div className="flex items-center gap-3 mb-3">
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => { pickingFileRef.current = true; fileInputRef.current?.click(); }}
                  disabled={uploadingImage}
                  title="Or paste or drop a file"
                  className={SECONDARY_BUTTON}
                >
                  <Paperclip className="w-3.5 h-3.5" />
                  {uploadingImage ? `Uploading ${uploadProgress}%` : 'Attach file'}
                </button>
                {uploadingImage && (
                  <div className="flex-1 h-1.5 bg-slate-700 rounded-full overflow-hidden max-w-[120px]">
                    <div className="h-full bg-blue-300 rounded-full transition-all duration-200" style={{ width: `${uploadProgress}%` }} />
                  </div>
                )}
              </div>
            )}
            {(todo.attachments?.length ?? 0) > 0 && (
              <div className="flex flex-wrap gap-2">
                {todo.attachments!.map((att, i) => (
                  <div
                    key={att.filename}
                    className={`no-select relative group transition-opacity ${attDragIdx === i ? 'opacity-40' : ''} ${attDragOverIdx === i && attDragIdx !== i ? 'ring-2 ring-blue-300 rounded-lg' : ''}`}
                    draggable={isAdmin}
                    onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; setAttDragIdx(i); }}
                    onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setAttDragOverIdx(i); }}
                    onDragEnd={handleAttDragEnd}
                    onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); setAttCtxMenu({ x: e.clientX, y: e.clientY, attachment: att, index: i }); }}
                  >
                    <TodoAttachmentThumb
                      attachment={att}
                      className="h-24 w-36 object-cover rounded-lg border border-slate-700 bg-slate-800 cursor-pointer transition-colors hover:border-slate-500"
                      onClick={() => setLightboxAttachment(att)}
                    />
                    {isAdmin && (
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => handleRemoveAttachment(i)}
                        aria-label="Remove attachment"
                        className="absolute -top-1.5 -right-1.5 w-5 h-5 bg-slate-700 ring-1 ring-slate-600 rounded-full flex items-center justify-center text-slate-200 opacity-0 group-hover:opacity-100 hover:bg-rose-300 hover:text-slate-950 transition"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
            {attCtxMenu && createPortal(
              <>
                <div className="fixed inset-0 z-50" onClick={() => setAttCtxMenu(null)} />
                <div
                  className="fixed z-50 min-w-[160px] overflow-hidden rounded-lg border border-slate-700 bg-slate-800 py-1 shadow-xl"
                  style={{ left: attCtxMenu.x, top: attCtxMenu.y }}
                >
                  {isLocalWorkspaceAttachment(attCtxMenu.attachment) && (
                    <button
                      onClick={async () => {
                        // Find the files channel in the same project and navigate to it
                        const todoChannel = useChannelStore.getState().channels.get(todo.channelId);
                        const pId = todoChannel?.projectId;
                        if (pId) {
                          const allChannels = useChannelStore.getState().channels;
                          const filesChannel = Array.from(allChannels.values()).find(
                            ch => ch.projectId === pId && (ch.type === 'files' || ch.name === 'files')
                          );
                          if (filesChannel) {
                            const uploadsPath = await window.server.todos.getUploadsPath();
                            if (uploadsPath) {
                              // Store the browse path so WorkerFilesPanel picks it up, with the specific file to highlight
                              useChannelStore.getState().setFilesBrowsePath(filesChannel.id, uploadsPath, attCtxMenu.attachment.filename);
                            }
                            useChannelStore.getState().selectChannel(filesChannel.id);
                          }
                        }
                        setAttCtxMenu(null);
                      }}
                      className="w-full flex items-center gap-2 px-3 py-1.5 text-sm text-slate-300 hover:bg-slate-700/60"
                    >
                      <FolderOpen className="w-3.5 h-3.5" />
                      <span>Show in files</span>
                    </button>
                  )}
                  <button
                    onClick={async () => {
                      const att = attCtxMenu.attachment;
                      const blobUrl = await window.server.todos.fetchFileBlob(att);
                      if (blobUrl) {
                        const a = document.createElement('a');
                        a.href = blobUrl;
                        a.download = att.originalName || att.filename;
                        a.click();
                      }
                      setAttCtxMenu(null);
                    }}
                    className="w-full flex items-center gap-2 px-3 py-1.5 text-sm text-slate-300 hover:bg-slate-700/60"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download</span>
                  </button>
                  {isAdmin && (
                    <button
                      onClick={() => { handleRemoveAttachment(attCtxMenu.index); setAttCtxMenu(null); }}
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
        )}
      </div>

      {/* What the widget recorded with the report: the auto-assign outcome, the reporter's browser. */}
      {todo.sourceType === 'widget' && todo.metadata && typeof todo.metadata === 'object' && (() => {
        const outcome = parseAutoAssignOutcome(todo.metadata);
        return (
          <div className="mt-5 divide-y divide-slate-700/60 overflow-hidden rounded-xl border border-slate-700/70 bg-slate-800/40">
            {outcome && (
              <AutoAssignSection
                outcome={outcome}
                agents={agents}
                duplicateTodo={outcome.duplicateOf ? findTodoByCanonicalId?.(outcome.duplicateOf) ?? null : null}
                onSelectTodo={onSelectTodo}
              />
            )}
            <BrowserContextSection metadata={todo.metadata} />
          </div>
        );
      })()}

      {/* Image/file lightbox — mounted at panel root (portals to body) so that
          clicking an attachment in a COMMENT opens it even when the todo itself
          has no body-level attachments. Previously this lived inside the
          conditional "Attachments" section, so comment-image clicks were no-ops
          on tickets whose screenshot existed only in a comment. */}
      {lightboxAttachment && <AttachmentLightbox attachment={lightboxAttachment} todoId={todo.id} onClose={() => setLightboxAttachment(null)} />}

      {/* Unassign confirmation */}
      {showUnassignConfirm && (
        <ConfirmDialog
          title={`Unassign ${assignedAgent?.name || 'the agent'}?`}
          onCancel={() => setShowUnassignConfirm(false)}
        >
          {todo.jobId && <p className="text-sm text-slate-300">Its job is still running. End it too, or leave it running?</p>}
          <ConfirmDialogFooter>
            <EditorButton onClick={() => setShowUnassignConfirm(false)}>Cancel</EditorButton>
            {todo.jobId && (
              <EditorButton onClick={() => { setShowUnassignConfirm(false); onUnassign?.(todo.id, todo.jobId ?? undefined, false); }}>
                Keep running
              </EditorButton>
            )}
            <button
              type="button"
              onClick={() => { setShowUnassignConfirm(false); onUnassign?.(todo.id, todo.jobId ?? undefined, true); }}
              className={DANGER_BUTTON}
            >
              {todo.jobId ? 'End job' : 'Unassign'}
            </button>
          </ConfirmDialogFooter>
        </ConfirmDialog>
      )}

      {showRejectConfirm && (
        <ConfirmDialog
          title="Reject this job?"
          onCancel={() => { if (!rejecting) setShowRejectConfirm(false); }}
        >
          <p className="text-sm text-slate-300">
            It leaves development. Down-voters get their vote back and earn ⭐; up-voters’ votes are held for the penalty window.
          </p>
          <textarea
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            disabled={rejecting}
            rows={3}
            autoFocus
            aria-label="Reason"
            placeholder="Reason (optional) — posted as a comment"
            className="mt-3 w-full resize-none rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-300 focus:outline-none disabled:opacity-60"
          />
          <ConfirmDialogFooter>
            <EditorButton onClick={() => setShowRejectConfirm(false)} disabled={rejecting}>Cancel</EditorButton>
            <button type="button" onClick={handleReject} disabled={rejecting} className={DANGER_BUTTON}>
              {rejecting && <Loader className="w-3.5 h-3.5 animate-spin" />}
              {rejecting ? 'Rejecting…' : 'Reject job'}
            </button>
          </ConfirmDialogFooter>
        </ConfirmDialog>
      )}

      {/* Activity: comments and what happened, oldest first */}
      <section className="mt-8" aria-label="Activity">
        <h3 className="mb-3 text-sm font-semibold text-slate-100">Activity</h3>

        {loading ? (
          <p className="py-4 text-xs text-slate-400">Loading…</p>
        ) : comments.length === 0 ? (
          <p className="py-4 text-xs text-slate-400">Nothing yet.</p>
        ) : (
          <ul className="space-y-4">
            {comments.map((c) => (
              <li key={c.id} className="group/comment">
                {(!c.type || c.type === 'comment') ? (
                  <>
                    <div className="mb-1 flex items-baseline gap-1 text-xs text-slate-400">
                      <span className="font-medium text-slate-300">
                        {(c.createdBy && memberNameMap.get(c.createdBy)) || c.createdByName || 'Anonymous'}
                      </span>
                      <span aria-hidden>·</span>
                      <EntryTime at={c.createdAt} />
                      <button
                        type="button"
                        onClick={async () => {
                          const ok = await window.server.todos.deleteComment(todo.id, c.id);
                          if (ok) setComments(prev => prev.filter(x => x.id !== c.id));
                        }}
                        className="ml-auto self-center rounded p-0.5 text-slate-500 opacity-0 transition hover:text-rose-300 focus:opacity-100 group-hover/comment:opacity-100"
                        title="Delete comment"
                        aria-label="Delete comment"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <div className="inline-block max-w-full rounded-xl border border-slate-700/70 bg-slate-800/60 px-3.5 py-2.5">
                      {c.content && <p className="text-sm leading-relaxed text-slate-200 whitespace-pre-wrap break-words">{c.content}</p>}
                      {c.attachments && c.attachments.length > 0 && (
                        <div className={`flex flex-wrap gap-2 ${c.content ? 'mt-2' : ''}`}>
                          {c.attachments.map((att) => (
                            <TodoAttachmentThumb
                              key={att.filename}
                              attachment={att}
                              className="h-20 w-28 object-cover rounded-lg border border-slate-700 bg-slate-900 cursor-pointer transition-colors hover:border-slate-500"
                              onClick={() => setLightboxAttachment(att)}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="flex items-center gap-2.5 text-xs text-slate-400">
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-slate-800 text-slate-400 ring-1 ring-slate-700">
                      {ACTIVITY_ICONS[c.type] || <Activity className="w-3 h-3" />}
                    </span>
                    <span className="min-w-0">{renderActivityEntry(c, memberNameMap, environments)}</span>
                    <EntryTime at={c.createdAt} className="ml-auto shrink-0" />
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        <div ref={commentsEndRef} />
      </section>
      </div>
      </div>

      {/* Write: a comment — or, on a task with a job, the agent's next instruction */}
      {todo.commentsDisabled ? (
        <p className="shrink-0 border-t border-slate-700/70 px-5 py-4 text-center text-xs text-slate-400">Comments are off for this task.</p>
      ) : (
        <div
          className="shrink-0 px-5 pb-5 pt-1 sm:px-6"
          onDrop={handleCommentDrop}
          onDragOver={(e) => e.preventDefault()}
        >
          <input ref={commentFileInputRef} type="file" className="hidden" onChange={handleCommentFileSelect} />
          <div className="rounded-xl border border-slate-700/70 bg-slate-800/50 transition-colors focus-within:border-slate-600">
            {/* Staged attachments */}
            {commentAttachments.length > 0 && (
              <div className="flex flex-wrap gap-2 px-4 pt-3">
                {commentAttachments.map((att, i) => (
                  <div key={att.filename} className="relative group">
                    <TodoAttachmentThumb attachment={att} className="h-12 w-16 object-cover rounded-lg border border-slate-700" onClick={() => setLightboxAttachment(att)} />
                    <button
                      type="button"
                      onClick={() => setCommentAttachments(prev => prev.filter((_, j) => j !== i))}
                      aria-label="Remove attachment"
                      className="absolute -top-1.5 -right-1.5 w-4 h-4 bg-slate-700 ring-1 ring-slate-600 rounded-full flex items-center justify-center text-slate-200 opacity-0 group-hover:opacity-100 hover:bg-rose-300 hover:text-slate-950 transition"
                    >
                      <X className="w-2.5 h-2.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
            {uploadingCommentFile && (
              <div className="px-4 pt-3">
                <div className="h-1 bg-slate-700 rounded overflow-hidden">
                  <div className="h-full bg-blue-300 transition-all" style={{ width: `${commentUploadProgress}%` }} />
                </div>
              </div>
            )}
            <textarea
              ref={commentTextareaRef}
              value={newComment}
              onChange={(e) => setNewComment(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  handleSubmitComment();
                }
              }}
              placeholder={continuesJob ? 'Tell the agent what’s next — the job resumes…' : 'Add a comment…'}
              aria-label={continuesJob ? 'Message the agent' : 'Comment'}
              rows={3}
              className="block w-full resize-none bg-transparent px-4 pt-3 pb-1 text-sm leading-relaxed text-slate-100 placeholder:text-slate-500 focus:outline-none focus-visible:ring-0"
            />
            <div className="flex items-center gap-2 px-2.5 pb-2.5">
              <button
                type="button"
                onClick={() => commentFileInputRef.current?.click()}
                disabled={uploadingCommentFile}
                className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-slate-100"
                title="Attach a file — or paste or drop one"
                aria-label="Attach file"
              >
                <Paperclip className="w-4 h-4" />
              </button>
              <div className="min-w-0 flex-1">
                {jobNotice && <p className="text-xs text-amber-300" role="status">{jobNotice}</p>}
              </div>
              <button
                type="button"
                onClick={handleSubmitComment}
                disabled={(!newComment.trim() && commentAttachments.length === 0) || submitting}
                title="Send (↵) · new line (⇧↵)"
                className={PRIMARY_BUTTON}
              >
                {submitting && <Loader className="h-3.5 w-3.5 animate-spin" aria-hidden />}
                Send
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
