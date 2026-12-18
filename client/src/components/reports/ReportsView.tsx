/**
 * Reports — who did what on tasks, and when; and, for a project, what is
 * breaking in its app. It has two scopes:
 *
 * - `project`: the Reports tool, a tool view like any other (see
 *   `tools/toolViews.tsx`). The strip switches to and away from it, so it
 *   carries no way "back". Every read is scoped to the project: the member
 *   charts, the stats table and the activity log all ask the server for that
 *   project's tasks only. A row opens its task over the tool. Its Errors
 *   section is the project's SDK error stream (`ErrorsView`): browser errors
 *   and the ones its servers report, by environment, each one fixable by a job.
 * - `server`: the server-wide page (`/server/:id/reports`, opened from the
 *   Server Dashboard's Reports card). Nothing is narrowed, so the activity log
 *   names each row's project, and a row opens its task in that project.
 *   No Errors section: errors belong to one project's app.
 */
import React, { useState, useEffect, useCallback } from 'react';
import { useConnectionStore, useProjectStore, useTodoStore } from '@runhq/ui';
import { MessageSquare, Plus, ArrowRightLeft, Bot, Archive, Trash2, Loader2, ChevronLeft, ChevronRight } from 'lucide-react';
import type { ActivityLogEntry, ActivityType, MemberStats, MemberActivityBucket, MemberCommitActivityResponse, Project } from '@runhq/server-protocol';
import { TimeControls, type Granularity } from './TimeControls';
import { MemberActivityCharts } from './MemberActivityCharts';
import { ToolHeader } from '../tools/toolPageUi';
import { ErrorsView } from '../errors/ErrorsView';
import { todoStatusMeta, type DeployEnvLite } from '../TodoView.constants';
import { SERVER_REPORTS } from '../shell/serverDashboard';

// Partial: not every activity type gets a bespoke label — the lookup below
// falls back to the raw type for any that aren't listed (e.g. GitHub-lifecycle
// and coder-followup events).
const ACTIVITY_TYPE_LABELS: Partial<Record<ActivityType, string>> = {
  comment: 'commented on',
  task_created: 'created',
  status_change: 'changed status',
  agent_assigned: 'assigned agent to',
  agent_unassigned: 'unassigned agent from',
  task_archived: 'archived',
  task_unarchived: 'unarchived',
  task_deleted: 'deleted',
};

const ACTIVITY_TYPE_ICONS: Partial<Record<ActivityType, React.ReactNode>> = {
  comment: <MessageSquare className="w-3.5 h-3.5" />,
  task_created: <Plus className="w-3.5 h-3.5" />,
  status_change: <ArrowRightLeft className="w-3.5 h-3.5" />,
  agent_assigned: <Bot className="w-3.5 h-3.5" />,
  agent_unassigned: <Bot className="w-3.5 h-3.5" />,
  task_archived: <Archive className="w-3.5 h-3.5" />,
  task_unarchived: <Archive className="w-3.5 h-3.5" />,
  task_deleted: <Trash2 className="w-3.5 h-3.5" />,
};

type ReportsSection = 'members' | 'activity' | 'errors';

const SERVER_SECTIONS: readonly { id: ReportsSection; label: string }[] = [
  { id: 'members', label: 'Members' },
  { id: 'activity', label: 'Activity' },
];
const PROJECT_SECTIONS: readonly { id: ReportsSection; label: string }[] = [
  ...SERVER_SECTIONS,
  { id: 'errors', label: 'Errors' },
];

const FILTER_OPTIONS: { value: string; label: string }[] = [
  { value: '', label: 'All types' },
  { value: 'comment', label: 'Comments' },
  { value: 'task_created', label: 'Task created' },
  { value: 'status_change', label: 'Status changes' },
  { value: 'agent_assigned', label: 'Agent assigned' },
  { value: 'agent_unassigned', label: 'Agent unassigned' },
  { value: 'task_archived', label: 'Archived' },
  { value: 'task_deleted', label: 'Deleted' },
];

