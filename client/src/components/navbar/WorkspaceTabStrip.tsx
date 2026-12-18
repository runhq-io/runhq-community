/**
 * WorkspaceTabStrip — the selected project's tools, as a tab strip in the top
 * bar, shown whenever a project is what's on screen.
 *
 * Each tab is the tool's icon and name — the same icon as the tool's card in
 * the library (`TOOL_ICONS`).
 *
 * It is the project's TABS (`stripTabs`), in the user's order: dragging a tab
 * (or Alt+←/→ on it) reorders them. This strip is the ONE place a project's
 * tools are listed — the left pane lists projects only. A tool with no tab
 * that is on screen anyway (opened from a URL, a link, the library) appears
 * as a transient tab at the end while it is active, so the strip always
 * names what is on screen.
 *
 * The "+" at the end opens the TOOL LIBRARY — a page, not a menu. It used to
 * drop down a checkbox per tool, which is a control that works at a dozen
 * tools and fails at a hundred: nothing to search, no room to say what a tool
 * is for or what it needs connected first. The library is a pane selection
 * like a tool is, so the "+" is a real link with a URL of its own and marks
 * itself current while it is open. Chat is not a tool: it is the sidebar,
 * with its own button at the top right.
 *
 * Right-click on a tab removes it (or keeps a transient one as a tab).
 *
 * Presentational: the current selection, the tabs and the URL builders come
 * in; selection, show/hide and order changes are callbacks. Tabs are real
 * links (cmd/ctrl/middle-click opens a new tab) when a URL can be built,
 * buttons otherwise — the same rule as the pane's rows.
 */
import { useCallback, useMemo, useRef, useState } from 'react';
import { Plus, X } from 'lucide-react';
import {
  OFFERED_TOOL_IDS,
  TOOLS,
  selectionTool,
  type PaneSelection,
  type ProjectToolCounts,
  type ToolId,
  type ToolRunState,
} from '@runhq/ui';
import { TOOL_ICONS } from '../../tools/icons';
import { ToolActivityCount, ToolRunningMark, ToolWaitingBadge } from '../shell/ToolCounts';
import { MENU_SURFACE, MENU_ITEM, MENU_ICON } from '../shell/shellStyles';
import { isBrowserHandledClick } from '../../lib/browserHandledClick';
import { useDragReorder } from '../../hooks/useDragReorder';
import { useDismissOnOutside } from '../../hooks/useDismissOnOutside';

export interface WorkspaceTabStripProps {
  /** What the pane has selected — a tool, or the tool library the "+" opens. */
  selection: PaneSelection;
  /** The strip's tabs, in order. */
  tabs: readonly ToolId[];
  /**
   * Per tool, its two numbers — the same map the pane's project rows show (see
   * `useProjectToolCounts`), today only Jobs'. A tab shows its OWN numbers
   * and nothing else: the "+" no longer sums the tools without a tab,
   * because compounding other rows' counts onto one control is exactly what
   * made the old badges unreadable.
   */
  counts?: ProjectToolCounts;
  /**
   * Tools with something running right now that has no count — today a
   * deploy in flight — each with what to say on hover. Drawn as a spinner
   * after the tab's name (the waiting-for-input mark when a run has stopped
   * on a question), so a run is visible from every tool, not only from its own.
   */
  running?: Partial<Record<ToolId, ToolRunState>>;
  /** The tool's canonical URL; omitted when there is none to build. */
  hrefFor?: (tab: ToolId) => string;
  /** The tool library's URL, for the "+"; omitted on the same terms. */
  libraryHref?: string;
  onSelectTab: (tab: ToolId) => void;
  /** Open the tool library — every tool, enabled and available. */
  onOpenLibrary: () => void;
  /** Give a tool a tab / take it away (the library, the tab's menu). */
  onShowTab: (tab: ToolId) => void;
  onHideTab: (tab: ToolId) => void;
  /**
   * Commits a new tab order (every tab, in order) — a drag, or Alt+←/→ on a
   * tab. Without it the tabs are not draggable.
   */
  onReorderTabs?: (orderedTabs: ToolId[]) => void;
}

interface MenuState {
  tab: ToolId;
  x: number;
  y: number;
}

