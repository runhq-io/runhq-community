/**
 * ChannelPane — the project list that sits between the server rail and the
 * project workspace.
 *
 * ONE ROW PER PROJECT. A click opens the project where it was left (its
 * remembered tool); the project's tools are the top bar's strip, never rows
 * here. (Every project used to be a folding category with a
 * Workbench row and pinned tool rows under it — copies of the strip that
 * nobody used: the pane is for picking the project.) Each row carries the
 * project's live numbers — "(3 working)" and the waiting-to-merge pill — so
 * the pane still says where work is happening.
 *
 * The header of the pane is the SERVER — its name and the server-level
 * actions. Right under it, above every project, sits the one row that is the
 * server's and no project's: the Server Dashboard. Project rows drag to
 * reorder (Alt+↑/↓ from the keyboard) for members who may; a right-click
 * opens the PROJECT's own menu (Settings) without first opening it.
 *
 * Agent chats have NO rows here. They are one place for the whole account,
 * the Help panel at the top right (`ChatDock`), with its own list of chats.
 *
 * Deliberately PRESENTATIONAL: the projects, the active project and the
 * counts arrive as props, and every action is a callback carrying the project
 * it concerns. That is what lets the same component render in the desktop
 * column and inside the mobile drawer, and what keeps it testable without a
 * store, a router or a socket.
 *
 * The account menu is NOT here: it sits in the top bar, which is on screen
 * whether this pane is collapsed, drawered or swapped for the Home hub's.
 */
import { useCallback, useMemo, useRef, useState } from 'react';
import { Folder, Settings } from 'lucide-react';
import type { Project } from '@runhq/server-protocol';
import { NO_PROJECTS_LABEL, OFFERED_TOOL_IDS, type ProjectToolCounts } from '@runhq/ui';
import { ServerHeaderMenu } from './ServerHeaderMenu';
import { HidePaneButton } from './HidePaneButton';
import { SERVER_DASHBOARD } from './serverDashboard';
import { buildProjectPath, buildServerDashboardPath } from '../../pages/serverPath';
import { isBrowserHandledClick } from '../../lib/browserHandledClick';
import { RUNHQ_FONT_SIZE } from '../../constants';
import { ToolActivityCount, ToolWaitingBadge } from './ToolCounts';
import { activeRowClass, IDLE_ROW_CLASS, MENU_SURFACE, MENU_ITEM, MENU_ICON } from './shellStyles';
import { useDragReorder } from '../../hooks/useDragReorder';
import { useDismissOnOutside } from '../../hooks/useDismissOnOutside';

export interface ChannelPaneProps {
  /**
   * The server the pane is addressing. It is what makes a row a REAL link
   * (see `PaneLink`); without it every row degrades to a plain button.
   */
  serverId: string | null;
  /** Every project of the server, in the order to list them (`orderProjects`). */
  projects: readonly Project[];
  /** The project on screen — its row is the lit one. Null: none is. */
  activeProjectId: string | null;
  /**
   * The Server Dashboard row — the server's own destination, listed above
   * the projects. While it is `active` no project row is lit: the dashboard
   * is on screen, not the selected project.
   * Omitted, the row is not rendered (a host with no dashboard to offer).
   */
  dashboard?: { active: boolean; onOpen: () => void };
  /**
   * Per project, its tools' numbers (see `useProjectToolCounts`) — today
   * Jobs' "(3 working)" and its waiting-to-merge pill. A project with nothing
   * to say is absent.
   */
  toolCounts?: ReadonlyMap<string, ProjectToolCounts>;
  /** Open a project where it was left. */
  onOpenProject: (projectId: string) => void;
  /** The project menu's "Settings". */
  onOpenProjectSettings: (projectId: string) => void;
  /**
   * Commits a new project order (every project id, in order) — drag a row
   * onto another, or Alt+↑/↓ on it. The order is the server's
   * (`manage_project`), not the viewer's, so the host passes this only to
   * members who hold it; without it rows are not draggable.
   */
  onReorderProjects?: (orderedIds: string[]) => void;
  /** The server header: name + the server-level action menu. */
  header: { serverName: string | null; isAdmin: boolean };
  /**
   * The mobile drawer already carries a server switcher (with the same
   * server actions) above the pane, so it passes `false` — two server headers
   * stacked would be one too many. Desktop keeps the default.
   */
  showServerHeader?: boolean;
  /**
   * Folds the pane away — the "Hide sidebar" button in the server header.
   * The desktop shell passes this (the navbar then offers the way back); the
   * mobile drawer does not, since a drawer is dismissed by its own means.
   */
  onCollapse?: () => void;
  className?: string;
}