function formatTime(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const diffMs = now.getTime() - d.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  if (diffMins < 1) return 'just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  return d.toLocaleDateString();
}

// Detect status changes embedded in comment content (e.g. "Status changed: in_progress → reviewed")
const STATUS_CHANGE_RE = /Status changed?:\s*(\S+)\s*→\s*(\S+)/;

function getEffectiveType(entry: ActivityLogEntry): ActivityType {
  if (entry.type === 'comment' && entry.content && STATUS_CHANGE_RE.test(entry.content)) {
    return 'status_change';
  }
  return entry.type;
}

function renderDetail(entry: ActivityLogEntry, environments: DeployEnvLite[] = []): React.ReactNode {
  const effectiveType = getEffectiveType(entry);
  const icon = ACTIVITY_TYPE_ICONS[effectiveType] || <MessageSquare className="w-3.5 h-3.5" />;

  // Status change (native or detected from comment content)
  if (effectiveType === 'status_change') {
    let from = entry.metadata?.from || '';
    let to = entry.metadata?.to || '';
    if (!from && entry.content) {
      const match = entry.content.match(STATUS_CHANGE_RE);
      if (match) { from = match[1]; to = match[2]; }
    }
    if (from && to) {
      const fromMeta = todoStatusMeta(from, environments);
      const toMeta = todoStatusMeta(to, environments);
      return (
        <span className="flex items-center gap-1.5">
          <span className="text-slate-500 shrink-0">{icon}</span>
          <span className="text-slate-400">changed status</span>
          <span className={fromMeta.color}>{fromMeta.label}</span>
          <span className="text-slate-600">→</span>
          <span className={toMeta.color}>{toMeta.label}</span>
        </span>
      );
    }
  }

  // Agent assignment
  if ((entry.type === 'agent_assigned' || entry.type === 'agent_unassigned') && entry.metadata?.agentName) {
    const verb = entry.type === 'agent_assigned' ? 'assigned' : 'unassigned';
    return (
      <span className="flex items-center gap-1.5">
        <span className="text-slate-500 shrink-0">{icon}</span>
        <span className="text-slate-400">{verb}</span>
        <span className="text-purple-400">{entry.metadata.agentName}</span>
      </span>
    );
  }

  // Comment — show content preview
  if (entry.type === 'comment' && entry.content) {
    const clean = entry.content.replace(/\*\*/g, '');
    const preview = clean.length > 140 ? clean.slice(0, 140) + '…' : clean;
    return (
      <span className="flex items-center gap-1.5">
        <span className="text-slate-500 shrink-0">{icon}</span>
        <span className="text-slate-500 truncate">{preview}</span>
      </span>
    );
  }

  // Other types (created, archived, deleted, etc.)
  const label = ACTIVITY_TYPE_LABELS[effectiveType] || entry.type;
  return (
    <span className="flex items-center gap-1.5">
      <span className="text-slate-500 shrink-0">{icon}</span>
      <span className="text-slate-400">{label}</span>
    </span>
  );
}

export type ReportsScope =
  | { kind: 'project'; project: Project }
  | {
      kind: 'server';
      /** Open a task in its own project — the page is no project's, so the task cannot open over it. */
      onOpenTask: (projectId: string, todoId: string) => void;
    };

const NO_ENVIRONMENTS: DeployEnvLite[] = [];

