/**
 * TabContent — the channel pane's view host.
 *
 * It does two things and nothing else:
 *
 *  1. Resolves, ONCE, the shared state every tool's view might need (the
 *     project, the selected job, the project's channels, the Todo list's own
 *     selection) into a `ToolViewContext`, because hooks cannot run per
 *     branch.
 *  2. Keeps every visited selection MOUNTED behind the active one, so a round
 *     trip never rebuilds a pane.
 *
 * WHICH view a tool mounts is not here: it is the tool registry
 * (`client/src/tools/toolViews.tsx`), an exhaustive `Record<ToolId, ToolView>`
 * beside the catalog that declares the tools. This file used to carry a
 * fifteen-arm `switch (tab)` whose `default` returned `null` — a catalog meant
 * to grow into the hundreds cannot have a router that fails silently for a
 * tool nobody remembered to add.
 *
 * A selection is either a TOOL (`{kind:'tab'}`) or the TOOL LIBRARY
 * (`{kind:'library'}`) — the page that lists every tool, which are enabled
 * here and which are available. Chat rooms are not selections at all: they
 * open in the chat dock beside whatever is on screen (`ChatDock`).
 */
import { useMarkShownNotificationsRead } from '../notifications/useMarkShownNotificationsRead';
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useShallow } from 'zustand/react/shallow';
import type { Channel } from '@runhq/server-protocol';
import {
  channelMatchesTab,
  selectionKey,
  useChannelStore,
  useConnectionStore,
  useJobStore,
  useProjectStore,
  useTabStore,
  type PaneSelection,
} from '@runhq/ui';
import { TOOL_VIEWS, type ToolViewContext } from '../../tools/toolViews';
import { ToolLibraryPane } from '../tools/ToolLibraryPane';
import { PaneVisibleContext } from './paneVisibility';
import { useTodoStore } from '../../stores/todoStore';
import { buildTabPath } from '../../pages/serverPath';
import { todoViewQuery } from '../../stores/todoTabMemory';

export interface TabContentProps {
  projectId: string;
  /** What the channel pane currently has selected — a tool or the tool library. */
  selection: PaneSelection;
  /** For the Jobs tool — select a job to show in the right pane. */
  onSelectJob: (jobId: string) => void;
  selectedJobId: string | null;
  isAdmin: boolean;
}

/** Reactive lookup of the project's channel for a channel-backed tool. */
function useProjectChannelForTab(
  projectId: string,
  tab: 'todo' | 'preview' | 'files',
): Channel | undefined {
  return useChannelStore((s) => {
    for (const ch of s.channels.values()) {
      if (ch.projectId === projectId && channelMatchesTab(ch, tab)) return ch;
    }
    return undefined;
  });
}

/** All of a project's todo channels (reactive). Order is store iteration order. */
function useProjectTodoChannels(projectId: string): Channel[] {
  return useChannelStore(
    useShallow((s) => {
      const out: Channel[] = [];
      for (const ch of s.channels.values()) {
        if (ch.projectId === projectId && channelMatchesTab(ch, 'todo')) out.push(ch);
      }
      return out;
    }),
  );
}

