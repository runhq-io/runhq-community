/**
 * ProjectNavbar — the full-width top bar above the project workspace.
 *
 * TWO ROWS while a project is on screen — its NAME, then its TOOLS:
 *
 *   row 1:  [project name]                      [spacer] [rightSlot]
 *   row 2:  [tool strip]
 *
 * One row until September 2026, with the name and the strip fighting over the
 * same line: the name was capped at 14rem and truncated ("RunHQ Cloud + …")
 * so the tabs would fit, which made the one thing that says WHERE you are the
 * least legible thing in the bar. The strip is the wider of the two and the
 * one that grows with the catalog, so it took the row it needed and the name
 * got the room it already deserved — it now truncates only against the whole
 * window.
 *
 * Only a project gets the second row. A host-named heading (the Home hub, the
 * Server Dashboard) has no strip, so the bar stays a single row there rather
 * than leaving a band of empty pixels under it.
 *
 * The NAME is the host's `projectSwitcher` whenever a project is on screen:
 * the same words, with a chevron, dropping down onto every project of the
 * server plus the way to manage them and to a new one (`ProjectSwitcherMenu`).
 * The channel pane lists every project too, and for a while that was the
 * argument for a plain title here — one control per piece of state — but the
 * name is the thing in plain sight, and a name that does nothing when pressed
 * was the report. The plain `ProjectTitle` remains only as
 * the fallback for a host that hands the bar no switcher. The horizontal tab
 * strip stayed gone: tabs are rows in the pane and the row below.
 *
 * The FOLDED pane adds the server half. With the middle column gone there is
 * no server name on screen at all, so the bar takes the pane's own header
 * (`serverHeader` — the same `ServerHeaderMenu`), beside the way back. It
 * appears only while the pane is away, so the server is never named twice —
 * and it rides the identity row, which already exists, rather than adding one.
 *
 * The tools row carries the tools and nothing else — no settings gear. A
 * tool's own view already carries its gear (Deploy's header, for one), so a
 * second one here did the same thing twice.
 *
 * On MOBILE the bar also carries the drawer toggle. The pane is not always
 * visible there — it slides in as the drawer — so the shell needs one control
 * to reopen it. It belongs here, to the shell, and not to each view: while it
 * was hand-rolled per view only five surfaces had one, and selecting any of the
 * other ten from the drawer stranded the user with no navigation at all.
 */
import React from 'react';
import { useAppStore, useProjectStore, type PaneSelection, type ProjectToolCounts, type ToolId, type ToolRunState } from '@runhq/ui';
import { Menu, PanelLeftOpen, type LucideIcon } from 'lucide-react';
import { WorkspaceTabStrip } from './WorkspaceTabStrip';
import { ServerHeaderMenu } from '../shell/ServerHeaderMenu';

/** A header the host names directly, in place of the active channel's. */
export interface NavbarHeading {
  icon: LucideIcon;
  label: string;
}

