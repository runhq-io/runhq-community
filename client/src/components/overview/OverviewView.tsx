/**
 * OverviewView — the project at a glance; the first tool, and where a
 * project opens. It is the default page of the left pane's WORKBENCH row —
 * the section, which is named for the place rather than for this page (see
 * `shell/channelGroups.ts`).
 *
 * One screen answering the questions a project's owner asks on arrival:
 * how is the business doing, what needs me, what is running, what shipped.
 * Three parts:
 *
 *  1. A header: the project, its repo and base branch, and the four actions
 *     that start work (New job, New ticket, Deploy, Settings) — each the SAME
 *     entry point the tools use (QuickTaskModal, the task modal, the Deploy
 *     tab, the Settings tab), never a second implementation. Under it, the
 *     SDK mark: whether the RunHQ SDK is set up on the client and on the
 *     backend (`SdkStatus`, the same mark the Server Dashboard's card
 *     carries), with the way into Settings › SDK.
 *  2. THE CARDS. Every figure on this page belongs to a tool, is declared by
 *     that tool in the catalog, and appears only if this user has that tool
 *     enabled for this project — so a project with Revenue switched off is
 *     not asked about MRR. They are one grid in the user's own order, dragged
 *     into place and remembered per project (`DashboardCardGrid`).
 *
 *     This used to be three hardcoded blocks: a fixed row of six business
 *     tiles, a row of four work tiles pointing at three tools, and two list
 *     panels. A tool could say nothing about itself, a new one had to be
 *     wired in by hand, and Revenue's figures were shown to people who had
 *     never enabled Revenue.
 *  3. Recent activity — the project's own feed. Not a card: it is not any one
 *     tool's, so there is no tool whose absence should take it away.
 *
 * Every figure is a link into the tool that lists it. Reads the stores only;
 * the one network call is the dashboard aggregate, which the Server
 * Dashboard makes too.
 */
import React, { useCallback, useMemo } from 'react';
import {
  CheckCircle, GitBranch, ListTodo, PlayCircle, Plus, Rocket, Settings, Sparkles, type LucideIcon,
} from 'lucide-react';
import type { Job, Todo } from '@runhq/server-protocol';
import {
  DEFAULT_STRIP_TOOLS, channelMatchesTab, enabledTools, isTodoAwaitingDeploy, isTodoAwaitingHuman,
  useAppStore, useChannels, useConnectionStore, useIsAdmin, useJobStore, useProjectStore, useTabStore,
  useChatDockStore, type ToolId,
} from '@runhq/ui';
import { useTodoStore } from '@/stores/todoStore';
import { openProjectGithubSettings } from '@/lib/openProjectGithubSettings';
import { Sparkline } from '@/pages/home/dashboard/Sparkline';
import { useServerDashboard } from '../dashboard/useServerDashboard';
import { DashboardCardGrid } from '../dashboard/DashboardCardGrid';
import type { DashboardRows, ToolDashboardContext } from '../dashboard/cardContext';
import { buildActivityFeed, computeProjectStats, relativeTime, EMPTY_PROJECT_STATS } from '../dashboard/projectStats';
import { describeBusiness, type BusinessTarget } from '../dashboard/businessFigures';
import { SdkStatus } from '../dashboard/SdkStatus';
import { SupportAgentAlert } from '../inbox/SupportAgentAlert';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from '../users/crmControls';

const NEEDS_HELP_LIMIT = 6;
const AWAITING_REVIEW_LIMIT = 6;
const RECENT_ACTIVITY_LIMIT = 10;

/**
 * A user who has arranged nothing. A module constant rather than a fresh
 * `[]`, so the store selector below returns the same reference every render
 * and the grid's memo is not invalidated on every tick.
 */
const NO_CARD_ORDER: readonly string[] = [];

export interface OverviewViewProps {
  projectId: string;
  /** Open a job in the Jobs tab (TabContent switches the tab and selects it). */
  onSelectJob: (jobId: string) => void;
}

/** A header action: the page's one primary (New job) or a quiet secondary. */
function QuickAction({ icon: Icon, label, onClick, primary }: { icon: LucideIcon; label: string; onClick: () => void; primary?: boolean }) {
  return (
    <button type="button" onClick={onClick} className={primary ? PRIMARY_BUTTON : SECONDARY_BUTTON}>
      <Icon className="h-3.5 w-3.5" aria-hidden />
      {label}
    </button>
  );
}