export const TabContent: React.FC<TabContentProps> = ({
  projectId,
  selection,
  onSelectJob,
  selectedJobId,
  isAdmin,
}) => {
  const activeKey = selectionKey(selection);
  // Resolve the project reactively so views re-render as it hydrates/changes.
  const project = useProjectStore((s) => s.projects.get(projectId));
  // Selected job for the Jobs tool (reactive).
  const selectedJob = useJobStore((s) =>
    selectedJobId ? s.jobs.get(selectedJobId) : undefined,
  );

  // A deep-linked selection (cockpit "View job", notifications) can target a
  // job the sidebar's list never hydrates — archived jobs are excluded from
  // it — so fetch the missing job directly instead of dead-ending on the
  // "Select a job" empty state.
  const jobsActive = selection.kind === 'tab' && selection.tab === 'jobs';
  useEffect(() => {
    if (jobsActive && selectedJobId && !selectedJob) {
      void useJobStore.getState().ensureJob(selectedJobId);
    }
  }, [jobsActive, selectedJobId, selectedJob]);

  useMarkShownNotificationsRead({
    projectId,
    tool: selection.kind === 'tab' ? selection.tab : null,
    jobId: selectedJobId,
  });

  // Channel-backed tools — resolve the matching channel for each. Hooks must
  // run unconditionally, so resolve them regardless of the active selection.
  const todoChannels = useProjectTodoChannels(projectId);
  const filesChannel = useProjectChannelForTab(projectId, 'files');

  // The Todo tool's channel selection — defaults to 'all', and resets when the
  // project changes so one project's selection can't leak into another's. It
  // lives here rather than in the view so it survives switching tools.
  const [todoSelection, setTodoSelection] = useState<string | 'all'>('all');
  const prevProjectRef = useRef(projectId);
  useEffect(() => {
    if (prevProjectRef.current !== projectId) {
      prevProjectRef.current = projectId;
      setTodoSelection('all');
    }
  }, [projectId]);

  // Selecting a job (from the jobs sidebar OR a todo's "View Process") must also
  // switch the pane to the Jobs tool — otherwise selecting a job from another
  // selection silently changes the store but shows nothing.
  const handleSelectJob = (jobId: string) => {
    useTabStore.getState().selectTab(projectId, 'jobs');
    onSelectJob(jobId);
  };

  // Opening a task from another tool (the Deploy tab's "View ticket") goes to
  // the Jobs tool, where tasks live: the task's job when it has one, else the
  // task itself beside the list — the same `?todo=` view a not-started row
  // opens, which moves on to the job once one starts. The row is loaded first:
  // a task the lean list leaves out (archived) still knows its job.
  const navigate = useNavigate();
  const serverId = useConnectionStore((s) => s.serverId);
  const handleOpenTask = async (todoId: string) => {
    await useTodoStore.getState().ensureTodoBody(todoId);
    const jobId = useTodoStore.getState().todos.get(todoId)?.jobId;
    if (jobId) {
      handleSelectJob(jobId);
      return;
    }
    if (!serverId) return;
    // The URL first (as JobsToolPane's own task rows do): the job selection
    // clearing must find the path already naming the task.
    navigate(buildTabPath(serverId, projectId, 'jobs') + todoViewQuery(todoId));
    useJobStore.getState().selectJob(null);
  };

  const context: ToolViewContext = {
    projectId,
    project,
    isAdmin,
    onSelectJob: handleSelectJob,
    onOpenTask: (todoId) => void handleOpenTask(todoId),
    // Only show the selected job if it belongs to THIS project — the selection
    // is global, so switching projects must not leak the previous project's
    // job into this one's pane.
    selectedJob: selectedJob && selectedJob.projectId === projectId ? selectedJob : null,
    todoChannels,
    filesChannel,
    todoSelection,
    setTodoSelection,
  };

  // Per-selection keep-alive — once a selection has been visited, its pane
  // stays MOUNTED (hidden via display:none) while another selection is active,
  // so all in-pane session state survives switching instead of being rebuilt on
  // every return: browser iframes and the workspace terminal (preview), xterm
  // scrollback and a job's chat/terminal scroll (jobs), the Files tree's open
  // folder and scroll position (files), list scroll and selection (todo /
  // worktrees / pulls), the library's search box, and unsaved form state
  // (settings).
  //
  // This is the same mounted-but-hidden idiom as ServerPage's persistent
  // channel layer (visitedChannelIdsRef) and WorkspaceTabs' own panes,
  // generalized across every pane rather than preview alone. A pane is mounted
  // the first time its selection becomes the active, visible one; thereafter
  // only its visibility toggles, never its mount.
  //
  // Keyed by `selectionKey` (namespaced, so a later selection kind can never
  // collide with a tool id). The map's VALUES carry the selection itself: a
  // pane cannot be rendered from its key alone, and re-parsing a stringified
  // key back into a union would be a worse way to recover what we already
  // hold. Insertion order is stable, exactly as the visited Set's was.
  //
  // Scoped per project: switching projects clears the visited map so one
  // project's panes never linger in another's shell (their store-keyed
  // instances would re-bootstrap against the new project anyway). Render-time
  // ref mutation mirrors ServerPage's visitedChannelIdsRef.
  const keepAlive = useRef<{ projectId: string; visited: Map<string, PaneSelection> }>({
    projectId,
    visited: new Map(),
  });
  if (keepAlive.current.projectId !== projectId) {
    keepAlive.current = { projectId, visited: new Map() };
  }
  // The active selection is always visible, so it is always "visited" — and
  // thus mounted — from the moment it becomes active.
  if (!keepAlive.current.visited.has(activeKey)) {
    keepAlive.current.visited.set(activeKey, selection);
  }
  const visited = keepAlive.current.visited;

  return (
    <div className="h-full">
      {Array.from(visited).map(([key, sel]) => {
        const visible = key === activeKey;
        return (
          <div
            // Keyed per project AND selection: when the project changes with
            // the same selection, a bare `key={key}` would reconcile the old
            // project's pane in place — same key/type/position — carrying its
            // component state (lists, selections, in-flight results) into the
            // new project's shell. The project-scoped key forces the fresh
            // mount the keep-alive contract above promises.
            key={`${projectId}:${key}`}
            className="h-full"
            style={visible ? undefined : { display: 'none' }}
          >
            <PaneVisibleContext.Provider value={visible}>
              {renderPane(sel, context)}
            </PaneVisibleContext.Provider>
          </div>
        );
      })}
    </div>
  );
};

/**
 * The body for a single selection. Mounted once per visited selection by the
 * keep-alive host above and kept mounted-but-hidden thereafter.
 */
function renderPane(sel: PaneSelection, context: ToolViewContext): React.ReactNode {
  if (sel.kind === 'library') return <ToolLibraryPane projectId={context.projectId} />;
  return TOOL_VIEWS[sel.tab](context);
}

export default TabContent;
