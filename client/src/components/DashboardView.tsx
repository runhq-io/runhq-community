/**
 * DashboardView — the SERVER Dashboard: one server's projects, each as a card
 * with how it is doing as a business, over the aquarium of the server's
 * running jobs.
 *
 * The server-scoped counterpart of the Account Dashboard (`DashboardPage`,
 * every server as a card). Under the header, the server's business as a
 * whole: revenue, MRR, users, active users, traffic and open user requests
 * over the last 30 days, every project added up. Then a card per project,
 * carrying two kinds of figure:
 *  - The SAME six business figures for that project — from
 *    `GET /api/servers/:id/dashboard`, the cloud BE's aggregate of the
 *    cloud's business figures, overlaid by project id with placeholders
 *    until it answers (`useServerDashboard`),
 *    worded by `describeBusiness` so this card and the project's own
 *    Overview never disagree. A figure that cannot be answered yet names
 *    what to set up and opens where that lives.
 *  - LIVE work figures from the workspace stores — open tasks, running jobs
 *    (with how many need help), work in review — exact to the WebSocket.
 *  - Whether the RunHQ SDK is set up, half by half: the same aggregate says
 *    when and where widget.js was last seen booting on a site of the
 *    project's own (client) and when a token signed with the project's API
 *    secret last verified (backend), worded by `describeSdk` and drawn by
 *    `SdkStatus` — the same mark the project's Overview carries — with one
 *    button into Settings › SDK in every state.
 *
 * It is a DESTINATION, reached from the channel pane's Server Dashboard row
 * (and its URL, /server/:id/dashboard), and named in the shell's top bar the
 * way the Home hub's sections are; it draws no header and no close control of
 * its own.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { Project, Todo, Job, AgentStatus, MemberActivityBucket } from '@runhq/server-protocol';
import {
  Folder,
  CheckCircle,
  Plus,
  Sparkles,
  Play,
  RefreshCw,
  Trash2,
  Github,
  FolderPlus,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  enabledTools, isTodoAwaitingDeploy, isTodoAwaitingHuman, useProjectList, useProjectStore, useTabStore,
  type PaneSelection, type ToolId,
} from '@runhq/ui';
import {
  useAgentEntityList,
  useAgentEntityStore,
} from '@runhq/ui';
import { useJobStore, useActiveJobs } from '@runhq/ui';
import { useChannelStore, useChannels } from '@runhq/ui';
import { useAppStore } from '@runhq/ui';
import { useTodoStore } from '../stores/todoStore';
import { selectServerVersionLabel, useServerStatusStore } from '@runhq/ui';
import { useConnectionStore, useIsAdmin } from '@runhq/ui';
import { AnimatedProject } from './ProjectActivityScene';
import { SystemUsagePanel } from './sidebar/SystemUsagePanel';
import { AgentSprite } from './AgentSprite';
import { MiniActivityChart } from './dashboard/MiniActivityChart';
import { useServerDashboard } from './dashboard/useServerDashboard';
import {
  buildActivityFeed, channelToProjectMap, computeProjectStats, projectIdForTodo, relativeTime,
  EMPTY_PROJECT_STATS as EMPTY_STATS, type ActivityEvent, type ProjectStats,
} from './dashboard/projectStats';
import { buildServerReportsPath, buildServerSettingsPath } from '../pages/serverPath';
import { DeleteProjectModal } from './DeleteProjectModal';
import { useDragReorder } from '../hooks/useDragReorder';
import { createProjectEvent } from './build/createProjectEvent';
import { SERVER_DASHBOARD } from './shell/serverDashboard';
import { ActivityPanel, ActivityRow as Row } from './dashboard/ActivityPanel';
import { Sparkline } from '../pages/home/dashboard/Sparkline';
import { formatCompact, formatWindow } from '../pages/home/dashboard/format';
import type { ServerDashboardProject, ServerDashboardSdk } from '@/api/serverDashboardApi';
import { describeBusiness, describeServerBusiness, type BusinessFigure, type BusinessTarget } from './dashboard/businessFigures';
import { DashboardCardGrid } from './dashboard/DashboardCardGrid';
import type { ToolDashboardContext } from './dashboard/cardContext';
import { hydrateAllTabLayouts } from '../stores/tabLayoutSync';
import { BusinessGrid } from './dashboard/BusinessTile';
import { SdkStatus } from './dashboard/SdkStatus';
import { JOB_STATUS_GLYPH } from './dashboard/jobStatusGlyph';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from './users/crmControls';
import { CardHeader } from './dashboard/CardHeader';
import { ServerSpendCard } from './dashboard/ServerSpendCard';

const AGENT_PREVIEW_LIMIT = 4;
const REPORTS_CHART_RANGE_DAYS = 30;

const AGENT_STATUS_DOT: Record<AgentStatus, string> = {
  idle: 'bg-slate-500',
  working: 'bg-emerald-300',
  needs_help: 'bg-amber-300',
  completed: 'bg-slate-400',
};

/** A user who has arranged no cards; a constant, so the prop keeps one identity. */
const NO_CARD_ORDER: readonly string[] = [];

