/**
 * ProjectSwitcherMenu — the project's name in the top bar, as a dropdown onto
 * every project of the server.
 *
 * It began as the FOLDED pane's stand-in: hiding the channel pane took the
 * server, the project on screen and every route to another project off screen
 * at once, and this put the project half back in the bar. The bar's plain
 * title stood here the rest of the time, on the argument that the pane already
 * lists every project, so a second control for the same state was one too
 * many. Users asked for the chevron beside the name all the time —
 * the name is the one thing that says WHERE you are, it sits in plain sight,
 * and pressing it to go somewhere else is what a name in a header invites. So
 * it is the bar's project title now, pane or no pane, and `ProjectTitle` is
 * only the bar's fallback for a host that hands it no switcher.
 *
 * What the menu holds, top to bottom — the list, a way to find in it, and
 * the two ways to change the list itself:
 *   - a "Projects" heading with a magnifier and a gear onto
 *     the MANAGE PROJECTS page (server settings › Projects: create, rename,
 *     reorder, delete — the one place that shows every project at once with
 *     the whole server's controls);
 *   - while the magnifier is pressed, a search field under the heading that
 *     narrows the list by name; Enter switches to the first match. It is the
 *     same toggle the Jobs list's header carries, and a closed menu forgets
 *     it — the next open starts on the whole list;
 *   - every project, the current one checked — pick one to switch;
 *   - "New project", last — the manage page with the create modal open on it.
 * The gear and "New project" are offered only by a host whose viewer may
 * manage projects; everyone else gets the list alone.
 *
 * Nothing that acts on the CURRENT project belongs here. It briefly carried
 * the two the channel pane offers on a project's right-click, Agent Chat and
 * Settings, and both were already on screen: chat is the dock's launcher in
 * this same bar, and the project's Settings is a tool in the strip on the row
 * below (and the gear here is a different page, the server's project list).
 * A menu opened to go somewhere else should not re-offer what the surface
 * around it already shows.
 *
 * It lives IN the bar rather than on a row of its own under it. A row under the
 * bar can only be the width of the window, since most tools (Git, Files,
 * Deploy, Overview…) have no left column to align with — and a full-width row
 * to hold one name is a band of dead pixels above every one of them.
 *
 * The list scrolls; the menu never runs past the window. A server can hold
 * more projects than a short window has room for, and a menu taller than the
 * space under the bar left the last of them below the window's edge with no
 * way to reach them. So the menu is capped at the room between its top and
 * the window's bottom (re-measured as the window resizes), and only the
 * project list scrolls inside it — the heading with its gear and "New
 * project" stay put at either end. On open the current project is scrolled
 * into view, so the check mark is never hidden below the fold.
 *
 * Presentational, like `ChannelPane`: the projects and the selected one
 * arrive as props, every action is a callback carrying the project it
 * concerns, and the only state owned here is whether the menu is open and
 * what its search holds.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Plus, Search, Settings, X } from 'lucide-react';
import type { Project } from '@runhq/server-protocol';
import { useDismissOnOutside } from '../../hooks/useDismissOnOutside';
import { MENU_SURFACE, MENU_ITEM, MENU_DIVIDER, GROUP_LABEL_CLASS } from './shellStyles';

export interface ProjectSwitcherMenuProps {
  /** Every project of the server, in the pane's order (`orderProjects`). */
  projects: readonly Project[];
  /** The project on screen — the one the bar names. */
  activeProjectId: string;
  /** Switch to another project. Never called for the one already on screen. */
  onSelectProject: (projectId: string) => void;
  /**
   * The gear on the list's heading — the manage-projects page (server
   * settings › Projects). Absent for a viewer who may not manage projects,
   * and the gear goes with it.
   */
  onManageProjects?: () => void;
  /**
   * "New project", the menu's last row — the manage-projects page with the
   * create modal open on it. Absent for a viewer who may not create one.
   */
  onCreateProject?: () => void;
}

/** Clearance kept between the menu's bottom edge and the window's. */
const VIEWPORT_MARGIN = 8;

const ITEM_CLASS = MENU_ITEM;

/** The projects whose name holds `query`, case-insensitively, in list order. */
function matchProjects(projects: readonly Project[], query: string): readonly Project[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return projects;
  return projects.filter((p) => p.name.toLocaleLowerCase().includes(needle));
}