const ROW_CLASS = 'w-full flex items-center gap-1.5 pl-3 pr-2 py-1 rounded transition-colors min-w-0';

/**
 * A pane row's element: a REAL anchor whenever there is a URL, so
 * cmd/ctrl/middle-click opens it in a new tab and "Copy link address" works,
 * with a plain click intercepted and handed to `onOpen` — in-app navigation,
 * never a page load. A `<button>` only when there is no URL (no server): an
 * `<a>` without an `href` is not a link to anything and is not focusable.
 */
function PaneLink({
  href,
  active,
  title,
  onOpen,
  onContextMenu,
  onKeyDown,
  children,
}: {
  href?: string;
  active: boolean;
  title: string;
  onOpen: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
  onKeyDown?: (e: React.KeyboardEvent) => void;
  children: React.ReactNode;
}) {
  // `aria-current` is the active marker rather than a class alone, so the
  // selected row is announced, not merely coloured.
  const shared = {
    'aria-current': active ? ('true' as const) : undefined,
    title,
    onContextMenu,
    onKeyDown,
    className: `${ROW_CLASS} ${active ? activeRowClass() : IDLE_ROW_CLASS}`,
  };
  if (!href) {
    return <button type="button" {...shared} onClick={onOpen}>{children}</button>;
  }
  return (
    <a
      href={href}
      {...shared}
      onClick={(e) => {
        // Modified click: leave it to the browser, which opens the href in its
        // own tab/window. Touching the stores here would drag THIS tab along.
        if (isBrowserHandledClick(e)) return;
        e.preventDefault();
        onOpen();
      }}
    >
      {children}
    </a>
  );
}

/**
 * One project's row: name, then its tools' quiet "(3 working)" as part of
 * the name, and the waiting pill at the trailing edge. Same density as the
 * jobs list (13px text, 3.5-unit icons, `gap-1.5 py-1`), so the two columns
 * read as one kind of list.
 */
function ProjectRow({
  project,
  href,
  active,
  counts,
  drag,
  onOpen,
  onContextMenu,
}: {
  project: Project;
  href?: string;
  active: boolean;
  counts?: ProjectToolCounts;
  drag?: {
    onDragStart: (e: React.DragEvent) => void;
    onDragEnter: (e: React.DragEvent) => void;
    onDrop: (e: React.DragEvent) => void;
    onDragEnd: (e: React.DragEvent) => void;
    /** Keyboard reorder: negative = up. */
    onMove: (delta: number) => void;
    dragged: boolean;
  };
  onOpen: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
}) {
  // In catalog order, so a second tool that ever reports numbers lands in a
  // stable place rather than wherever the map happened to put it.
  const tools = OFFERED_TOOL_IDS.filter((tool) => counts?.[tool]);
  return (
    <div
      data-testid={`project-row-${project.id}`}
      draggable={drag ? true : undefined}
      onDragStart={drag?.onDragStart}
      onDragEnter={drag?.onDragEnter}
      onDragOver={drag ? (e) => e.preventDefault() : undefined}
      onDrop={drag?.onDrop}
      onDragEnd={drag?.onDragEnd}
      className={`${drag ? 'active:cursor-grabbing' : ''} ${drag?.dragged ? 'opacity-40' : ''}`}
    >
      <PaneLink
        href={href}
        active={active}
        title={drag ? `${project.name} · Drag to reorder · Alt+↑/↓` : project.name}
        onOpen={onOpen}
        onContextMenu={onContextMenu}
        onKeyDown={drag ? (e) => {
          if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
          e.preventDefault();
          drag.onMove(e.key === 'ArrowUp' ? -1 : 1);
        } : undefined}
      >
        <Folder className="w-3.5 h-3.5 shrink-0" aria-hidden />
        <span className="flex-1 min-w-0 text-left truncate" style={{ fontSize: RUNHQ_FONT_SIZE }}>
          {project.name}
          {tools.map((tool) => (
            <ToolActivityCount
              key={tool}
              tool={tool}
              count={counts![tool]!.active}
              active={active}
              testId={`activity-${project.id}-${tool}`}
            />
          ))}
        </span>
        {tools.map((tool) => (
          <ToolWaitingBadge
            key={tool}
            tool={tool}
            count={counts![tool]!.waiting}
            testId={`waiting-${project.id}-${tool}`}
          />
        ))}
      </PaneLink>
    </div>
  );
}

