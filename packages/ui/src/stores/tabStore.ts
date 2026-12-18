import { create } from 'zustand';
import {
  defaultToolSection, toolPlaceSection, toolPlaceView, type ToolId,
} from '../tools';
import {
  defaultPaneLayout, selectionsEqual,
  type PaneSelection, type ProjectPaneLayout,
} from '../types/paneSelection';

type SaverFn = ((projectId: string, layout: ProjectPaneLayout) => void) | null;

interface TabState {
  layouts: Record<string, ProjectPaneLayout>;
  /**
   * Per project, per tool with places (`ToolPlaces`), the section it shows.
   * Here rather than in the tool's view so that a hand-off from anywhere (a
   * notification, a retired tool's URL, the dashboard's open requests, the
   * assistant) can say WHICH part of a tool to land on. Only ids the tool
   * declares are stored. Session memory only — not persisted.
   */
  toolSections: Record<string, Partial<Record<ToolId, string>>>;
  /**
   * Per project, per tool, per section, the view it shows (null or absent:
   * the section's own page) — kept across trips to other sections.
   */
  toolViews: Record<string, Partial<Record<ToolId, Record<string, string | null>>>>;

  getLayout: (projectId: string) => ProjectPaneLayout;
  /** The strip's tabs, in order. */
  getStripTabs: (projectId: string) => ToolId[];
  /** This project's dashboard cards in the user's order (card ids); empty when they have arranged none. */
  getDashboardCards: (projectId: string) => string[];
  select: (projectId: string, selection: PaneSelection) => void;
  selectTab: (projectId: string, tab: ToolId) => void;
  /** The section `tool` shows in this project: its first until something says otherwise; undefined for a tool without places. */
  getToolSection: (projectId: string, tool: ToolId) => string | undefined;
  /** The view a section of `tool` shows (the current section's when none is named); null: its own page. */
  getToolView: (projectId: string, tool: ToolId, section?: string) => string | null;
  /** Where `tool` is, as precisely as a hand-off can name it: the section's view, else the section. */
  getToolPlace: (projectId: string, tool: ToolId) => string | undefined;
  /**
   * Switch `tool` to one of its places without selecting it. A view lands on
   * its section, on that view; a section's own id lands on its own page; an
   * id the tool does not declare changes nothing.
   */
  setToolPlace: (projectId: string, tool: ToolId, place: string) => void;
  /** The tool's own strip: a section, on the view it was last left on. */
  showToolSection: (projectId: string, tool: ToolId, section: string) => void;
  /** Open `tool` on one of its places — the cross-tool way in. */
  openToolPlace: (projectId: string, tool: ToolId, place: string) => void;
  /**
   * Give a tool a tab in the strip, last in that order. This, `hideTab` and
   * `reorderStripTabs` make the strip the user's own arrangement
   * (`ProjectPaneLayout.stripArranged`), which is what gets it saved.
   */
  showTab: (projectId: string, tab: ToolId) => void;
  /**
   * Take a tool's tab away. Refused for the last tab: the
   * strip is never empty (an older server would reset the persisted
   * `openTabs` on `[]`, and the wire falls back to every tool).
   */
  hideTab: (projectId: string, tab: ToolId) => void;
  /**
   * Put the strip's tabs in a new order. Only the ORDER is taken from
   * `orderedTabs`: an entry it names that is not a tab is ignored, and a tab
   * it omits keeps its place at the end, so a drag that raced a show never
   * hides or reveals one.
   */
  reorderStripTabs: (projectId: string, orderedTabs: readonly ToolId[]) => void;
  /**
   * Put this project's DASHBOARD CARDS in a new order.
   *
   * Unlike the tab lists, the stored list is not intersected with a current
   * set: `orderedCardIds` is what the dashboard just drew, and a card it did
   * NOT draw — one whose tool this user has switched off — keeps its stored
   * place rather than being dropped, so turning that tool back on puts its
   * card back where it was. Nothing is written when the order does not
   * change, so a stray click-drag costs no request.
   */
  reorderDashboardCards: (projectId: string, orderedCardIds: readonly string[]) => void;
  hydrate: (projectId: string, layout: ProjectPaneLayout) => void;
  setSaver: (fn: SaverFn) => void;
}

// Saver lives outside zustand state so it doesn't trigger re-renders and isn't
// wiped by setState({ layouts: {} }) in tests.
let _saver: SaverFn = null;

/**
 * `current` in the order `orderedTabs` gives, or null when nothing moves.
 * Only the ORDER is taken: a tab `orderedTabs` names that is not in
 * `current` is ignored, and one it omits keeps its place at the end, so a
 * drag that raced a show never adds or drops a tab.
 */
function reordered<T extends string>(current: readonly T[], orderedTabs: readonly T[]): T[] | null {
  const have = new Set(current);
  const next: T[] = [];
  for (const tab of orderedTabs) {
    if (have.has(tab) && !next.includes(tab)) next.push(tab);
  }
  for (const tab of current) {
    if (!next.includes(tab)) next.push(tab);
  }
  return next.every((tab, i) => tab === current[i]) ? null : next;
}