export function ProjectSwitcherMenu({
  projects,
  activeProjectId,
  onSelectProject,
  onManageProjects,
  onCreateProject,
}: ProjectSwitcherMenuProps) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismissOnOutside(open, ref, close);

  // The search: a toggle in the heading, a field under it. Closing the menu
  // drops both, so every open starts on the whole list.
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const searchInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (open) return;
    setSearchOpen(false);
    setQuery('');
  }, [open]);
  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);
  const shown = useMemo(() => matchProjects(projects, query), [projects, query]);

  // The menu's height cap: the room from its top edge to the window's bottom.
  // Measured before paint, so an over-tall menu never flashes past the edge.
  const menuRef = useRef<HTMLDivElement>(null);
  const [maxHeight, setMaxHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const fit = () => {
      const menu = menuRef.current;
      if (!menu) return;
      setMaxHeight(Math.max(0, window.innerHeight - menu.getBoundingClientRect().top - VIEWPORT_MARGIN));
    };
    fit();
    window.addEventListener('resize', fit);
    return () => {
      window.removeEventListener('resize', fit);
      setMaxHeight(null);
    };
  }, [open]);

  // Bring the current project into view once the cap has made the list
  // scrollable — before that commit the list is full height and has nothing
  // to scroll.
  const fitted = maxHeight !== null;
  useLayoutEffect(() => {
    if (!open || !fitted) return;
    menuRef.current
      ?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')
      ?.scrollIntoView?.({ block: 'nearest' });
  }, [open, fitted]);

  const active = projects.find((p) => p.id === activeProjectId);
  // A project the store has not loaded yet has no name to show, and a trigger
  // naming nothing is worse than none: the tool strip on the row below still
  // says where the user is.
  if (!active) return null;

  /** Run a menu item's action once the menu is gone. */
  const pick = (action: () => void) => () => { close(); action(); };

  return (
    // No width cap and no separator: this stands where the bar's plain
    // project title stands, on a row of its own, so it gets the same room —
    // folding the pane must not put the crop back.
    <div ref={ref} className="relative min-w-0">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="max-w-full flex items-center gap-1 px-1.5 py-0.5 rounded-lg hover:bg-slate-700/60 transition-colors text-left"
      >
        {/* What the name is: beside the folded pane's server name the bar
            shows two names in a row, and only this word tells them apart.
            Dropped on a phone, where the row has no room to spare. */}
        <span className="hidden sm:inline shrink-0 mr-1 text-[13px] text-slate-500">Project</span>
        <span className="min-w-0 truncate text-[15px] font-semibold tracking-tight text-slate-100" title={active.name}>
          {active.name}
        </span>
        <ChevronDown
          className={`w-4 h-4 shrink-0 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`}
          aria-hidden="true"
        />
      </button>

      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label="Projects"
          style={maxHeight === null ? undefined : { maxHeight }}
          className={`absolute left-0 top-full mt-1.5 z-50 min-w-[14rem] max-w-[20rem] flex flex-col overflow-hidden ${MENU_SURFACE}`}
        >
          {/* The list's heading, with the gear onto the page that manages the
              list itself. The label is hidden from assistive tech: the menu is
              already named "Projects", and the gear names its own action. */}
          <div className="shrink-0 flex items-center gap-2 pl-3 pr-1.5 pt-0.5 pb-1">
            <span aria-hidden="true" className={`flex-1 select-none ${GROUP_LABEL_CLASS}`}>
              Projects
            </span>
            <button
              type="button"
              aria-label="Search projects"
              title="Search projects"
              aria-pressed={searchOpen}
              onClick={() => {
                setSearchOpen((v) => !v);
                setQuery('');
              }}
              className={`p-1 rounded-md transition-colors ${
                searchOpen ? 'bg-slate-700 text-slate-100' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-700/60'
              }`}
            >
              <Search className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            {onManageProjects && (
              <button
                type="button"
                role="menuitem"
                aria-label="Manage projects"
                title="Manage projects"
                onClick={pick(onManageProjects)}
                className="p-1 rounded-md text-slate-400 hover:text-slate-200 hover:bg-slate-700/60 transition-colors"
              >
                <Settings className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}
          </div>

          {searchOpen && (
            <div className="shrink-0 relative mx-2 mb-1">
              <input
                ref={searchInputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter') return;
                  const first = shown[0];
                  if (!first) return;
                  e.preventDefault();
                  close();
                  if (first.id !== activeProjectId) onSelectProject(first.id);
                }}
                placeholder="Search projects"
                aria-label="Search projects"
                className="h-8 w-full rounded-lg border border-slate-600 bg-slate-900 pl-2.5 pr-8 text-[13px] text-slate-100 placeholder:text-slate-500 focus:border-blue-300 focus:outline-none"
              />
              {/* Clearing keeps the field open and focused — the next query is
                  usually typed straight after. The magnifier closes it. */}
              {query && (
                <button
                  type="button"
                  onClick={() => {
                    setQuery('');
                    searchInputRef.current?.focus();
                  }}
                  aria-label="Clear search"
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-slate-400 hover:bg-slate-700 hover:text-slate-100"
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          <div data-testid="project-switcher-list" className="min-h-0 overflow-y-auto overscroll-contain">
            {shown.length === 0 && (
              <p className="px-3 py-1.5 text-[13px] text-slate-500">No matching projects</p>
            )}
            {shown.map((project) => {
              const isActive = project.id === activeProjectId;
              return (
                <button
                  key={project.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={isActive}
                  onClick={pick(() => { if (!isActive) onSelectProject(project.id); })}
                  className={ITEM_CLASS}
                >
                  <Check className={`w-3.5 h-3.5 shrink-0 ${isActive ? 'text-blue-300' : 'invisible'}`} aria-hidden="true" />
                  <span className="flex-1 min-w-0 truncate" title={project.name}>{project.name}</span>
                </button>
              );
            })}
          </div>

          {onCreateProject && (
            <div className="shrink-0">
              <div className={MENU_DIVIDER} />
              <button type="button" role="menuitem" onClick={pick(onCreateProject)} className={ITEM_CLASS}>
                <Plus className="w-3.5 h-3.5 shrink-0 text-blue-300" aria-hidden="true" />
                <span className="flex-1 text-left">New project</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