export function ChannelPane({
  serverId,
  projects,
  activeProjectId,
  dashboard,
  toolCounts,
  onOpenProject,
  onOpenProjectSettings,
  onReorderProjects,
  header,
  showServerHeader = true,
  onCollapse,
  className,
}: ChannelPaneProps) {
  // Drag-and-drop order lives in the shared hook (the Dashboard grid and
  // Server settings reorder through the same one): it shuffles the list live
  // under the cursor and commits the final order once, on drop.
  const dragItems = useMemo(() => [...projects], [projects]);
  const noReorder = useCallback(() => {}, []);
  const drag = useDragReorder(dragItems, onReorderProjects ?? noReorder);
  const orderedProjects = onReorderProjects ? drag.items : projects;
  const [menu, setMenu] = useState<{ projectId: string; x: number; y: number } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  useDismissOnOutside(!!menu, menuRef, closeMenu);

  return (
    <nav
      aria-label="Projects"
      className={`flex flex-col h-full min-h-0 w-60 shrink-0 bg-slate-800 border-r border-slate-700 ${className ?? ''}`}
    >
      {showServerHeader && (
        <div className="shrink-0 border-b border-slate-700 h-12 px-2 flex items-center gap-1">
          <ServerHeaderMenu serverId={serverId} serverName={header.serverName} isAdmin={header.isAdmin} />
          {onCollapse && <HidePaneButton className="ml-auto" onClick={onCollapse} />}
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto px-1 py-2 space-y-px">
        {dashboard && (
          <div className="pb-2 mb-2 border-b border-slate-700/70">
            <PaneLink
              href={serverId ? buildServerDashboardPath(serverId) : undefined}
              active={dashboard.active}
              title={SERVER_DASHBOARD.label}
              onOpen={dashboard.onOpen}
            >
              <SERVER_DASHBOARD.icon className="w-3.5 h-3.5 shrink-0" aria-hidden />
              <span className="flex-1 min-w-0 text-left truncate" style={{ fontSize: RUNHQ_FONT_SIZE }}>
                {SERVER_DASHBOARD.label}
              </span>
            </PaneLink>
          </div>
        )}
        {projects.length === 0 && (
          <p className="px-3 py-3 text-xs text-slate-400">{NO_PROJECTS_LABEL}</p>
        )}
        {orderedProjects.map((project) => (
          <ProjectRow
            key={project.id}
            project={project}
            href={serverId ? buildProjectPath(serverId, project.id) : undefined}
            // The selected project stays selected while the dashboard is on
            // screen, but it is not what the user is looking at, so it is not lit.
            active={!dashboard?.active && project.id === activeProjectId}
            counts={toolCounts?.get(project.id)}
            drag={onReorderProjects ? {
              onDragStart: (e) => drag.onDragStart(e, project.id),
              onDragEnter: (e) => drag.onDragEnter(e, project.id),
              onDrop: drag.onDrop,
              onDragEnd: drag.onDragEnd,
              onMove: (delta) => drag.move(project.id, delta),
              dragged: drag.draggedId === project.id,
            } : undefined}
            onOpen={() => onOpenProject(project.id)}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({ projectId: project.id, x: e.clientX, y: e.clientY });
            }}
          />
        ))}
      </div>

      {menu && (
        <div
          ref={menuRef}
          role="menu"
          aria-label="Project actions"
          style={{ top: menu.y, left: menu.x }}
          className={`fixed z-50 min-w-[11rem] overflow-hidden ${MENU_SURFACE}`}
        >
          <button
            type="button"
            role="menuitem"
            className={MENU_ITEM}
            onClick={() => { setMenu(null); onOpenProjectSettings(menu.projectId); }}
          >
            <Settings className={MENU_ICON} /><span>Settings</span>
          </button>
        </div>
      )}
    </nav>
  );
}
