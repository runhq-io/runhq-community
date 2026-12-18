/**
 * useServerHomeNav — navigation handlers for the server-home (Dashboard)
 * landing on the desktop tab shell.
 *
 * The Dashboard is server-wide and lives outside the per-project tab system, so
 * clicking a project / channel / todo / job from it must LEAVE home and enter
 * the matching project tab. These handlers drive the same project-tab router
 * the rest of the shell uses (select project + active tab + canonical URL),
 * then `useServerTabRouting` reconciles the stores as usual.
 *
 * They are passed to <DashboardView/> as its optional `onOpen*` props; on mobile
 * the props are omitted and the Dashboard keeps its legacy channel/page model.
 */
import { useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import type { Todo, Job } from '@runhq/server-protocol';
import {
  useAppStore,
  useProjectStore,
  useJobStore,
  useChannelStore,
  useAgentEntityStore,
  useTabStore,
  type PaneSelection,
  type ToolId,
} from '@runhq/ui';
import { buildSelectionPath, buildServerSettingsPath, tabForChannelType } from './serverPath';
import { hydrateTabLayout } from '@/stores/tabLayoutSync';
import { rememberJobsView, resolveJobsViewJob } from '@/stores/jobsTabMemory';
import { rememberedViewQuery, todoViewQuery } from '@/stores/todoTabMemory';

export interface ServerHomeNav {
  onOpenProject: (projectId: string) => void;
  /**
   * Open an arbitrary pane selection in a project — what the channel pane's
   * rows do. It is `goProjectSelection` itself, exposed so the pane drives the
   * exact same path as the Dashboard's entries: select, re-scope the job, and
   * PUSH the canonical URL. The explicit navigate is what lets a pane click
   * leave a "parked" page (server home, Dashboard), where useServerTabRouting's
   * store→URL effect deliberately stands down.
   */
  onOpenSelection: (projectId: string, selection: PaneSelection) => void;
  onOpenChannel: (channelId: string) => void;
  onOpenTodo: (todo: Todo) => void;
  /** Same as onOpenTodo but keyed on ids — for callers that hold only the
   *  task's (projectId, todoId), e.g. a server-wide activity-log row. */
  onOpenTodoById: (projectId: string, todoId: string) => void;
  onOpenJob: (job: Job) => void;
  /** Same as onOpenJob but keyed on ids — for callers that only hold a
   *  (projectId, jobId) pair (e.g. a server-side dispatch response) rather than
   *  a full Job object. */
  onOpenJobById: (projectId: string, jobId: string) => void;
  onOpenAgents: () => void;
}

export function useServerHomeNav(serverId: string | undefined): ServerHomeNav | undefined {
  const navigate = useNavigate();

  return useMemo(() => {
    if (!serverId) return undefined;

    // Select a project + pane selection (+ job) and push its canonical URL. When
    // the project actually changes, useServerTabRouting's project-change effect
    // also settles the URL from the (now deep-linked) selection — consistent,
    // not fighting.
    const goProjectSelection = (
      projectId: string,
      selection: PaneSelection,
      jobId?: string,
      todoId?: string,
    ) => {
      useAgentEntityStore.getState().selectAgentEntity(null);
      useProjectStore.getState().selectProject(projectId);
      useTabStore.getState().select(projectId, selection);
      // Re-scope the (global) job selection to the project being entered: an
      // explicit job wins, else the project's own last-settled jobs view (so
      // returning to a project restores the job the user was looking at), else
      // none — another project's selection must never leak into this one.
      const onJobs = selection.kind === 'tab' && selection.tab === 'jobs';
      // A not-started job opens with no agent run selected beside it.
      const job = onJobs && todoId ? undefined : jobId ?? resolveJobsViewJob(projectId);
      useJobStore.getState().selectJob(job ?? null);
      if (onJobs) rememberJobsView(projectId, job ?? null);
      // An explicit task wins, else the project's remembered open task
      // (todoTabMemory).
      const query = todoId ? todoViewQuery(todoId) : rememberedViewQuery(projectId, selection);
      navigate(buildSelectionPath(serverId, projectId, selection, job) + query);
    };

    /** {@link goProjectSelection} for the callers that already hold a ToolId. */
    const goProjectTab = (projectId: string, tab: ToolId, jobId?: string, todoId?: string) =>
      goProjectSelection(projectId, { kind: 'tab', tab }, jobId, todoId);

    return {
      onOpenSelection: goProjectSelection,
      onOpenProject: (projectId) => {
        // Respect the project's PERSISTED active tab. On the first open of a
        // project this session its layout isn't in the store yet, so the layout
        // must be LOADED before we choose a tab — otherwise we'd read the store's
        // DEFAULT_TOOL, navigate there, and the project-change effect would then
        // read that eager `/…/<default>` URL back as a deep-link and pin (and
        // re-save) the guessed tab over the user's remembered one. Hydrating
        // first means a cold open lands straight on the remembered tab.
        // hydrateTabLayout is deduped per session, so a warm open is instant.
        void (async () => {
          useProjectStore.getState().selectProject(projectId);
          await hydrateTabLayout(projectId);
          const { selection } = useTabStore.getState().getLayout(projectId);
          goProjectSelection(projectId, selection);
        })();
      },
      onOpenChannel: (channelId) => {
        const ch = useChannelStore.getState().getChannel(channelId);
        const projectId = ch?.projectId ?? useProjectStore.getState().selectedProjectId;
        if (!projectId) return;
        goProjectTab(projectId, tabForChannelType(ch?.type, ch?.name));
      },
      onOpenTodo: (todo) => {
        const ch = useChannelStore.getState().getChannel(todo.channelId);
        const projectId = ch?.projectId ?? useProjectStore.getState().selectedProjectId;
        if (!projectId) return;
        // Open the clicked ticket itself, in Tickets — not whatever ticket
        // the tool last had open.
        goProjectTab(projectId, 'todo', undefined, todo.id);
      },
      onOpenTodoById: (projectId, todoId) => {
        if (!projectId || !todoId) return;
        goProjectTab(projectId, 'todo', undefined, todoId);
      },
      onOpenJob: (job) => {
        if (!job.projectId) return;
        goProjectTab(job.projectId, 'jobs', job.id);
      },
      onOpenJobById: (projectId, jobId) => {
        if (!projectId || !jobId) return;
        goProjectTab(projectId, 'jobs', jobId);
      },
      onOpenAgents: () => {
        // Agents are the server's, not a project's — they live in Server
        // settings › Agents. The in-memory settings tab wins over the URL
        // section on mount, so clear it first.
        useAppStore.getState().setServerSettingsTab(null);
        navigate(buildServerSettingsPath(serverId, 'agents'));
      },
    };
  }, [serverId, navigate]);
}