export interface ProjectNavbarProps {
  projectId: string | null;
  /** What the channel pane has selected — the channel this bar is the header for. */
  selection?: PaneSelection;
  /**
   * A heading that is NOT a channel. The Home hub renders below this same bar
   * but has no project or channel — its pane lists hub sections — so the host
   * names the section here and the channel title is skipped entirely.
   */
  heading?: NavbarHeading;
  /**
   * The tool strip's wiring, for when the selection is a tool: the project's
   * shown tools in order, the tab URL builder, and the select/show/hide/reorder
   * callbacks. Without it a tool selection shows nothing on the left.
   */
  tools?: {
    /** The strip's tabs, in order. */
    tabs: readonly ToolId[];
    /** Per tool, its two numbers — the strip's "(3 working)" and its waiting pill. */
    counts?: ProjectToolCounts;
    /** Per tool, what is running right now with no count (a deploy) — the strip's spinner or waiting mark. */
    running?: Partial<Record<ToolId, ToolRunState>>;
    hrefFor?: (tab: ToolId) => string;
    /** The tool library's URL, for the strip's "+". */
    libraryHref?: string;
    onSelectTab: (tab: ToolId) => void;
    /** Open the tool library — the page behind the "+". */
    onOpenLibrary: () => void;
    onShowTab: (tab: ToolId) => void;
    onHideTab: (tab: ToolId) => void;
    /** A new tab order, from a drag in the strip (see `WorkspaceTabStrip`). */
    onReorderTabs?: (orderedTabs: ToolId[]) => void;
  };
  rightSlot?: React.ReactNode;
  /**
   * Narrow viewport: the channel pane lives in the slide-in drawer rather than
   * beside the content, so the bar carries the toggle that reopens it.
   */
  isMobile?: boolean;
  /**
   * Inside the RunHQ app: open the APP's navigation
   * drawer (servers, projects, home). The app shows no header of its own on
   * embedded screens, so this bar is the only one and its menu button is the
   * way to the app's navigation — in the leading slot in every form factor,
   * where the web's own drawer toggle would be (that drawer is not rendered).
   */
  onOpenHostNavigation?: () => void;
  /**
   * Desktop, with the channel pane folded away (see `stores/collapsiblePanels`):
   * brings it back. The bar is the one thing that stays put while the column
   * is gone, so it carries the way back — in the same slot mobile's drawer
   * toggle uses. Absent while the pane is on screen.
   */
  onExpandSidebar?: () => void;
  /**
   * Desktop, with the channel pane folded away: the SERVER the bar is under —
   * its name and the server-level menu, the pane's own header moved up here.
   * Folding the pane took the server off screen entirely; this bar is the one
   * thing that stays put, so it keeps it.
   */
  serverHeader?: { serverId: string | null; serverName: string | null; isAdmin: boolean };
  /**
   * What to show in place of the plain project title — the host's
   * `ProjectSwitcherMenu`, which names the selected project and drops down
   * onto every other one. A node rather than data, so the bar stays
   * presentational and the switcher keeps owning its own menu. Without it
   * the bar names the project itself, as plain text.
   */
  projectSwitcher?: React.ReactNode;
}

/**
 * The project's name, at the very left of its bar — the one thing that says
 * WHERE you are before the strip says what you are looking at. Subscribes to
 * the project alone so a rename shows up without the bar re-rendering for
 * every store tick.
 */
const ProjectTitle: React.FC<{ projectId: string }> = ({ projectId }) => {
  const name = useProjectStore((s) => s.projects.get(projectId)?.name);
  if (!name) return null;
  // No width cap and no separator: the row is the name's, so it truncates
  // against the window rather than against a strip that no longer shares
  // the line with it.
  return (
    <div className="flex items-center min-w-0 pl-1" data-testid="navbar-project-name">
      <span className="text-[15px] font-semibold tracking-tight text-slate-100 truncate" title={name}>{name}</span>
    </div>
  );
};

