import React, { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';
import { FolderKanban, Plus, Pencil, Trash2, Check, X, GripVertical } from 'lucide-react';
import { useActiveJobs, useProjectList, useProjectStore } from '@runhq/ui';
import { useProjectToolCounts } from '../../hooks/useToolCounts';
import { ToolActivityCount } from '../../components/shell/ToolCounts';
import { DeleteProjectModal } from '../../components/DeleteProjectModal';
import { useDragReorder } from '../../hooks/useDragReorder';
import { useIsMobile } from '../../hooks/useIsMobile';
import { useServerHomeNav } from '../useServerHomeNav';
import { buildProjectPath } from '../serverPath';
import { createProjectEvent } from '../../components/build/createProjectEvent';
import { SettingsSection } from '../../components/settings/SettingsSection';
import { PRIMARY_BUTTON, StatusChip } from '../../components/users/crmControls';

interface ServerProjectsSectionProps {
  /** Owners/admins may create, reorder, rename and delete projects; others see a read-only list. */
  isOwnerOrAdmin: boolean;
}

/**
 * Server-scoped Projects management.
 *
 * A server-wide list of every project with admin-gated create / reorder /
 * rename / delete, and a click-to-open row so this list doubles as a way INTO
 * a project (it is the only place that shows every project at once). Project
 * data is already live in the connected-server shell via the WebSocket-backed
 * {@link useProjectList}, so no extra fetching is needed. Creation reuses the
 * existing {@link NewProjectModal} (mounted in `Layout`) by dispatching the
 * global `runhq:create-project` event — keeping a single source of truth for
 * the create flow rather than duplicating it here.
 *
 * The order set here is the project sort order used everywhere the canonical
 * list is shown (sidebar, dashboard grid, this list). The navbar project
 * picker is deliberately unaffected: it ranks by most-recently-opened.
 *
 * Per-project configuration (color, icon, folder, tabs) lives in the project's
 * own Settings tab; this section is intentionally a server-wide overview.
 */
export const ServerProjectsSection: React.FC<ServerProjectsSectionProps> = ({ isOwnerOrAdmin }) => {
  const { t } = useTranslation('serverConfig');
  const projects = useProjectList();
  const updateProject = useProjectStore((s) => s.updateProject);
  const deleteProject = useProjectStore((s) => s.deleteProject);
  const reorderProjects = useProjectStore((s) => s.reorder);
  const selectProject = useProjectStore((s) => s.selectProject);

  const navigate = useNavigate();
  const { serverId } = useParams<{ serverId: string }>();
  const isMobile = useIsMobile();
  const homeNav = useServerHomeNav(serverId);

  // Live per-project active-job counts derived from the WebSocket-backed job
  // store (the same source DashboardView uses). Project.activeJobs is never
  // populated by the server, so counting that field would always show 0.
  const activeJobs = useActiveJobs();
  const activeJobCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const job of activeJobs) {
      if (!job.projectId) continue;
      counts.set(job.projectId, (counts.get(job.projectId) ?? 0) + 1);
    }
    return counts;
  }, [activeJobs]);

  // Of those, how many are WORKING right now — the same count, through the
  // same shared hook, that the tool pane shows as "Jobs (3 working)".
  const projectIds = useMemo(() => projects.map((p) => p.id), [projects]);
  const toolCounts = useProjectToolCounts(projectIds);

  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  /** The project awaiting a type-the-name delete confirmation, if any. */
  const [pendingDelete, setPendingDelete] = useState<{ id: string; name: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const commitOrder = useCallback((ids: string[]) => { void reorderProjects(ids); }, [reorderProjects]);
  const { items: orderedProjects, draggedId, onDragStart, onDragEnter, onDrop, onDragEnd, move } =
    useDragReorder(projects, commitOrder);
  // Reordering is persisted server-side behind `manage_project`, and a
  // single-project list has nothing to reorder.
  const canReorder = isOwnerOrAdmin && projects.length > 1;

  /**
   * Open a project from the list. Settings is a URL-driven page, so leaving it
   * means navigating to the project — on desktop through the project-tab
   * router (which restores the project's remembered tab), on mobile through
   * the single-selection path its shell routes on. Selecting without
   * navigating would leave the user staring at this settings page: the mobile
   * store→URL sync deliberately parks on the settings pathname.
   */
  const openProject = useCallback((projectId: string) => {
    if (!isMobile && homeNav) {
      homeNav.onOpenProject(projectId);
      return;
    }
    selectProject(projectId);
    if (serverId) navigate(buildProjectPath(serverId, projectId));
  }, [isMobile, homeNav, selectProject, serverId, navigate]);

  const startRename = (id: string, name: string) => {
    setPendingDelete(null);
    setRenamingId(id);
    setRenameValue(name);
  };

  const commitRename = async (id: string) => {
    const name = renameValue.trim();
    setRenamingId(null);
    const project = projects.find((p) => p.id === id);
    if (!name || !project || name === project.name) return;
    setBusyId(id);
    try {
      await updateProject(id, { name });
    } finally {
      setBusyId(null);
    }
  };

  // Errors propagate to DeleteProjectModal, which shows them inline and keeps
  // itself open — the row must not disappear on a delete that never happened.
  const confirmDelete = async (id: string, confirmedName: string) => {
    setBusyId(id);
    try {
      await deleteProject(id, confirmedName);
      setPendingDelete(null);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <SettingsSection
      title={t('projectsOnServer', 'On this server')}
      badge={projects.length > 0 ? <StatusChip tone="neutral">{projects.length}</StatusChip> : undefined}
      action={isOwnerOrAdmin && (
        <button type="button" onClick={() => window.dispatchEvent(createProjectEvent())} className={PRIMARY_BUTTON}>
          <Plus className="h-3.5 w-3.5" />
          {t('projectsNew', 'New Project')}
        </button>
      )}
    >
      {projects.length === 0 ? (
        <div className="flex flex-col items-center gap-2 py-6 text-center">
          <FolderKanban className="h-5 w-5 text-slate-500" />
          <p className="text-xs text-slate-400">{t('projectsEmpty', 'No projects yet.')}</p>
        </div>
      ) : (
        <div className="-mx-5 -my-4 divide-y divide-slate-700/60">
          {orderedProjects.map((project, index) => {
            const accent = project.color || 'rgb(var(--blue-300))';
            const jobCount = activeJobCounts.get(project.id) ?? 0;
            const workingJobs = toolCounts.get(project.id)?.jobs?.active ?? 0;
            const isRenaming = renamingId === project.id;
            const busy = busyId === project.id;
            // Dragging is disabled while renaming: the row then contains a text
            // input, and a draggable ancestor eats its text selection.
            const rowDraggable = canReorder && !isRenaming;

            return (
              <div
                key={project.id}
                draggable={rowDraggable}
                onDragStart={rowDraggable ? (e) => onDragStart(e, project.id) : undefined}
                onDragEnter={rowDraggable ? (e) => onDragEnter(e, project.id) : undefined}
                onDragOver={rowDraggable ? (e) => e.preventDefault() : undefined}
                onDrop={rowDraggable ? onDrop : undefined}
                onDragEnd={rowDraggable ? onDragEnd : undefined}
                className={`group flex items-center gap-3 px-5 py-3 transition-opacity hover:bg-slate-700/30 ${
                  draggedId === project.id ? 'opacity-40' : ''
                }`}
              >
                {canReorder && (
                  // The handle is the reorder affordance for BOTH input modes:
                  // it shows where to grab for a mouse drag, and — focused —
                  // ↑/↓ move the project for keyboard and touch users, which
                  // HTML5 drag events never reach. Focus follows the row (rows
                  // are keyed by project id), so repeated presses keep working.
                  <button
                    type="button"
                    onKeyDown={(e) => {
                      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
                      e.preventDefault();
                      move(project.id, e.key === 'ArrowUp' ? -1 : 1);
                    }}
                    className="shrink-0 -ml-1 p-1 rounded text-slate-500 hover:text-slate-300 focus:text-slate-300 focus:outline-none focus:ring-1 focus:ring-blue-300 cursor-grab active:cursor-grabbing transition-colors"
                    title={t('projectsReorderHint', 'Drag to reorder, or press ↑/↓')}
                    aria-label={t('projectsReorder', 'Reorder {{name}}', { name: project.name })}
                    aria-describedby={`project-position-${project.id}`}
                  >
                    <GripVertical className="w-4 h-4" />
                  </button>
                )}

                <span
                  className="shrink-0 w-2.5 h-2.5 rounded-full"
                  style={{ backgroundColor: accent }}
                  aria-hidden="true"
                />

                <div className="flex-1 min-w-0">
                  {isRenaming ? (
                    <div className="flex items-center gap-2">
                      <input
                        autoFocus
                        value={renameValue}
                        onChange={(e) => setRenameValue(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void commitRename(project.id);
                          if (e.key === 'Escape') setRenamingId(null);
                        }}
                        className="h-8 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 text-sm text-slate-100 focus:border-blue-300 focus:outline-none"
                      />
                      <button
                        onClick={() => void commitRename(project.id)}
                        className="shrink-0 text-blue-300 hover:text-blue-200"
                        title={t('save', 'Save')}
                      >
                        <Check className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => setRenamingId(null)}
                        className="shrink-0 text-slate-400 hover:text-white"
                        title={t('cancel', 'Cancel')}
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  ) : (
                    // The row is the way into the project — this list is the
                    // only place that shows every project at once, so seeing
                    // one here and not being able to open it is a dead end.
                    <button
                      type="button"
                      onClick={() => openProject(project.id)}
                      className="w-full text-left group/open focus:outline-none"
                    >
                      <div
                        className="text-sm font-semibold text-slate-100 truncate underline-offset-2 group-hover/open:underline"
                        title={t('projectsOpen', 'Open {{name}}', { name: project.name })}
                      >
                        {project.name}
                      </div>
                      <div className="flex items-center gap-3 text-xs text-slate-400 mt-0.5">
                        {project.startingFolder && (
                          <span className="font-mono truncate" title={project.startingFolder}>
                            {project.startingFolder}
                          </span>
                        )}
                        <span className="shrink-0">
                          {jobCount} {t('projectsActiveJobs', 'active')}
                          <ToolActivityCount
                            tool="jobs"
                            count={workingJobs}
                            testId={`project-working-jobs-${project.id}`}
                          />
                        </span>
                      </div>
                    </button>
                  )}
                </div>

                {isOwnerOrAdmin && !isRenaming && (
                  <div className="flex items-center gap-1 shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                    <button
                      onClick={() => startRename(project.id, project.name)}
                      className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-700/60 transition-colors"
                      title={t('rename', 'Rename')}
                      aria-label={t('rename', 'Rename')}
                    >
                      <Pencil className="w-4 h-4" />
                    </button>
                    <button
                      disabled={busy}
                      onClick={() => setPendingDelete({ id: project.id, name: project.name })}
                      className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:text-rose-300 hover:bg-rose-500/10 transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
                      title={t('delete', 'Delete')}
                      aria-label={t('delete', 'Delete')}
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                )}

                {/* Live position readout for assistive tech: a keyboard move
                    otherwise reorders silently, since the handle's own label
                    never changes. */}
                {canReorder && (
                  <span id={`project-position-${project.id}`} className="sr-only">
                    {t('projectsPosition', 'Position {{index}} of {{total}}', {
                      index: index + 1,
                      total: orderedProjects.length,
                    })}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}

      {pendingDelete && (
        <DeleteProjectModal
          projectName={pendingDelete.name}
          onConfirm={(confirmedName) => confirmDelete(pendingDelete.id, confirmedName)}
          onCancel={() => setPendingDelete(null)}
        />
      )}
    </SettingsSection>
  );
};
