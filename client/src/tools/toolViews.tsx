/**
 * What each tool MOUNTS — the second half of the tool registry.
 *
 * The catalog (`@runhq/server-protocol`, `src/tools/`) says which tools exist
 * and what they are called; this says what each one puts on screen. It is an
 * exhaustive `Record<ToolId, ToolView>`, so a tool added to the catalog fails
 * this file's typecheck until it is given a view — which is the point: the
 * old `switch (tab)` in `TabContent` could silently fall through to `null`
 * for a tool nobody had wired, and a catalog of hundreds cannot rely on
 * somebody remembering a case.
 *
 * A view is a plain function of `ToolViewContext` → node. Every piece of
 * shared state a tool needs (the project, the selected job, the channels, the
 * Todo list's own selection) comes in through that context, resolved ONCE by
 * the host (`TabContent`), because hooks cannot run per-branch and because
 * the host is what keeps a tool's pane mounted between visits.
 *
 * Nothing here fetches or owns state. A view is a one-line binding to the
 * component that already exists; anything longer belongs in that component.
 */
import type { CoreToolId, ToolId } from '@runhq/server-protocol';
import { LinkedDeployView } from '../components/navbar/DeployView';
import { EditorTabView } from '../components/editor/EditorTabView';
import { FilesChannelView } from '../components/FilesChannelView';
import { GitView } from '../components/navbar/GitView';
import { OverviewView } from '../components/overview/OverviewView';
import { ProjectWorkspaceView } from '../components/ProjectWorkspaceView';
// The tools a member opens now and then load when opened (lazyPages); the
// everyday ones (jobs, tasks, files, the workspace) ship with the shell.
import { ProjectSettingsPage, ReportsView } from '../pages/lazyPages';
import { JobsToolPane } from './panes/JobsToolPane';
import { TodoToolPane } from './panes/TodoToolPane';
import { ToolEmptyState } from './panes/ToolEmptyState';
import { withProject, type ToolView, type ToolViewContext } from './toolView';
import { CLOUD_TOOL_VIEWS } from './cloudTools';

export type { ToolView, ToolViewContext };

/** The views of the tools every edition has. */
const CORE_TOOL_VIEWS: Record<CoreToolId, ToolView> = {
  overview: (ctx) => <OverviewView projectId={ctx.projectId} onSelectJob={ctx.onSelectJob} />,

  jobs: (ctx) => <JobsToolPane projectId={ctx.projectId} job={ctx.selectedJob} isAdmin={ctx.isAdmin} onSelectJob={ctx.onSelectJob} />,

  todo: (ctx) => (
    <TodoToolPane
      projectId={ctx.projectId}
      todoChannels={ctx.todoChannels}
      selection={ctx.todoSelection}
      onSelect={ctx.setTodoSelection}
      isAdmin={ctx.isAdmin}
      onSelectJob={ctx.onSelectJob}
    />
  ),

  // The project workspace: browser iframes over the running app and a
  // terminal beside them. They survive tool switches because the host keeps
  // this pane mounted-but-hidden. Folder access is the Files tool's;
  // repository access is Git's and Settings › GitHub's.
  preview: (ctx) => withProject(ctx, (project) => <ProjectWorkspaceView project={project} isAdmin={ctx.isAdmin} hideHeader />),

  files: (ctx) => (
    <div className="h-full">
      {ctx.filesChannel && ctx.project ? (
        <FilesChannelView
          channelId={ctx.filesChannel.id}
          projectId={ctx.projectId}
          rootPath={ctx.project.startingFolder || undefined}
          hideHeader
        />
      ) : (
        <ToolEmptyState message="No files for this project" />
      )}
    </div>
  ),

  // The EDITABLE workspace over the project folder — distinct from the Files
  // tool (a file manager: upload, rename, delete) and from Git's code browser
  // (read-only, over a committed revision).
  editor: (ctx) => (
    <div className="h-full flex flex-col">
      <EditorTabView
        rootPath={ctx.project?.startingFolder ?? null}
        projectId={ctx.projectId}
        serverId={ctx.project?.serverId}
      />
    </div>
  ),

  commits: (ctx) => <div className="h-full"><GitView projectId={ctx.projectId} /></div>,

  deploy: (ctx) => withProject(ctx, (project) => <LinkedDeployView project={project} isAdmin={ctx.isAdmin} onOpenTicket={ctx.onOpenTask} onOpenJob={ctx.onSelectJob} />),

  // Who did what on the project's tasks — the member charts and the activity log.
  reports: (ctx) => withProject(ctx, (project) => <ReportsView scope={{ kind: 'project', project }} />),

  // No onBack: in this shell the Settings tool itself is the way out — a back
  // button here would have nothing to go back to. The host is URL-addressed
  // (/project/:pid/settings), so it owns the `?section=` param that keeps the
  // section across refreshes.
  settings: (ctx) => withProject(ctx, (project) => <ProjectSettingsPage project={project} syncSectionToUrl />),
};

/** Every tool's view: the shared tools', then the edition's (tools/cloudTools.tsx; none in Community). */
export const TOOL_VIEWS: Record<ToolId, ToolView> = { ...CORE_TOOL_VIEWS, ...CLOUD_TOOL_VIEWS };