export function WorkspaceTabStrip({
  selection, tabs: stripTabs, counts, running, hrefFor, libraryHref,
  onSelectTab, onOpenLibrary, onShowTab, onHideTab, onReorderTabs,
}: WorkspaceTabStripProps) {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  useDismissOnOutside(!!menu, menuRef, closeMenu);

  // The library is a selection of its own, so no tool is active while it is
  // open — and the "+" carries `aria-current` instead.
  const activeTab = selectionTool(selection);
  const libraryActive = selection.kind === 'library';

  // Drag-and-drop order lives in the shared hook (the pane's project rows
  // reorder through the same one): it shuffles the tabs
  // live under the cursor and commits the final order once, on drop.
  const dragItems = useMemo(() => stripTabs.map((id) => ({ id })), [stripTabs]);
  const commitOrder = useCallback((ids: string[]) => onReorderTabs?.(ids as ToolId[]), [onReorderTabs]);
  const drag = useDragReorder(dragItems, commitOrder);
  const shown = drag.items.map((item) => item.id);

  // The tool on screen without a tab of its own: a transient tab at the end,
  // there only while it is active.
  const transient = activeTab && !stripTabs.includes(activeTab) ? activeTab : null;
  const tabs: readonly ToolId[] = transient ? [...shown, transient] : shown;

  const openMenu = useCallback((e: React.MouseEvent, tab: ToolId) => {
    e.preventDefault();
    setMenu({ tab, x: e.clientX, y: e.clientY });
  }, []);

  const menuHasTab = !!menu && stripTabs.includes(menu.tab);
  const menuIsLastTab = menuHasTab && stripTabs.length <= 1;

  return (
    <>
      {/* Scrolls sideways on a narrow bar (mobile) instead of wrapping into a
          second row; the scrollbar is hidden since the tabs are the hint. */}
      <nav aria-label="Tools" className="flex items-center gap-0.5 min-w-0 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {tabs.map((tab) => {
          const active = tab === activeTab;
          const isTransient = tab === transient;
          const draggable = !!onReorderTabs && !isTransient;
          const className = `shrink-0 flex items-center gap-1.5 h-7 px-2.5 rounded-md text-[13px] transition-colors ${
            active ? 'bg-slate-700/70 font-medium text-slate-100' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-700/40'
          } ${isTransient ? 'italic' : ''} ${drag.draggedId === tab ? 'opacity-40' : ''} ${draggable ? 'active:cursor-grabbing' : ''}`;
          const Icon = TOOL_ICONS[tab];
          const body = (
            <>
              <Icon className={`w-3.5 h-3.5 shrink-0 ${active ? 'text-blue-300' : ''}`} aria-hidden />
              {TOOLS[tab].label}
              <ToolRunningMark state={running?.[tab]} testId={`strip-running-${tab}`} />
              <ToolActivityCount
                tool={tab}
                count={counts?.[tab]?.active ?? 0}
                testId={`strip-activity-${tab}`}
              />
              <ToolWaitingBadge
                tool={tab}
                count={counts?.[tab]?.waiting ?? 0}
                compact
                testId={`strip-waiting-${tab}`}
              />
            </>
          );
          // Links with aria-current, not ARIA tabs: every tool has a URL of
          // its own, and a tablist would strip the link semantics.
          const shared = {
            'aria-current': active ? ('true' as const) : undefined,
            title: isTransient
              ? `${TOOLS[tab].description} · open now, no tab of its own`
              : draggable ? `${TOOLS[tab].description} · drag to reorder, Alt+←/→` : TOOLS[tab].description,
            className,
            'data-testid': `strip-tab-${tab}`,
            'data-transient': isTransient ? 'true' : undefined,
            // A transient tab's menu offers to keep it; a shown tab's, to
            // remove it.
            onContextMenu: !OFFERED_TOOL_IDS.includes(tab) ? undefined : (e: React.MouseEvent) => openMenu(e, tab),
            draggable: draggable ? true : undefined,
            onDragStart: draggable ? (e: React.DragEvent) => drag.onDragStart(e, tab) : undefined,
            onDragEnter: draggable ? (e: React.DragEvent) => drag.onDragEnter(e, tab) : undefined,
            onDragOver: draggable ? (e: React.DragEvent) => e.preventDefault() : undefined,
            onDrop: draggable ? drag.onDrop : undefined,
            onDragEnd: draggable ? drag.onDragEnd : undefined,
            onKeyDown: draggable ? (e: React.KeyboardEvent) => {
              if (!e.altKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
              e.preventDefault();
              drag.move(tab, e.key === 'ArrowLeft' ? -1 : 1);
            } : undefined,
          };
          const href = hrefFor?.(tab);
          if (!href) {
            return (
              <button key={tab} type="button" {...shared} onClick={() => onSelectTab(tab)}>
                {body}
              </button>
            );
          }
          return (
            <a
              key={tab}
              href={href}
              {...shared}
              onClick={(e) => {
                if (isBrowserHandledClick(e)) return;
                e.preventDefault();
                onSelectTab(tab);
              }}
            >
              {body}
            </a>
          );
        })}

        <LibraryButton href={libraryHref} active={libraryActive} onOpen={onOpenLibrary} />
      </nav>

      {menu && (
        <div
          ref={menuRef}
          aria-label="Tool actions"
          style={{ top: menu.y, left: menu.x }}
          className={`fixed z-50 min-w-[11rem] overflow-hidden ${MENU_SURFACE}`}
        >
          {menuHasTab ? (
            <button
              type="button"
              disabled={menuIsLastTab}
              title={menuIsLastTab ? 'One tool always keeps a tab' : undefined}
              onClick={() => { setMenu(null); onHideTab(menu.tab); }}
              className={MENU_ITEM}
            >
              <X className={MENU_ICON} /><span>Remove tab</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => { setMenu(null); onShowTab(menu.tab); }}
              className={MENU_ITEM}
            >
              <Plus className={MENU_ICON} /><span>Keep as a tab</span>
            </button>
          )}
        </div>
      )}
    </>
  );
}

/** The "+" at the end of the strip: the way into the tool library. */
function LibraryButton({
  href, active, onOpen,
}: {
  href?: string;
  active: boolean;
  onOpen: () => void;
}) {
  const shared = {
    'aria-label': 'Tool library',
    'aria-current': active ? ('true' as const) : undefined,
    title: 'Tool library',
    className: `shrink-0 flex items-center justify-center w-7 h-7 rounded-md transition-colors ${
      active ? 'bg-slate-700/70 text-blue-300' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-700/40'
    }`,
    'data-testid': 'strip-tool-library',
  };
  const body = <Plus className="w-3.5 h-3.5" aria-hidden />;
  if (!href) {
    return <button type="button" {...shared} onClick={onOpen}>{body}</button>;
  }
  return (
    <a
      href={href}
      {...shared}
      onClick={(e) => {
        if (isBrowserHandledClick(e)) return;
        e.preventDefault();
        onOpen();
      }}
    >
      {body}
    </a>
  );
}
