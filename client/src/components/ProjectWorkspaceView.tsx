import type { Project, ProjectTabEntry } from '@runhq/server-protocol';
import { WorkspaceTabs } from './PreviewView';
import { ProjectHeaderBar } from './ProjectHeaderBar';
import { resolveProjectTabs, useProjectFilesChannelId } from '../lib/projectTabs';
import { useProjectStore } from '@runhq/ui';
import { useAppStore } from '@runhq/ui';

interface Props {
  project: Project;
  isAdmin: boolean;
  /**
   * Hide the leading ProjectHeaderBar (project name + settings gear). Set when
   * the surrounding chrome already shows the project context — e.g. the navbar
   * Preview tab, where the channel pane + Settings tab make it redundant.
   */
  hideHeader?: boolean;
}

/**
 * Tabbed project workspace — the "Preview" tab. Renders only the project's
 * configured browser/terminal previews (declared in `project.tabs`), driven by
 * the generalized {@link WorkspaceTabs} engine.
 *
 * Folder and repository are intentionally NOT shown here: file access has its
 * own dedicated Files tab, and repository access lives in the Commits / Pull
 * Requests tabs and Project Settings → GitHub. The folder entry is still
 * persisted in `project.tabs` (the mobile workspace pane uses it as its only
 * file access), so it is filtered out for display rather than removed from the
 * data.
 */
export const ProjectWorkspaceView: React.FC<Props> = ({ project, isAdmin, hideHeader }) => {
  const tabs: ProjectTabEntry[] = resolveProjectTabs(project).filter(
    (e) => e.type === 'browser' || e.type === 'terminal',
  );
  // Terminal/browser instances are scoped to the project's files channel (spec §4).
  // The files channel hydrates into useChannelStore AFTER this component's first
  // render, so the lookup MUST be reactive: useProjectFilesChannelId subscribes
  // to the store and returns null until the channel arrives, falling back to
  // project.id so WorkspaceTabs can mount immediately. When the channel hydrates
  // this component re-renders, ownerId flips to the files-channel id, and
  // WorkspaceTabs' [ownerId]-keyed effects re-bootstrap the terminal/browser
  // instances against the real owner.
  const filesChannelId = useProjectFilesChannelId(project.id);
  const ownerId = filesChannelId || project.id;
  return (
    <div className="flex flex-col h-full">
      {!hideHeader && <ProjectHeaderBar project={project} isAdmin={isAdmin} />}
      {/*
        WorkspaceTabs renders a flex-layout fragment (a `shrink-0` tab bar +
        a `flex-1 min-h-0` content area whose children are `absolute inset-0`).
        Those classes only take effect inside a flex column — the channel-backed
        PreviewView satisfies this with `h-full flex flex-col`. This wrapper MUST
        be `flex flex-col` too; without it `flex-1` is inert and the content
        region collapses to height:0, blanking every pane (browser/terminal)
        even though their data loads fine.
      */}
      <div className="flex-1 min-h-0 flex flex-col">
        <WorkspaceTabs
          ownerId={ownerId}
          tabs={tabs}
          isAdmin={isAdmin}
          onConfigureTabs={() => {
            // Tabs are persisted per-project and edited in Project Settings →
            // Preview; the `+` button takes the user straight there.
            useProjectStore.getState().selectProject(project.id);
            useAppStore.getState().setProjectSettingsSection('tabs');
            useAppStore.getState().setCurrentPage('project-settings');
          }}
          renderIntrinsic={() => null}
        />
      </div>
    </div>
  );
};