const RECENT_ACTIVITIES_LIMIT = 12;
const RECENT_JOBS_LIMIT = 8;
const NEEDS_HELP_LIMIT = 6;

// --- Project tile ---

/** A card's business overlay: what the server aggregate says about this project. */
interface ProjectBusiness {
  /**
   * `pending` until the aggregate has answered (placeholders); `unavailable`
   * when it failed and nothing has ever arrived (dashes — an unknown, never a
   * claim); `answered` once it has (figures, or their remedies).
   */
  state: 'pending' | 'unavailable' | 'answered';
  /** The six figures, worded by `describeBusiness`. */
  figures: BusinessFigure[];
  /** The project's traffic entry; undefined when it is not tracking (or nothing has arrived). */
  traffic: ServerDashboardProject | undefined;
  /** The aggregate's x-axis. */
  days: string[];
}

/** A card's SDK mark: whether widget.js has been seen on the project's own site. */
interface ProjectSdk {
  /** Same lifecycle as the business overlay — both come from one answer. */
  state: ProjectBusiness['state'];
  /** The project's sighting; undefined when it has no widget (or nothing has arrived). */
  sighting: ServerDashboardSdk | undefined;
}

interface ProjectTileProps {
  project: Project;
  stats: ProjectStats;
  sdk: ProjectSdk;
  /** The tools this user has enabled for THIS project — what decides its cards. */
  enabled: readonly ToolId[];
  /** This user's saved card order for this project; the same one its Overview uses. */
  savedCardOrder: readonly string[];
  /** Everything the cards read, at card density. */
  cardContext: ToolDashboardContext;
  /** Open the project's SDK settings (Settings › SDK). */
  onOpenSdkSettings: (projectId: string) => void;
  isDragging: boolean;
  isDropTarget: boolean;
  onDragStart: (e: React.DragEvent, projectId: string) => void;
  onDragEnter: (e: React.DragEvent, projectId: string) => void;
  onDrop: (e: React.DragEvent) => void;
  onDragEnd: (e: React.DragEvent) => void;
  onClick: (projectId: string) => void;
  onOpenChannel: (channelId: string) => void;
  /** Admin-only: request deletion of this project (opens a confirm dialog). */
  onDelete?: (projectId: string) => void;
}

const ProjectTile: React.FC<ProjectTileProps> = ({
  project,
  stats,
  sdk,
  enabled,
  savedCardOrder,
  cardContext,
  onOpenSdkSettings,
  isDragging,
  isDropTarget,
  onDragStart,
  onDragEnter,
  onDrop,
  onDragEnd,
  onClick,
  onOpenChannel,
  onDelete,
}) => {
  const accent = project.color || '#3b82f6';
  const hasBrowser = stats.browserChannels.length > 0;

  const handleNameClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isDragging) return;
    onClick(project.id);
  };

  return (
    <div
      draggable
      data-testid={`project-card-${project.id}`}
      onDragStart={(e) => onDragStart(e, project.id)}
      onDragEnter={(e) => onDragEnter(e, project.id)}
      onDragOver={(e) => e.preventDefault()}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
      className={`group relative flex w-full select-none flex-col rounded-xl border border-slate-700/70 bg-slate-800/90 text-left backdrop-blur-md transition-all cursor-grab active:cursor-grabbing hover:border-slate-600 ${
        isDragging ? 'opacity-30 scale-95' : ''
      } ${isDropTarget ? 'ring-2 ring-blue-300 ring-offset-1 ring-offset-slate-900' : ''}`}
    >
      {onDelete && (
        <button
          type="button"
          aria-label={`Delete ${project.name}`}
          title="Delete project"
          onClick={(e) => { e.stopPropagation(); onDelete(project.id); }}
          className="absolute top-3 right-3 z-10 rounded-md p-1.5 text-slate-500 opacity-0 transition-opacity hover:bg-slate-700/70 hover:text-rose-300 focus:opacity-100 focus:outline-none group-hover:opacity-100"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      )}
      <div className="flex items-center gap-3 px-5 pt-4 pr-12">
        {/* The project's own colour, on its mark only: the card is a card
            like every other, and the colour says whose it is. */}
        <span
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg"
          style={{ backgroundColor: accent + '26', color: accent }}
        >
          <Folder className="h-4 w-4" />
        </span>
        <button
          type="button"
          onClick={handleNameClick}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onClick(project.id);
            }
          }}
          title={project.name}
          className="-mx-1 min-w-0 flex-1 cursor-pointer truncate rounded px-1 py-0.5 text-left text-[15px] font-semibold text-slate-100 transition-colors hover:text-blue-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-300"
        >
          {project.name}
        </button>
      </div>
      <div className="px-5 pt-2.5">
        <SdkStatus
          state={sdk.state}
          sighting={sdk.sighting}
          projectName={project.name}
          density="card"
          onOpenSettings={() => onOpenSdkSettings(project.id)}
        />
      </div>
      {hasBrowser && (
        <div className="flex flex-wrap gap-1.5 px-5 pt-2.5">
          {stats.browserChannels.map((ch) => (
            <button
              key={ch.id}
              type="button"
              onClick={(e) => { e.stopPropagation(); onOpenChannel(ch.id); }}
              title={`Open ${ch.name}`}
              className="flex min-w-0 max-w-full items-center gap-1.5 rounded-md border border-slate-600 bg-slate-800/60 py-0.5 pl-1.5 pr-2 text-xs text-slate-200 transition-colors hover:border-slate-500 hover:bg-slate-700/60"
            >
              <Play className="h-3 w-3 shrink-0 fill-current text-emerald-300" />
              <span className="truncate">{ch.name}</span>
            </button>
          ))}
        </div>
      )}

      {/* The cards — exactly what the project's own Overview shows, from the
          same catalog, the same context and the same saved order, at card
          density: only the tools this user has enabled for THIS project, so a
          project with Revenue switched off is not asked about MRR here
          either. Not draggable: this card sits inside a grid that is itself
          draggable, and the order is the project's own — it is arranged on
          the project's page. */}
      <div className="mt-3 border-t border-slate-700/60 px-5 pt-3 pb-4">
        <DashboardCardGrid
          surface="server"
          enabled={enabled}
          savedOrder={savedCardOrder}
          ctx={cardContext}
          aria-label={`${project.name} dashboard cards`}
        />
      </div>
    </div>
  );
};