export function ProjectNavbar({ projectId, selection, heading, tools, rightSlot, isMobile, onOpenHostNavigation, onExpandSidebar, serverHeader, projectSwitcher }: ProjectNavbarProps) {
  const setMobileDrawerOpen = useAppStore((s) => s.setMobileDrawerOpen);
  // A host-named heading owns the bar: it has no tools, so no second row.
  const stripTools = heading ? undefined : projectId && selection && tools ? tools : undefined;
  return (
    <header className="flex flex-col w-full bg-slate-800 border-b border-slate-700 shrink-0">
      {/* Row 1 — WHO and WHERE: the way back to the pane, the project this bar
          is over, and the account. Nothing that grows with the catalog.

          Its height is `--runhq-navbar-identity-h` (see `index.css`), not a
          class picked here, because the chat panel offsets its own top by
          exactly this row: the panel covers the TOOLS row below and stops
          under the account badge. One declaration, two readers — the row is
          taller on a phone (a touch target, not a pointer one) and the panel
          follows it there without either knowing the other's number. */}
      <div
        className="flex items-center w-full px-2 gap-2 shrink-0 h-[var(--runhq-navbar-identity-h)]"
        data-testid="navbar-identity-row"
      >
        {/* Inside the RunHQ app: the app's drawer. Same control, same words as
            the web's own drawer toggle below — it opens the navigation. */}
        {onOpenHostNavigation && (
          <button
            type="button"
            aria-label="Open navigation"
            onClick={onOpenHostNavigation}
            data-testid="navbar-open-app-drawer"
            className="p-1.5 -ml-1 rounded-lg text-slate-300 hover:bg-slate-700/60 active:bg-slate-700 shrink-0"
          >
            <Menu className="w-5 h-5" aria-hidden="true" />
          </button>
        )}
        {/* The drawer toggle — mobile's only route back to the channel pane. */}
        {isMobile && !onOpenHostNavigation && (
          <button
            type="button"
            aria-label="Open navigation"
            onClick={() => setMobileDrawerOpen(true)}
            className="p-1.5 -ml-1 rounded-lg text-slate-300 active:bg-slate-700 shrink-0"
          >
            <Menu className="w-5 h-5" />
          </button>
        )}
        {/* The folded channel pane's way back, in the same slot on desktop. */}
        {!isMobile && onExpandSidebar && (
          <button
            type="button"
            aria-label="Show sidebar"
            title="Show sidebar"
            onClick={onExpandSidebar}
            className="p-1 -ml-0.5 rounded-md text-slate-400 hover:text-slate-200 hover:bg-slate-700/60 transition-colors shrink-0"
          >
            <PanelLeftOpen className="w-4 h-4" aria-hidden="true" />
          </button>
        )}
        {/* The folded pane's server header, beside the way back. */}
        {serverHeader && (
          <div className="shrink-0 min-w-0 max-w-[16rem] border-r border-slate-700 pr-2">
            <ServerHeaderMenu
              serverId={serverHeader.serverId}
              serverName={serverHeader.serverName}
              isAdmin={serverHeader.isAdmin}
            />
          </div>
        )}

        {/* The host's heading when it names one; else the project's name — in
            full, since this row is its own. Nothing to name without a project. */}
        <div className="flex-1 min-w-0 flex items-center">
          {heading ? (
            <div className="flex items-center gap-2 min-w-0 px-1.5 text-slate-100">
              <heading.icon className="w-4 h-4 shrink-0 text-slate-400" />
              <span className="text-[15px] font-semibold tracking-tight truncate">{heading.label}</span>
            </div>
          ) : stripTools && projectId ? (
            projectSwitcher ?? <ProjectTitle projectId={projectId} />
          ) : null}
        </div>

        {/* Right: parent-supplied slot. */}
        {rightSlot && (
          <div className="flex items-center gap-1 shrink-0">
            {rightSlot}
          </div>
        )}
      </div>

      {/* Row 2 — WHAT you are looking at: the project's tools, the shown ones
          in the user's order, the active one marked, a "+" for the rest. Chat
          is not among them: it is the dock, launched from the row above. */}
      {stripTools && selection && (
        <div
          className={`flex items-center w-full px-2 gap-2 shrink-0 border-t border-slate-700/60 ${
            // A touch target on mobile, like the row above it.
            isMobile ? 'h-11' : 'h-9'
          }`}
        >
          <WorkspaceTabStrip
            selection={selection}
            tabs={stripTools.tabs}
            counts={stripTools.counts}
            running={stripTools.running}
            hrefFor={stripTools.hrefFor}
            libraryHref={stripTools.libraryHref}
            onSelectTab={stripTools.onSelectTab}
            onOpenLibrary={stripTools.onOpenLibrary}
            onShowTab={stripTools.onShowTab}
            onHideTab={stripTools.onHideTab}
            onReorderTabs={stripTools.onReorderTabs}
          />
        </div>
      )}
    </header>
  );
}