export const OverviewView: React.FC<OverviewViewProps> = ({ projectId, onSelectJob }) => {
  const project = useProjectStore((s) => s.projects.get(projectId));
  const serverId = useConnectionStore((s) => s.serverId);
  const isAdmin = useIsAdmin();
  const channels = useChannels();
  const allJobs = useJobStore((s) => Array.from(s.jobs.values()));
  const allTodos = useTodoStore((s) => Array.from(s.todos.values()));
  const countableTodos = useTodoStore((s) => (s.todoIndex ? Array.from(s.todoIndex.values()) : null)) ?? allTodos;
  const performance = useServerDashboard(serverId);
  const supportAgent = performance.supportAgentByProject.get(projectId);

  // Which tools this user has for this project, and how they arranged the
  // cards. Both are the persisted pane layout — the one place the product
  // means by "enabled" (the tool library adds to it, and the chat agent's
  // `enable_tool` changes it).
  const stripTabs = useTabStore((s) => s.layouts[projectId]?.stripTabs);
  const savedCardOrder = useTabStore((s) => s.layouts[projectId]?.dashboardCards) ?? NO_CARD_ORDER;
  const hydrated = useTabStore((s) => s.layouts[projectId] !== undefined);
  const enabled = useMemo(() => enabledTools(stripTabs ?? DEFAULT_STRIP_TOOLS), [stripTabs]);

  const stats = useMemo(
    () => computeProjectStats([projectId], channels, countableTodos, allJobs).get(projectId) ?? EMPTY_PROJECT_STATS,
    [projectId, channels, countableTodos, allJobs],
  );
  const projectJobs = useMemo(() => allJobs.filter((j) => j.projectId === projectId), [allJobs, projectId]);
  const todoChannelIds = useMemo(
    () => new Set(channels.filter((c) => c.projectId === projectId && channelMatchesTab(c, 'todo')).map((c) => c.id)),
    [channels, projectId],
  );
  /**
   * Is this todo — a full row, or the index entry that stands in for one —
   * part of this project? Index entries carry no `projectId`, which is why the
   * channel arm is not merely a legacy fallback: it is the only arm they take.
   */
  const inProject = useCallback(
    (t: { projectId?: string; channelId: string }) => (t.projectId ? t.projectId === projectId : todoChannelIds.has(t.channelId)),
    [projectId, todoChannelIds],
  );
  const projectTodos = useMemo(() => allTodos.filter(inProject), [allTodos, inProject]);
  const needsHelpJobs = useMemo(
    () => projectJobs.filter((j) => j.status === 'needs_help' && !j.archivedAt).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, NEEDS_HELP_LIMIT),
    [projectJobs],
  );
  const awaitingReview = useMemo(
    () => projectTodos.filter((t) => !t.isDeleted && isTodoAwaitingHuman(t)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, AWAITING_REVIEW_LIMIT),
    [projectTodos],
  );
  /**
   * Counted from `countableTodos` — the index when there is one — not from the
   * loaded rows.
   *
   * "Awaiting deploy" is `status === 'merged'`, a SETTLED status, and a lean
   * hydration carries rows for only the most recently updated slice of settled
   * history. Counting rows therefore drops every merged ticket older than that
   * slice — the very tickets this figure exists to chase — and the Deploy tab
   * badge, which counts the same predicate from the index, would disagree with
   * it on the same screen.
   */
  const awaitingDeploy = useMemo(
    () => countableTodos.filter((t) => inProject(t) && !(t as { isDeleted?: boolean }).isDeleted && isTodoAwaitingDeploy(t)).length,
    [countableTodos, inProject],
  );
  const activity = useMemo(() => buildActivityFeed(projectTodos, projectJobs, RECENT_ACTIVITY_LIMIT), [projectTodos, projectJobs]);
  const hasDeployEnvironments = (project?.deployConfig?.environments?.length ?? 0) > 0;

  // The business figures: the aggregate's traffic entry (tracking projects
  // only) and business entry (every project with a widget), worded once.
  const traffic = performance.byProject.get(projectId);
  const businessState = performance.dashboard ? 'answered' : performance.error ? 'unavailable' : 'pending';
  const figures = useMemo(
    () => describeBusiness({
      business: performance.businessByProject ? performance.businessByProject.get(projectId) : null,
      traffic,
    }),
    [performance.businessByProject, projectId, traffic],
  );

  // A failed business read is news only where a business figure is drawn: a
  // figure's tool may be off this strip, or parked for everyone.
  const showsBusiness = figures.some((f) => enabled.includes(f.target.tab));

  const openTab = useCallback((tab: ToolId) => {
    useTabStore.getState().selectTab(projectId, tab);
  }, [projectId]);
  // The SDK mark's button: Settings › SDK, deep-linked the way the Server
  // Dashboard's card does it.
  const openSdkSettings = useCallback(() => {
    useAppStore.getState().setProjectSettingsSection('sdk');
    openTab('settings');
  }, [openTab]);
  // The SDK verdict has the business figures' lifecycle, from the same
  // answer — except that an answer without verdicts (an older API) is an
  // unknown here even though the figures beside it are known.
  const sdkState = performance.sdkByProject
    ? 'answered'
    : performance.dashboard || performance.error ? 'unavailable' : 'pending';
  // A remedy's home is a section of Settings: deep-link it the way the
  // Dashboard's SDK mark and the CRM's gear do.
  const openTarget = useCallback((target: BusinessTarget) => {
    if (target.tab === 'settings') useAppStore.getState().setProjectSettingsSection(target.settings.section, target.settings.tab);
    if (target.tab !== 'settings' && target.section) useTabStore.getState().setToolPlace(projectId, target.tab, target.section);
    openTab(target.tab);
  }, [openTab, projectId]);
  // The support agent's alert opens the CRM, where it is looked after.
  const openCrm = useCallback(() => {
    useTabStore.getState().setToolPlace(projectId, 'users', 'overview');
    openTab('users');
  }, [openTab, projectId]);
  const newJob = useCallback(() => useJobStore.getState().setQuickTaskProjectId(projectId), [projectId]);
  const newTask = useCallback(() => {
    const [channelId] = todoChannelIds;
    if (channelId) useTodoStore.getState().requestCreateTask(channelId);
    else openTab('jobs');
  }, [todoChannelIds, openTab]);
  const openTask = useCallback((todo: Todo) => useTodoStore.getState().requestViewTask(todo.id), []);
  const askAssistant = useCallback(() => useChatDockStore.getState().showNew(projectId), [projectId]);
  const reorderCards = useCallback(
    (ids: string[]) => useTabStore.getState().reorderDashboardCards(projectId, ids),
    [projectId],
  );

  const rows: DashboardRows = useMemo(
    () => ({ needsHelpJobs, awaitingReview, onSelectJob, onOpenTask: openTask }),
    [needsHelpJobs, awaitingReview, onSelectJob, openTask],
  );
  const sparkline = traffic
    ? <Sparkline days={performance.dashboard?.days ?? []} values={traffic.visitsByDay} unit="visits" className="mt-1" />
    : null;
  const cardContext: ToolDashboardContext = useMemo(() => ({
    projectId,
    density: 'page',
    figures: stats,
    awaitingDeploy,
    business: { state: businessState, figures, sparkline },
    rows,
    openTool: openTab,
    openTarget,
  }), [projectId, stats, awaitingDeploy, businessState, figures, sparkline, rows, openTab, openTarget]);

  if (!project) {
    return (
      <div className="flex h-full items-center justify-center text-roomy">
        <p className="text-sm text-slate-400">Project not found</p>
      </div>
    );
  }

  const repo = project.github ? `${project.github.repoOwner}/${project.github.repoName}` : null;

  return (
    <div className="h-full overflow-y-auto text-roomy" data-testid="overview-view">
      <div className="mx-auto max-w-6xl space-y-6 px-5 py-6 sm:px-8 sm:py-8">
        {/* Header: the project, where its code lives, and the actions that start work. */}
        <header className="flex flex-wrap items-start gap-x-6 gap-y-4">
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-[22px] font-semibold tracking-tight text-slate-100">{project.name}</h1>
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-slate-400">
              {repo ? (
                <button type="button" onClick={() => openTab('commits')} className="inline-flex min-w-0 items-center gap-1.5 transition-colors hover:text-slate-200" title="Open the Git tab">
                  <GitBranch className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  <span className="truncate">{repo}</span>
                  {project.baseBranch && <span className="text-slate-500">· {project.baseBranch}</span>}
                </button>
              ) : isAdmin ? (
                <button type="button" onClick={() => openProjectGithubSettings(projectId)} className="inline-flex items-center gap-1.5 text-blue-300 transition-colors hover:text-blue-200" title="Connect GitHub in Project settings">
                  <GitBranch className="h-3.5 w-3.5" aria-hidden /> Connect GitHub
                </button>
              ) : null}
              {project.startingFolder && <span className="truncate text-slate-500" title={project.startingFolder}>{project.startingFolder}</span>}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <QuickAction icon={Plus} label="New job" onClick={newJob} primary />
            <QuickAction icon={ListTodo} label="New ticket" onClick={newTask} />
            <QuickAction icon={Rocket} label={hasDeployEnvironments ? 'Deploy' : 'Set up deploy'} onClick={() => openTab(hasDeployEnvironments ? 'deploy' : 'settings')} />
            <QuickAction icon={Sparkles} label="Ask the assistant" onClick={askAssistant} />
            {isAdmin && (
              <button type="button" onClick={() => openTab('settings')} aria-label="Settings" title="Project settings" className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-600 bg-slate-800/60 text-slate-300 transition-colors hover:border-slate-500 hover:bg-slate-700/60 hover:text-slate-100">
                <Settings className="h-3.5 w-3.5" aria-hidden />
              </button>
            )}
          </div>
        </header>

        {/* Silent while the agent answers; customers must never be the first to know it stopped. */}
        <SupportAgentAlert
          status={supportAgent?.status}
          onOpen={openCrm}
          openLabel="Open CRM"
        />

        <SdkStatus
          state={sdkState}
          sighting={performance.sdkByProject?.get(projectId)}
          projectName={project.name}
          density="page"
          onOpenSettings={openSdkSettings}
        />

        {/* The cards: one grid, every tool's own, in this user's order.
            Dragging is withheld until the layout has hydrated — committing
            before then would persist the DEFAULT order as if it were a
            choice, and the user's real one would never come back. */}
        <section aria-busy={performance.loading}>
          <DashboardCardGrid
            surface="project"
            enabled={enabled}
            savedOrder={savedCardOrder}
            ctx={cardContext}
            onReorder={hydrated ? reorderCards : undefined}
            aria-label="Dashboard cards"
          />
          {performance.error && showsBusiness && (
            <p role="alert" className="mt-2 text-xs text-amber-300">Business figures are unavailable — {performance.error}</p>
          )}
        </section>

        <section className="overflow-hidden rounded-xl border border-slate-700/70 bg-slate-800/50">
          <div className="flex items-center border-b border-slate-700/70 px-5 py-3.5">
            <h3 className="text-[15px] font-semibold text-slate-100">Recent activity</h3>
          </div>
          {activity.length === 0 ? (
            <p className="px-5 py-10 text-center text-sm text-slate-400">Nothing yet — start a job or add a task.</p>
          ) : (
            <ul className="divide-y divide-slate-700/60">
              {activity.map((event) => <ActivityLine key={`${event.kind}-${'job' in event ? event.job.id : event.todo.id}-${event.timestamp}`} event={event} onSelectJob={onSelectJob} onOpenTask={openTask} />)}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
};

/** What each feed entry says before the thing's name, and its glyph. */
const ACTIVITY_KIND: Record<ReturnType<typeof buildActivityFeed>[number]['kind'], { verb: string; icon: LucideIcon; tone: string }> = {
  todo_created: { verb: 'Task added', icon: ListTodo, tone: 'text-slate-400' },
  todo_done: { verb: 'Shipped', icon: Rocket, tone: 'text-emerald-300' },
  job_started: { verb: 'Job started', icon: PlayCircle, tone: 'text-blue-300' },
  job_completed: { verb: 'Job completed', icon: CheckCircle, tone: 'text-slate-400' },
};

function ActivityLine({ event, onSelectJob, onOpenTask }: {
  event: ReturnType<typeof buildActivityFeed>[number];
  onSelectJob: (jobId: string) => void;
  onOpenTask: (todo: Todo) => void;
}) {
  const { verb, icon: Icon, tone } = ACTIVITY_KIND[event.kind];
  const open = 'job' in event ? () => onSelectJob(event.job.id) : () => onOpenTask(event.todo);
  const name = 'job' in event ? jobLabel(event.job) : event.todo.title;
  return (
    <li>
      <button type="button" onClick={open} className="flex w-full min-w-0 items-center gap-3 px-5 py-3 text-left transition-colors hover:bg-slate-700/30">
        <Icon className={`h-4 w-4 shrink-0 ${tone}`} aria-hidden />
        <span className="min-w-0 flex-1 truncate text-sm text-slate-100">
          <span className="text-slate-400">{verb}:</span> {name}
        </span>
        <span className="shrink-0 text-xs tabular-nums text-slate-400">{relativeTime(event.timestamp)}</span>
      </button>
    </li>
  );
}

function jobLabel(job: Job): string {
  return job.name || 'Job';
}

export default OverviewView;