// --- Main view ---

export interface DashboardViewProps {
  /**
   * Optional navigation handlers. The desktop server-home shell injects these
   * to drive the project-tab router (select project + tab + canonical URL);
   * when omitted (mobile), the Dashboard falls back to the legacy channel/page
   * selection model.
   */
  onOpenProject?: (projectId: string) => void;
  /** Open a specific pane of a project — what the SDK mark's "Install" uses to reach Settings. */
  onOpenSelection?: (projectId: string, selection: PaneSelection) => void;
  onOpenChannel?: (channelId: string) => void;
  onOpenTodo?: (todo: Todo) => void;
  onOpenJob?: (job: Job) => void;
  onOpenAgents?: () => void;
}

export const DashboardView: React.FC<DashboardViewProps> = ({
  onOpenProject,
  onOpenSelection,
  onOpenChannel,
  onOpenTodo,
  onOpenJob,
  onOpenAgents,
}) => {
  // The build strings all live in the `welcome` namespace alongside the
  // composer's, so this entry point names the same action the same way.
  const { t } = useTranslation('welcome');
  const projects = useProjectList();
  const agents = useAgentEntityList();
  const activeJobs = useActiveJobs();
  const channels = useChannels();
  const reorderProjects = useProjectStore((s) => s.reorder);
  const deleteProject = useProjectStore((s) => s.deleteProject);

  // Admin-only project deletion from the server-home grid. `pendingDelete` holds
  // the project awaiting confirmation (null = no dialog open).
  const [pendingDelete, setPendingDelete] = useState<Project | null>(null);

  // Subscriptions for the top-row system-metrics card. The card reuses the same
  // SystemUsagePanel that previously lived at the bottom of the sidebar.
  const systemUsage = useServerStatusStore((s) => s.systemUsage);
  const serverVersion = useServerStatusStore(selectServerVersionLabel);
  const serverProvider = useServerStatusStore((s) => s.serverProvider);
  const serverId = useConnectionStore((s) => s.serverId);
  const serverName = useConnectionStore((s) => s.serverName);
  const isAdmin = useIsAdmin();
  const setServerSettingsTab = useAppStore((s) => s.setServerSettingsTab);
  const setCurrentPage = useAppStore((s) => s.setCurrentPage);

  // The performance layer: each project's traffic and revenue over the window.
  const performance = useServerDashboard(serverId);
  const openProcessManager = useAppStore((s) => s.setProcessManagerOpen);
  const navigate = useNavigate();
  // "Upgrade" on the system-usage card → server-settings page, Machine section.
  // Server settings is URL-driven, so this is a plain navigation.
  const openMachineSettings = useCallback(() => {
    setServerSettingsTab('machine');
    if (serverId) navigate(buildServerSettingsPath(serverId));
  }, [setServerSettingsTab, serverId, navigate]);
  // "Clean up" on the disk row → the Storage section, the same way.
  const openStorageSettings = useCallback(() => {
    setServerSettingsTab('storage');
    if (serverId) navigate(buildServerSettingsPath(serverId, 'storage'));
  }, [setServerSettingsTab, serverId, navigate]);

  // "Usage" on the spend card → the Usage section, the same way.
  const openUsageSettings = useCallback(() => {
    setServerSettingsTab('usage');
    if (serverId) navigate(buildServerSettingsPath(serverId, 'usage'));
  }, [setServerSettingsTab, serverId, navigate]);

  // Drag-to-reorder for the project grid — shared with the server-settings
  // Projects list so both surfaces reorder identically (see useDragReorder).
  const {
    items: orderedProjects,
    draggedId,
    onDragStart: handleDragStart,
    onDragEnter: handleDragEnter,
    onDrop: handleDrop,
    onDragEnd: handleDragEnd,
  } = useDragReorder(projects, reorderProjects);

  // --- Lookups for activity rows ---

  // channelId → projectId. Used to attribute todos (whose t.projectId is deprecated/empty
  // for newer rows) to their owning project via t.channelId.
  const channelToProject = useMemo(() => channelToProjectMap(channels), [channels]);

  const projectMap = useMemo(() => {
    const m = new Map<string, Project>();
    for (const p of projects) m.set(p.id, p);
    return m;
  }, [projects]);

  const agentMap = useMemo(() => {
    const m = new Map<string, typeof agents[number]>();
    for (const a of agents) m.set(a.id, a);
    return m;
  }, [agents]);

  // --- Activity datasets ---

  const allTodos = useTodoStore((s) => Array.from(s.todos.values()));
  // Counts come from the index, which covers every todo; the rows are only
  // the active + recently settled ones (see todoStore).
  const countableTodos = useTodoStore((s) => (s.todoIndex ? Array.from(s.todoIndex.values()) : null)) ?? allTodos;

  const allJobs = useJobStore((s) => Array.from(s.jobs.values()));

  // Per-project aggregated stats — the same derivation the Overview tab uses.
  const projectIds = useMemo(() => projects.map((p) => p.id), [projects]);
  const projectStatsMap = useMemo(
    () => computeProjectStats(projectIds, channels, countableTodos, allJobs),
    [projectIds, channels, countableTodos, allJobs],
  );

  // Synthesized server-wide activity feed, newest first, capped.
  const recentActivities = useMemo(() => buildActivityFeed(allTodos, allJobs, RECENT_ACTIVITIES_LIMIT), [allTodos, allJobs]);

  const recentlyCompletedJobs = useMemo(() => {
    return allJobs
      .filter((j) => j.status === 'completed' && !j.archivedAt)
      .slice()
      .sort((a, b) => (b.closedAt ?? b.updatedAt) - (a.closedAt ?? a.updatedAt))
      .slice(0, RECENT_JOBS_LIMIT);
  }, [allJobs]);

  const needsHelpJobs = useMemo(() => {
    return allJobs
      .filter((j) => j.status === 'needs_help' && !j.archivedAt)
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, NEEDS_HELP_LIMIT);
  }, [allJobs]);

  // --- Stats ---

  // Used by the "Needs attention" activity panel further down — not for the
  // top-row card (which now shows system metrics, not abstract counts).
  const needsHelpCount = needsHelpJobs.length;

  // 30-day activity buckets feeding the Reports card mini chart. Re-fetched when
  // the connected serverId changes; the dashboard already shows real-time data
  // via stores, so a one-shot aggregate fetch is sufficient here.
  const [activityBuckets, setActivityBuckets] = useState<MemberActivityBucket[]>([]);
  const [activityLoading, setActivityLoading] = useState(true);
  useEffect(() => {
    if (!serverId) {
      setActivityBuckets([]);
      setActivityLoading(false);
      return;
    }
    let cancelled = false;
    setActivityLoading(true);
    const end = Date.now();
    const start = end - REPORTS_CHART_RANGE_DAYS * 24 * 60 * 60 * 1000;
    window.server?.activityLog?.memberActivity?.(start, end, 'day')
      .then((result) => {
        if (cancelled) return;
        setActivityBuckets(result?.buckets ?? []);
      })
      .catch(() => {
        if (cancelled) return;
        setActivityBuckets([]);
      })
      .finally(() => {
        if (cancelled) return;
        setActivityLoading(false);
      });
    return () => { cancelled = true; };
  }, [serverId]);

  const visibleAgents = agents.slice(0, AGENT_PREVIEW_LIMIT);
  const extraAgentCount = Math.max(0, agents.length - AGENT_PREVIEW_LIMIT);

  // --- Navigation ---
  //
  // Each interaction has a legacy fallback (the mobile/persistent-channel model:
  // select a channel + set currentPage='home') and an injected desktop handler
  // (props) that drives the project-tab router. The effective handlers below
  // prefer the injected one when present.

  // Legacy: clicking a project tile focuses the project in the sidebar
  // (scroll-to-top + outline) without leaving the dashboard.
  const legacyFocusProject = useCallback((projectId: string) => {
    useProjectStore.getState().highlightProject(projectId);
  }, []);

  const legacyOpenChannel = useCallback((channelId: string) => {
    useProjectStore.getState().selectProject(null);
    useAgentEntityStore.getState().selectAgentEntity(null);
    useJobStore.getState().selectJob(null);
    useChannelStore.getState().selectChannel(channelId);
    useAppStore.getState().setCurrentPage('home');
  }, []);

  const legacyOpenTodo = useCallback((todo: Todo) => {
    // Navigate to the todo's channel — TodoView will render and the user can find the row.
    useProjectStore.getState().selectProject(null);
    useAgentEntityStore.getState().selectAgentEntity(null);
    useJobStore.getState().selectJob(null);
    useChannelStore.getState().selectChannel(todo.channelId);
    useAppStore.getState().setCurrentPage('home');
  }, []);

  const legacyOpenJob = useCallback((job: Job) => {
    useJobStore.getState().savePreJobSelection({
      channelId: useChannelStore.getState().selectedChannelId,
      projectId: useProjectStore.getState().selectedProjectId,
    });
    useProjectStore.getState().selectProject(null);
    useAgentEntityStore.getState().selectAgentEntity(null);
    useChannelStore.getState().selectChannel(null);
    useJobStore.getState().selectJob(job.id);
    useAppStore.getState().setCurrentPage('home');
  }, []);

  // The SDK mark's button: Project Settings › SDK, which is the whole
  // install — one tag, the tracking switch and the server-side steps, with
  // no board tabs to wade through. The routed shell pushes the settings URL;
  // the legacy shell selects the tab.
  const openSdkSettings = useCallback((projectId: string) => {
    useAppStore.getState().setProjectSettingsSection('sdk');
    if (onOpenSelection) {
      onOpenSelection(projectId, { kind: 'tab', tab: 'settings' });
      return;
    }
    useProjectStore.getState().selectProject(projectId);
    useTabStore.getState().selectTab(projectId, 'settings');
  }, [onOpenSelection]);

  // A business figure's destination: the tab that lists it, or — for a
  // remedy — the Settings section where the fix lives, deep-linked the same
  // way the SDK mark's button is.
  const openTarget = useCallback((projectId: string, target: BusinessTarget) => {
    if (target.tab === 'settings') useAppStore.getState().setProjectSettingsSection(target.settings.section, target.settings.tab);
    if (target.tab !== 'settings' && target.section) useTabStore.getState().setToolPlace(projectId, target.tab, target.section);
    if (onOpenSelection) {
      onOpenSelection(projectId, { kind: 'tab', tab: target.tab });
      return;
    }
    useProjectStore.getState().selectProject(projectId);
    useTabStore.getState().selectTab(projectId, target.tab);
  }, [onOpenSelection]);

  const serverFigures = useMemo(() => describeServerBusiness(performance.dashboard), [performance.dashboard]);
  const figuresByProject = useMemo(
    () => new Map(projects.map((p) => [p.id, describeBusiness({
      business: performance.businessByProject ? performance.businessByProject.get(p.id) : null,
      traffic: performance.byProject.get(p.id),
    })])),
    [projects, performance.businessByProject, performance.byProject],
  );
  const businessState: ProjectBusiness['state'] = performance.dashboard ? 'answered' : performance.error ? 'unavailable' : 'pending';

  // Every project's card grid needs that project's OWN tool layout, and a
  // layout hydrates lazily on select — so on this page most of them have
  // never been fetched. One bulk read of the caller's own rows fills them
  // all; it skips any project already hydrated, so it can never clobber a
  // local change.
  useEffect(() => { void hydrateAllTabLayouts(); }, [serverId]);
  const tabLayouts = useTabStore((s) => s.layouts);

  // Awaiting deploy is not part of `ProjectFigures`: it counts a SETTLED
  // status, so it is counted from the index (`countableTodos`) rather than
  // the loaded rows — a lean hydration keeps rows for only the newest slice
  // of settled history, which is exactly the tickets this figure chases.
  const awaitingDeployByProject = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of countableTodos) {
      if ((t as { isDeleted?: boolean }).isDeleted || !isTodoAwaitingDeploy(t)) continue;
      const projId = projectIdForTodo(t, channelToProject);
      if (!projId) continue;
      counts.set(projId, (counts.get(projId) ?? 0) + 1);
    }
    return counts;
  }, [countableTodos, channelToProject]);

  // Resolved BEFORE the card contexts below, which close over them AND name
  // them in a dependency array — a dep array is evaluated during render, so
  // declaring these after it is a temporal dead zone that throws on every
  // render of the whole page, not a lint nit.
  const openProject = onOpenProject ?? legacyFocusProject;
  const openChannel = onOpenChannel ?? legacyOpenChannel;
  const openTodo = onOpenTodo ?? legacyOpenTodo;
  const openJob = onOpenJob ?? legacyOpenJob;

  /**
   * What each project's cards read. The SAME context shape the project's own
   * Overview builds, at card density — which is what lets one card component
   * serve both surfaces and keeps the two from ever disagreeing.
   *
   * The row lists are supplied honestly even though no PANEL card declares
   * the `server` surface today: a context that lied with empty arrays would
   * quietly break the first panel anyone promotes to this surface.
   */
  const cardContextByProject = useMemo(() => {
    const byProject = new Map<string, ToolDashboardContext>();
    for (const p of projects) {
      const stats = projectStatsMap.get(p.id) ?? EMPTY_STATS;
      byProject.set(p.id, {
        projectId: p.id,
        density: 'card',
        figures: stats,
        awaitingDeploy: awaitingDeployByProject.get(p.id) ?? 0,
        business: {
          state: businessState,
          figures: figuresByProject.get(p.id) ?? [],
          sparkline: performance.byProject.get(p.id)
            ? (
              <Sparkline
                days={performance.dashboard?.days ?? []}
                values={performance.byProject.get(p.id)!.visitsByDay}
                unit="visits"
                className="mt-0.5"
              />
            )
            : null,
        },
        rows: {
          needsHelpJobs: allJobs
            .filter((j) => j.projectId === p.id && j.status === 'needs_help' && !j.archivedAt)
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .slice(0, NEEDS_HELP_LIMIT),
          awaitingReview: allTodos
            .filter((t) => !t.isDeleted && projectIdForTodo(t, channelToProject) === p.id && isTodoAwaitingHuman(t))
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .slice(0, NEEDS_HELP_LIMIT),
          onSelectJob: (jobId: string) => {
            const job = allJobs.find((j) => j.id === jobId);
            if (job) openJob(job);
          },
          onOpenTask: (todo: Todo) => openTodo(todo),
        },
        openTool: (tool: ToolId) => openTarget(p.id, { tab: tool } as BusinessTarget),
        openTarget: (target: BusinessTarget) => openTarget(p.id, target),
        openChannel,
      });
    }
    return byProject;
  }, [
    projects, projectStatsMap, serverId, awaitingDeployByProject, businessState, figuresByProject,
    performance.byProject, performance.dashboard, allJobs, allTodos, channelToProject, openJob,
    openTodo, openTarget, openChannel,
  ]);


  // --- Render helpers ---

  const renderActivityRow = (event: ActivityEvent) => {
    let key: string;
    let icon: React.ReactNode;
    let iconClass: string;
    let verb: string;
    let title: string;
    let projId: string | null;
    let onClickHandler: () => void;
    if (event.kind === 'todo_created') {
      key = `tc-${event.todo.id}`;
      icon = <Plus className="w-4 h-4" />;
      iconClass = 'text-slate-400';
      verb = 'Task added';
      title = event.todo.title;
      projId = projectIdForTodo(event.todo, channelToProject);
      onClickHandler = () => openTodo(event.todo);
    } else if (event.kind === 'todo_done') {
      key = `td-${event.todo.id}`;
      icon = <CheckCircle className="w-4 h-4" />;
      iconClass = 'text-emerald-300';
      verb = 'Shipped';
      title = event.todo.title;
      projId = projectIdForTodo(event.todo, channelToProject);
      onClickHandler = () => openTodo(event.todo);
    } else if (event.kind === 'job_started') {
      key = `js-${event.job.id}`;
      icon = <Sparkles className="w-4 h-4" />;
      iconClass = 'text-blue-300';
      verb = 'Job started';
      const agent = agentMap.get(event.job.agentId);
      title = event.job.name || agent?.name || 'Job';
      projId = event.job.projectId;
      onClickHandler = () => openJob(event.job);
    } else {
      key = `jc-${event.job.id}`;
      icon = <CheckCircle className="w-4 h-4" />;
      iconClass = 'text-slate-400';
      verb = 'Job completed';
      const agent = agentMap.get(event.job.agentId);
      title = event.job.name || agent?.name || 'Job';
      projId = event.job.projectId;
      onClickHandler = () => openJob(event.job);
    }
    const project = projId ? projectMap.get(projId) : undefined;
    return (
      <Row key={key} onClick={onClickHandler}>
        <span className={`shrink-0 ${iconClass}`} title={verb}>
          {icon}
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm text-slate-100">{title}</div>
          <div className="truncate text-xs text-slate-400">{project ? `${verb} · ${project.name}` : verb}</div>
        </div>
        <span className="w-14 shrink-0 text-right text-xs tabular-nums text-slate-400">{relativeTime(event.timestamp)}</span>
      </Row>
    );
  };

  const renderJobRow = (job: Job, options: { useStatusFromState?: boolean; timestampMs: number }) => {
    const presentation = options.useStatusFromState
      ? JOB_STATUS_GLYPH[job.status]
      : JOB_STATUS_GLYPH.completed;
    const project = projectMap.get(job.projectId);
    const agent = agentMap.get(job.agentId);
    const name = job.name || agent?.name || 'Job';
    const detail = [project?.name, agent?.name].filter(Boolean).join(' · ');
    return (
      <Row key={job.id} onClick={() => openJob(job)}>
        <span className={`shrink-0 ${presentation.color}`} title={presentation.label}>
          {presentation.icon}
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm text-slate-100">{name}</div>
          {detail && <div className="truncate text-xs text-slate-400">{detail}</div>}
        </div>
        <span className="w-14 shrink-0 text-right text-xs tabular-nums text-slate-400">{relativeTime(options.timestampMs)}</span>
      </Row>
    );
  };

  const openAgents = onOpenAgents ?? (() => {
    useChannelStore.getState().selectChannel(null);
    useProjectStore.getState().selectProject(null);
    useJobStore.getState().selectJob(null);
    setCurrentPage('agents');
  });

  return (
    <div className="relative h-full w-full overflow-hidden bg-slate-900 text-roomy">
      {/* Aquarium backdrop — server-wide active jobs swim across the dashboard */}
      <div className="absolute inset-0 pointer-events-none opacity-50">
        <AnimatedProject
          activeJobs={activeJobs}
          agents={agents}
          todos={allTodos}
        />
      </div>
      <div className="absolute inset-0 bg-slate-900/60 pointer-events-none" aria-hidden="true" />

      <div className="relative h-full overflow-y-auto">
        <div className="mx-auto max-w-7xl space-y-6 px-5 py-6 sm:px-8 sm:py-8">
          {/* Page header — the Account Dashboard's shape (title, what it
              covers and over which window, the actions on the right), one
              level down: this one is the server's. The shell's top bar names
              the page too; this is the document's own h1. */}
          <header className="flex flex-wrap items-start justify-between gap-x-6 gap-y-4">
            <div className="min-w-0">
              <h1 className="text-[22px] font-semibold tracking-tight text-slate-100">{SERVER_DASHBOARD.label}</h1>
              <p className="mt-1 truncate text-sm text-slate-400">
                {`Every project on ${serverName || 'this server'}`}
                {performance.dashboard && ` · ${formatWindow(performance.dashboard.from, performance.dashboard.to)}`}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {isAdmin && (
                // ONE way in: the consolidated modal, opening on its
                // prompt-first path (its picker offers the blank and GitHub paths).
                <button
                  type="button"
                  onClick={() => window.dispatchEvent(createProjectEvent('build'))}
                  className={PRIMARY_BUTTON}
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden />
                  {t('newProject')}
                </button>
              )}
              <button
                type="button"
                onClick={performance.reload}
                aria-label="Refresh"
                title="Refresh"
                className={ICON_BUTTON}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${performance.loading ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </header>

          {performance.error && serverFigures.length > 0 && (
            <p role="alert" className="rounded-lg border border-amber-300/25 bg-amber-300/10 px-4 py-2.5 text-sm text-amber-200">
              Business figures are unavailable — {performance.error}. Your projects are still listed below.
            </p>
          )}

          {/* The server's business as a whole — every project added up. A
              server with no projects has no business to add up, and with
              every figure's tool parked there is no figure to draw. */}
          {projects.length > 0 && serverFigures.length > 0 && (
            <section aria-label="Server business" aria-busy={performance.loading}>
              <BusinessGrid state={businessState} figures={serverFigures} density="page" />
            </section>
          )}

          {/* The machine at the top: its load (a full disk or exhausted memory
              stops every job on the server, so it must be seen first), its
              agents, and the team's activity over the month — each card the
              way into the page that manages it. */}
          <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-3">
            <section className="overflow-hidden rounded-xl border border-slate-700/70 bg-slate-800/90 backdrop-blur-md">
              {systemUsage && (
                <SystemUsagePanel
                  systemUsage={systemUsage}
                  serverVersion={serverVersion}
                  serverProvider={serverProvider}
                  isAdmin={isAdmin}
                  onOpenMachineSettings={openMachineSettings}
                  onOpenStorageSettings={openStorageSettings}
                  onProcessCountClick={() => openProcessManager(true)}
                />
              )}
            </section>

            <section className="flex flex-col overflow-hidden rounded-xl border border-slate-700/70 bg-slate-800/90 backdrop-blur-md">
              <CardHeader title="Agents" count={agents.length} action="Agents" onAction={openAgents} />
              <div className="flex-1 py-1.5">
                {agents.length === 0 ? (
                  <p className="px-5 py-6 text-center text-sm text-slate-400">No agents yet</p>
                ) : (
                  <ul>
                    {visibleAgents.map((a) => {
                      const status: AgentStatus = a.currentStatus ?? 'idle';
                      return (
                        <li key={a.id} className="flex min-w-0 items-center gap-3 px-5 py-1.5">
                          <span className="flex h-6 w-6 shrink-0 items-center justify-center">
                            <AgentSprite character={a.character ?? null} status={status} size={22} />
                          </span>
                          <span className="min-w-0 flex-1 truncate text-sm text-slate-200" title={a.name}>{a.name}</span>
                          <span
                            className={`h-1.5 w-1.5 shrink-0 rounded-full ${AGENT_STATUS_DOT[status] ?? 'bg-slate-500'}`}
                            title={status.replace('_', ' ')}
                          />
                        </li>
                      );
                    })}
                    {extraAgentCount > 0 && (
                      <li className="px-5 py-1.5 text-xs text-slate-400">+{extraAgentCount} more</li>
                    )}
                  </ul>
                )}
              </div>
            </section>

            <section className="flex flex-col overflow-hidden rounded-xl border border-slate-700/70 bg-slate-800/90 backdrop-blur-md">
              {/* The server-wide summary; its link opens the server-wide
                  Reports page. Each project also has its own Reports tool. */}
              <CardHeader
                title="Reports"
                note="30 days"
                action="Reports"
                onAction={serverId ? () => navigate(buildServerReportsPath(serverId)) : undefined}
              />
              <div className="flex flex-1 items-end px-3 pt-2 pb-3">
                <MiniActivityChart buckets={activityBuckets} loading={activityLoading} />
              </div>
            </section>
          </div>

          {/* What the server costs, and what for — under the machine, above
              the projects. Billed to the owner, so shown to those who can
              change what drives it (owner + admins), as the BE gates it. */}
          {isAdmin && serverId && (
            <ServerSpendCard serverId={serverId} onOpenUsage={openUsageSettings} />
          )}

          {/* The projects, under the machine that runs them. */}
          <section aria-labelledby="server-dashboard-projects">
            <h2 id="server-dashboard-projects" className="mb-3 flex items-baseline gap-2 text-[15px] font-semibold text-slate-100">
              Projects
              {projects.length > 0 && <span className="text-sm font-normal tabular-nums text-slate-400">{projects.length}</span>}
            </h2>
            {/* One column on a phone (a card carries its figures three abreast,
                so two cards side by side would crush them); from sm: up an
                auto-fill density that scales to wide screens. `items-start`:
                a card is as tall as its own content — a project shows only the
                cards of the tools it has, and levelling would leave a
                half-empty card beside a full one. */}
            <div className="grid grid-cols-1 items-start gap-4 sm:[grid-template-columns:repeat(auto-fill,minmax(340px,1fr))]">
              {orderedProjects.map((p) => {
                const stats = projectStatsMap.get(p.id) ?? EMPTY_STATS;
                return (
                  <ProjectTile
                    key={p.id}
                    project={p}
                    stats={stats}
                    enabled={enabledTools(tabLayouts[p.id]?.stripTabs)}
                    savedCardOrder={tabLayouts[p.id]?.dashboardCards ?? NO_CARD_ORDER}
                    cardContext={cardContextByProject.get(p.id)!}
                    sdk={{
                      state: performance.sdkByProject
                        ? 'answered'
                        : performance.dashboard || performance.error ? 'unavailable' : 'pending',
                      sighting: performance.sdkByProject?.get(p.id),
                    }}
                    onOpenSdkSettings={openSdkSettings}
                    isDragging={draggedId === p.id}
                    isDropTarget={false}
                    onDragStart={handleDragStart}
                    onDragEnter={handleDragEnter}
                    onDrop={handleDrop}
                    onDragEnd={handleDragEnd}
                    onClick={openProject}
                    onOpenChannel={openChannel}
                    onDelete={isAdmin ? (id) => setPendingDelete(projects.find((p) => p.id === id) ?? null) : undefined}
                  />
                );
              })}
            </div>
            {projects.length === 0 && (
              <div className="rounded-xl border border-dashed border-slate-700 bg-slate-800/60 px-6 py-10 text-center backdrop-blur-md">
                <p className="text-[15px] font-semibold text-slate-100">No projects yet</p>
                {isAdmin ? (
                  <>
                    <p className="mt-1 text-sm text-slate-400">Describe one and an agent builds it, or bring your own code.</p>
                    <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
                      {/* The three paths of the one New Project modal, each
                          opening it on its own path. */}
                      <button onClick={() => window.dispatchEvent(createProjectEvent('build'))} className={PRIMARY_BUTTON}>
                        <Sparkles className="h-3.5 w-3.5" aria-hidden /> {t('newProjectModeBuild')}
                      </button>
                      <button onClick={() => window.dispatchEvent(createProjectEvent('github'))} className={SECONDARY_BUTTON}>
                        <Github className="h-3.5 w-3.5" aria-hidden /> Import from GitHub
                      </button>
                      <button onClick={() => window.dispatchEvent(createProjectEvent('blank'))} className={SECONDARY_BUTTON}>
                        <FolderPlus className="h-3.5 w-3.5" aria-hidden /> Blank project
                      </button>
                    </div>
                  </>
                ) : (
                  <p className="mt-1 text-sm text-slate-400">Ask a server admin to create the first project.</p>
                )}
              </div>
            )}
          </section>

          {/* What happened across the server, and what is stuck on a person. */}
          <div className={`grid grid-cols-1 items-start gap-4 ${needsHelpCount > 0 ? 'lg:grid-cols-3' : 'lg:grid-cols-2'}`}>
            {needsHelpCount > 0 && (
              <ActivityPanel
                title="Needs attention"
                emptyHint="No jobs need attention right now."
                count={needsHelpCount}
                tone="attention"
              >
                {needsHelpJobs.map((job) =>
                  renderJobRow(job, { useStatusFromState: true, timestampMs: job.updatedAt }),
                )}
              </ActivityPanel>
            )}
            <ActivityPanel
              title="Recent activities"
              emptyHint="Server activity will show up here."
              count={recentActivities.length}
            >
              {recentActivities.map(renderActivityRow)}
            </ActivityPanel>
            <ActivityPanel
              title="Recently completed"
              emptyHint="Completed jobs will show up here."
              count={recentlyCompletedJobs.length}
            >
              {recentlyCompletedJobs.map((job) =>
                renderJobRow(job, {
                  useStatusFromState: false,
                  timestampMs: job.closedAt ?? job.updatedAt,
                }),
              )}
            </ActivityPanel>
          </div>
        </div>
      </div>

      {/* Delete-project confirmation (admin-only). Shares the type-the-name
          DeleteProjectModal with every other delete entry point, so the tile's
          hover-revealed trash icon can't be a shortcut around the friction. */}
      {pendingDelete && (
        <DeleteProjectModal
          projectName={pendingDelete.name}
          onConfirm={async (confirmedName) => {
            await deleteProject(pendingDelete.id, confirmedName);
            setPendingDelete(null);
          }}
          onCancel={() => setPendingDelete(null)}
        />
      )}
    </div>
  );
};

/** A square icon button the size of the header's primary. */
const ICON_BUTTON =
  'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-600 bg-slate-800/60 text-slate-300 transition-colors hover:border-slate-500 hover:bg-slate-700/60 hover:text-slate-100';

export default DashboardView;
