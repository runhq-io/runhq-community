import React from 'react';
import { Folder, Settings } from 'lucide-react';
import type { Project } from '@runhq/server-protocol';
import { useProjectStore } from '@runhq/ui';
import { useAppStore } from '@runhq/ui';

interface ProjectHeaderBarProps {
  project: Project;
  isAdmin: boolean;
}

/**
 * Thin context bar shown above a project-scoped channel view (e.g. Files).
 * Surfaces project identity (color + name) and a Settings shortcut so users
 * always know which project they're inside, even when viewing one of its
 * channels. The mobile drawer toggle is NOT here: it belongs to the shell's
 * ProjectNavbar, which renders above every view on both form factors.
 */
export const ProjectHeaderBar: React.FC<ProjectHeaderBarProps> = ({ project, isAdmin }) => {
  const accent = project.color || '#3b82f6';
  return (
    <div className="h-12 px-2 lg:px-4 border-b border-slate-700 flex items-center gap-2 bg-slate-800/50 shrink-0">
      <span
        className="w-6 h-6 rounded-md flex items-center justify-center shrink-0"
        style={{ backgroundColor: accent + '22', color: accent }}
        aria-hidden="true"
      >
        <Folder className="w-3.5 h-3.5" />
      </span>
      <h2 className="text-sm font-semibold text-white truncate" title={project.name}>
        {project.name}
      </h2>
      {isAdmin && (
        <button
          onClick={() => {
            useProjectStore.getState().selectProject(project.id);
            useAppStore.getState().setCurrentPage('project-settings');
          }}
          className="p-1 rounded transition-colors shrink-0 text-slate-400 hover:text-white hover:bg-slate-700"
          title="Project settings"
        >
          <Settings className="w-4 h-4" />
        </button>
      )}
    </div>
  );
};

export default ProjectHeaderBar;