export function ReportsView({ scope }: { scope: ReportsScope }) {
  const project = scope.kind === 'project' ? scope.project : null;
  // Absent on the server-wide page: every read then covers the whole server.
  const projectId = project?.id;
  const onOpenTask = scope.kind === 'server' ? scope.onOpenTask : null;
  const serverWide = scope.kind === 'server';
  const [tab, setTab] = useState<ReportsSection>('members');
  // Errors mounts on its first visit (no SDK reads for a section never opened)
  // and then stays mounted, so its filters and opened group survive a tab switch.
  const [errorsOpened, setErrorsOpened] = useState(false);
  useEffect(() => { if (tab === 'errors') setErrorsOpened(true); }, [tab]);
  const [memberStats, setMemberStats] = useState<MemberStats[]>([]);
  const [loadingStats, setLoadingStats] = useState(true);
  const [userFilter, setUserFilter] = useState('');

  const [entries, setEntries] = useState<ActivityLogEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [typeFilter, setTypeFilter] = useState('');
  const [showAgents, setShowAgents] = useState(true);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(30);
  const [members, setMembers] = useState<Array<{ id: string; name: string }>>([]);

  // Members tab — time range & activity state
  const [startDate, setStartDate] = useState(() => Date.now() - 30 * 24 * 60 * 60 * 1000);
  const [endDate, setEndDate] = useState(() => Date.now());
  const [granularity, setGranularity] = useState<Granularity>('day');
  const [activityBuckets, setActivityBuckets] = useState<MemberActivityBucket[]>([]);
  const [commitActivity, setCommitActivity] = useState<MemberCommitActivityResponse>({ buckets: [], unreadableProjects: [] });
  const [loadingActivity, setLoadingActivity] = useState(true);

  const wsId = useConnectionStore((s) => s.serverId);

  // The project an entry's task belongs to: this tool's own project, or — on
  // the server-wide page — the one the feed names for the task. Its deploy
  // environments let `deployed:<env>` status changes render as
  // "Deployed → <env>"; its name fills the server-wide Project column.
  const projects = useProjectStore((s) => s.projects);
  const projectOf = useCallback(
    (entry: ActivityLogEntry): Project | null =>
      project ?? (entry.todoProjectId ? projects.get(entry.todoProjectId) ?? null : null),
    [project, projects],
  );
  const environmentsOf = (entry: ActivityLogEntry) =>
    (projectOf(entry)?.deployConfig?.environments ?? NO_ENVIRONMENTS) as DeployEnvLite[];

  const handleRangeChange = useCallback((start: number, end: number) => {
    setStartDate(start);
    setEndDate(end);
    // Auto-set granularity based on range
    const diffDays = (end - start) / (24 * 60 * 60 * 1000);
    if (diffDays <= 30) setGranularity('day');
    else if (diffDays <= 180) setGranularity('week');
    else setGranularity('month');
  }, []);

  // In the tool, the task opens over it, like a task opened from Overview or
  // Deploy; closing it returns here. On the server-wide page it opens in its
  // own project.
  const handleActivityClick = useCallback((entry: ActivityLogEntry) => {
    if (!entry.todoId) return;
    if (!onOpenTask) {
      useTodoStore.getState().requestViewTask(entry.todoId);
    } else if (entry.todoProjectId) {
      onOpenTask(entry.todoProjectId, entry.todoId);
    }
  }, [onOpenTask]);
  const opensTask = (entry: ActivityLogEntry) => !!entry.todoId && (!onOpenTask || !!entry.todoProjectId);

  // Fetch member stats and activity data
  useEffect(() => {
    (async () => {
      setLoadingStats(true);
      setLoadingActivity(true);
      try {
        const [stats, activity, commits, membersResult] = await Promise.all([
          window.server?.activityLog?.memberStats?.(startDate, endDate, projectId),
          window.server?.activityLog?.memberActivity?.(startDate, endDate, granularity, projectId),
          window.server?.activityLog?.memberCommits?.(startDate, endDate, granularity, projectId),
          wsId ? window.server?.cloud?.getServerMembers(wsId) : null,
        ]);
        if (membersResult?.success && membersResult.members) {
          setMembers(membersResult.members.map((m: any) => ({
            id: m.user.id,
            name: m.user.username || m.user.name || m.user.email,
          })));
        }
        if (stats) {
          if (membersResult?.success && membersResult.members) {
            const activeMemberIds = new Set(
              membersResult.members.map((m: any) => m.user.id)
            );
            const activeMemberNames = new Set(
              membersResult.members.map((m: any) => (m.user.username || m.user.name)?.toLowerCase()).filter(Boolean)
            );
            setMemberStats(stats.filter((s: MemberStats) =>
              s.isAgent || activeMemberIds.has(s.userId) || activeMemberNames.has(s.userName?.toLowerCase())
            ));
          } else {
            setMemberStats(stats);
          }
        }
        if (activity) {
          setActivityBuckets(activity.buckets || []);
        }
        if (commits) {
          setCommitActivity(commits);
        }
      } catch (err) {
        console.error('[ReportsView] Failed to load member data:', err);
      } finally {
        setLoadingStats(false);
        setLoadingActivity(false);
      }
    })();
  }, [wsId, projectId, startDate, endDate, granularity]);

  const loadEntries = useCallback(async () => {
    setLoading(true);
    try {
      const result = await window.server?.activityLog?.list?.({
        projectId,
        userId: userFilter || undefined,
        type: typeFilter || undefined,
        excludeAgents: !showAgents || undefined,
        limit: pageSize,
        offset: page * pageSize,
      });
      if (result) {
        setEntries(result.entries);
        setTotal(result.total);
      }
    } catch (err) {
      console.error('[ReportsView] Failed to load activity:', err);
    } finally {
      setLoading(false);
    }
  }, [projectId, typeFilter, userFilter, showAgents, page, pageSize]);

  useEffect(() => {
    loadEntries();
  }, [loadEntries]);

  // Reset to first page when filters change
  useEffect(() => {
    setPage(0);
  }, [projectId, typeFilter, userFilter, showAgents]);

  // Real-time: the event names no project, so the first page is re-read
  // through the same scoped, filtered query rather than the event being
  // prepended as-is.
  useEffect(() => {
    if (page !== 0) return;
    const unsub = window.server?.activityLog?.onCreated?.(() => { void loadEntries(); });
    return () => unsub?.();
  }, [page, loadEntries]);

  const totalPages = Math.ceil(total / pageSize);

  return (
    <div className="text-roomy h-full flex flex-col bg-slate-900">
      <ToolHeader
        title={serverWide ? SERVER_REPORTS.label : 'Reports'}
        tabs={project ? PROJECT_SECTIONS : SERVER_SECTIONS}
        value={tab}
        onChange={setTab}
        testIdPrefix="reports-section-"
        actions={tab === 'activity' && (
          <div className="flex flex-wrap items-center gap-3">
            <select
              value={userFilter}
              onChange={(e) => setUserFilter(e.target.value)}
              className="text-xs bg-slate-700 text-slate-300 border border-slate-600 rounded px-2 py-1 outline-none focus:ring-1 focus:ring-blue-500"
            >
              <option value="">All members</option>
              {members.map(m => (
                <option key={m.id} value={m.id}>{m.name}</option>
              ))}
            </select>
            <select
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value)}
              className="text-xs bg-slate-700 text-slate-300 border border-slate-600 rounded px-2 py-1 outline-none focus:ring-1 focus:ring-blue-500"
            >
              {FILTER_OPTIONS.map(opt => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
            <label className="flex items-center gap-1.5 text-xs text-slate-400 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={showAgents}
                onChange={(e) => setShowAgents(e.target.checked)}
                className="rounded border-slate-600 bg-slate-700 text-blue-500 focus:ring-blue-500 focus:ring-offset-0 w-3.5 h-3.5"
              />
              Show Agent Activities
            </label>
          </div>
        )}
      />

      {/* Members Tab */}
      {tab === 'members' && (
        <div className="flex-1 flex flex-col overflow-hidden">
          <TimeControls
            startDate={startDate}
            endDate={endDate}
            granularity={granularity}
            onRangeChange={handleRangeChange}
            onGranularityChange={setGranularity}
          />
          <div className="flex-1 overflow-y-auto">
            {loadingStats && loadingActivity ? (
              <div className="flex items-center justify-center py-12">
                <Loader2 className="w-6 h-6 animate-spin text-slate-400" />
              </div>
            ) : memberStats.length === 0 && activityBuckets.length === 0 && commitActivity.buckets.length === 0 ? (
              <div className="text-center py-12 text-slate-500 text-sm">No member activity in this time range</div>
            ) : (
              <>
                <MemberActivityCharts
                  buckets={activityBuckets}
                  commitBuckets={commitActivity.buckets}
                  unreadableProjects={commitActivity.unreadableProjects}
                />

                {/* Stats Table */}
                {memberStats.length > 0 && (
                  <div className="mt-2">
                    <h3 className="text-xs text-slate-400 uppercase tracking-wider px-4 pt-3 pb-2">Member Stats</h3>
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="text-left text-xs text-slate-500 uppercase tracking-wider border-b border-slate-700">
                          <th className="px-4 py-3">Member</th>
                          <th className="px-4 py-3 text-right">Created</th>
                          <th className="px-4 py-3 text-right">Completed</th>
                          <th className="px-4 py-3 text-right">Assigned</th>
                          <th className="px-4 py-3 text-right">Comments</th>
                        </tr>
                      </thead>
                      <tbody>
                        {memberStats.map((stat) => (
                          <tr
                            key={stat.userId + stat.userName}
                            onClick={() => { setUserFilter(stat.userId); setTab('activity'); }}
                            className="border-b border-slate-700/50 hover:bg-slate-750 cursor-pointer transition-colors"
                          >
                            <td className="px-4 py-3 text-slate-200 font-medium">
                              <span className="flex items-center gap-1.5">
                                {stat.isAgent && <Bot className="w-3.5 h-3.5 text-purple-400 shrink-0" />}
                                {stat.userName}
                              </span>
                            </td>
                            <td className="px-4 py-3 text-right text-slate-400">{stat.tasksCreated}</td>
                            <td className="px-4 py-3 text-right text-slate-400">{stat.tasksCompleted}</td>
                            <td className="px-4 py-3 text-right text-slate-400">{stat.agentsAssigned}</td>
                            <td className="px-4 py-3 text-right text-slate-400">{stat.comments}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* Errors Tab — the project's own app's errors. */}
      {project && errorsOpened && (
        <div className="min-h-0 flex-1" style={tab === 'errors' ? undefined : { display: 'none' }} data-testid="reports-errors">
          <ErrorsView projectId={project.id} serverId={project.serverId} embedded />
        </div>
      )}

      {/* Activity Tab */}
      {tab === 'activity' && (
        <div className="flex-1 overflow-y-auto">
          {loading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="w-6 h-6 animate-spin text-slate-400" />
            </div>
          ) : entries.length === 0 ? (
            <div className="text-center py-12 text-slate-500 text-sm">No activity yet</div>
          ) : (
            <table className="w-full text-xs table-fixed">
              <colgroup>
                <col className="w-[110px]" />
                {serverWide && <col className="w-[140px]" />}
                <col />
                <col />
                <col className="w-[70px]" />
              </colgroup>
              <thead>
                <tr className="text-left text-[11px] text-slate-500 uppercase tracking-wider border-b border-slate-700">
                  <th className="pl-4 pr-2 py-2">User</th>
                  {serverWide && <th className="px-2 py-2">Project</th>}
                  <th className="px-2 py-2">Task</th>
                  <th className="px-2 py-2">Detail</th>
                  <th className="px-2 pr-4 py-2 text-right">Time</th>
                </tr>
              </thead>
              <tbody>
                {(() => {
                  // Group consecutive entries by user + task
                  const groups: ActivityLogEntry[][] = [];
                  for (const entry of entries) {
                    const prev = groups[groups.length - 1];
                    if (prev && prev[0].createdByName === entry.createdByName && prev[0].todoId === entry.todoId) {
                      prev.push(entry);
                    } else {
                      groups.push([entry]);
                    }
                  }
                  // Compute total row count per user-run (consecutive groups with same user)
                  // so we can rowSpan the user cell across multiple groups
                  const userRunRows: number[] = []; // userRunRows[gi] = total rows in this user-run, only set on first group of run
                  const userRunStart: boolean[] = []; // whether group gi starts a new user-run
                  for (let gi = 0; gi < groups.length; gi++) {
                    const isNewUser = gi === 0 || groups[gi][0].createdByName !== groups[gi - 1][0].createdByName;
                    userRunStart.push(isNewUser);
                    if (isNewUser) {
                      let totalRows = groups[gi].length;
                      for (let gj = gi + 1; gj < groups.length && groups[gj][0].createdByName === groups[gi][0].createdByName; gj++) {
                        totalRows += groups[gj].length;
                      }
                      userRunRows.push(totalRows);
                    } else {
                      userRunRows.push(0);
                    }
                  }

                  return groups.map((group, gi) => {
                    const first = group[0];
                    return group.map((entry, i) => {
                      const isFirstInGroup = i === 0;
                      const isLastInGroup = i === group.length - 1;
                      const showUser = isFirstInGroup && userRunStart[gi];
                      return (
                        <tr
                          key={entry.id}
                          className={`${isLastInGroup ? 'border-b border-slate-700/30' : ''} hover:bg-slate-750 transition-colors${opensTask(entry) ? ' cursor-pointer' : ''}`}
                          onClick={() => handleActivityClick(entry)}
                        >
                          {isFirstInGroup && (
                            <>
                              {showUser && (
                                <td rowSpan={userRunRows[gi]} className="pl-4 pr-2 py-2 text-slate-300 font-medium truncate align-top">{first.createdByName || '—'}</td>
                              )}
                              {serverWide && (
                                <td rowSpan={group.length} className="px-2 py-2 text-slate-400 truncate align-top">{projectOf(first)?.name || '—'}</td>
                              )}
                              <td rowSpan={group.length} className="px-2 py-2 text-blue-400 truncate align-top">{first.todoTitle || '—'}</td>
                            </>
                          )}
                          <td className="px-2 py-1.5">{renderDetail(entry, environmentsOf(entry))}</td>
                          {isFirstInGroup && (
                            <td rowSpan={group.length} className="px-2 pr-4 py-2 text-slate-500 whitespace-nowrap text-right align-top">{formatTime(first.createdAt)}</td>
                          )}
                        </tr>
                      );
                    });
                  });
                })()}
              </tbody>
            </table>
          )}

          {/* Pagination */}
          {!loading && total > 0 && (
            <div className="flex items-center justify-between px-4 py-2.5 border-t border-slate-700 text-xs text-slate-400">
              <div className="flex items-center gap-2">
                <span>Rows per page:</span>
                <select
                  value={pageSize}
                  onChange={(e) => { setPageSize(Number(e.target.value)); setPage(0); }}
                  className="bg-slate-700 text-slate-300 border border-slate-600 rounded px-1.5 py-0.5 outline-none focus:ring-1 focus:ring-blue-500"
                >
                  {[20, 30, 50, 100].map(n => (
                    <option key={n} value={n}>{n}</option>
                  ))}
                </select>
              </div>
              <div className="flex items-center gap-3">
                <span>{page * pageSize + 1}–{Math.min((page + 1) * pageSize, total)} of {total}</span>
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => setPage(p => p - 1)}
                    disabled={page === 0}
                    className="p-1 rounded hover:bg-slate-700 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                  >
                    <ChevronLeft className="w-4 h-4" />
                  </button>
                  <button
                    onClick={() => setPage(p => p + 1)}
                    disabled={page >= totalPages - 1}
                    className="p-1 rounded hover:bg-slate-700 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                  >
                    <ChevronRight className="w-4 h-4" />
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