export const useTabStore = create<TabState>()((set, get) => ({
  layouts: {},
  toolSections: {},
  toolViews: {},

  getLayout(projectId) {
    const layout = get().layouts[projectId];
    if (!layout) return defaultPaneLayout();
    // A partial layout from a caller that only knows selections still
    // answers with the default strip.
    if (layout.stripTabs) return layout;
    return { ...layout, stripTabs: defaultPaneLayout().stripTabs };
  },

  getStripTabs(projectId) {
    return get().getLayout(projectId).stripTabs;
  },

  getDashboardCards(projectId) {
    // No default: a user who has never dragged a
    // card has arranged nothing, which is an empty list to every reader and
    // an ABSENT field on the wire.
    return get().getLayout(projectId).dashboardCards ?? [];
  },

  select(projectId, selection) {
    const current = get().getLayout(projectId);
    // Idempotent: re-selecting what is already selected must not re-save a
    // just-hydrated layout back to the server.
    if (selectionsEqual(current.selection, selection)) return;
    const next: ProjectPaneLayout = { ...current, selection };
    set((state) => ({ layouts: { ...state.layouts, [projectId]: next } }));
    _saver?.(projectId, next);
  },

  selectTab(projectId, tab) {
    get().select(projectId, { kind: 'tab', tab });
  },

  getToolSection(projectId, tool) {
    return get().toolSections[projectId]?.[tool] ?? defaultToolSection(tool);
  },

  getToolView(projectId, tool, section) {
    const at = section ?? get().getToolSection(projectId, tool);
    return at === undefined ? null : get().toolViews[projectId]?.[tool]?.[at] ?? null;
  },

  getToolPlace(projectId, tool) {
    return get().getToolView(projectId, tool) ?? get().getToolSection(projectId, tool);
  },

  setToolPlace(projectId, tool, place) {
    const section = toolPlaceSection(tool, place);
    if (section === undefined) return;
    const view = toolPlaceView(tool, place);
    const state = get();
    if (state.toolSections[projectId]?.[tool] === section && state.getToolView(projectId, tool, section) === view) return;
    set((s) => ({
      toolSections: { ...s.toolSections, [projectId]: { ...s.toolSections[projectId], [tool]: section } },
      toolViews: {
        ...s.toolViews,
        [projectId]: { ...s.toolViews[projectId], [tool]: { ...s.toolViews[projectId]?.[tool], [section]: view } },
      },
    }));
  },

  showToolSection(projectId, tool, section) {
    if (toolPlaceSection(tool, section) !== section) return;
    if (get().toolSections[projectId]?.[tool] === section) return;
    set((s) => ({ toolSections: { ...s.toolSections, [projectId]: { ...s.toolSections[projectId], [tool]: section } } }));
  },

  openToolPlace(projectId, tool, place) {
    get().setToolPlace(projectId, tool, place);
    get().selectTab(projectId, tool);
  },

  showTab(projectId, tab) {
    const current = get().getLayout(projectId);
    if (current.stripTabs.includes(tab)) return;
    const next: ProjectPaneLayout = { ...current, stripTabs: [...current.stripTabs, tab], stripArranged: true };
    set((state) => ({ layouts: { ...state.layouts, [projectId]: next } }));
    _saver?.(projectId, next);
  },

  hideTab(projectId, tab) {
    const current = get().getLayout(projectId);
    if (!current.stripTabs.includes(tab)) return;
    // The strip is never empty — see the note on `hideTab`.
    if (current.stripTabs.length === 1) return;
    const next: ProjectPaneLayout = {
      ...current,
      stripTabs: current.stripTabs.filter((t) => t !== tab),
      stripArranged: true,
    };
    set((state) => ({ layouts: { ...state.layouts, [projectId]: next } }));
    _saver?.(projectId, next);
  },

  reorderStripTabs(projectId, orderedTabs) {
    const current = get().getLayout(projectId);
    const next = reordered(current.stripTabs, orderedTabs);
    if (!next) return;
    const layout: ProjectPaneLayout = { ...current, stripTabs: next, stripArranged: true };
    set((state) => ({ layouts: { ...state.layouts, [projectId]: layout } }));
    _saver?.(projectId, layout);
  },

  reorderDashboardCards(projectId, orderedCardIds) {
    const current = get().getLayout(projectId);
    const stored = current.dashboardCards ?? [];
    const drawn = new Set(orderedCardIds);
    const next: string[] = [];
    for (const id of orderedCardIds) if (!next.includes(id)) next.push(id);
    // The cards the dashboard did NOT draw keep their stored places, measured
    // against the card they used to precede — so a tool that is off today has
    // its cards exactly where they were when it is turned back on.
    for (let i = 0; i < stored.length; i += 1) {
      const id = stored[i]!;
      if (drawn.has(id) || next.includes(id)) continue;
      const after = stored.slice(i + 1).find((later) => next.includes(later));
      const at = after === undefined ? -1 : next.indexOf(after);
      if (at === -1) next.push(id);
      else next.splice(at, 0, id);
    }
    if (next.length === stored.length && next.every((id, i) => id === stored[i])) return;
    const layout: ProjectPaneLayout = { ...current, dashboardCards: next };
    set((state) => ({ layouts: { ...state.layouts, [projectId]: layout } }));
    _saver?.(projectId, layout);
  },

  hydrate(projectId, layout) {
    // Does NOT call the saver — hydrate applies the server's own value.
    set((state) => ({ layouts: { ...state.layouts, [projectId]: layout } }));
  },

  setSaver(fn) {
    _saver = fn;
  },
}));

export type { ProjectPaneLayout };
