/**
 * tabsModel — open-tab bookkeeping for the review surfaces, as a pure reducer.
 *
 * Shared by the diff editor and the repository file browser: both open files
 * into tabs and both want VS Code's semantics, so there is one implementation
 * of them rather than two that drift.
 *
 * VS Code's tab semantics, which are the ones a reviewer's hands already know:
 *
 *  - A single click opens a *preview* tab (italic in the strip). The next single
 *    click REPLACES it, so browsing twenty files leaves one tab, not twenty.
 *  - A double-click, or acting on the file (signing it off), PINS the tab: it
 *    stays until closed. That is the "I am working with this file" signal.
 *  - Opening a file that is already open activates its tab instead of
 *    duplicating it — and pins it if the open was a pinning kind of open.
 *  - Closing the active tab activates its right neighbour, or its left when it
 *    was last. Closing a background tab never moves the selection.
 *
 * Tabs are identified by the file's PATH, not by its position in a list: a diff
 * that reloads with files in a different order must not scramble which tab is
 * which, and the browser has no list to index into at all.
 *
 * Pure so the whole state machine is unit-testable without a DOM.
 */

export interface Tab {
  /** The file's path — the tab's identity. */
  id: string;
  /** False while this is the replaceable preview tab. */
  pinned: boolean;
}

export interface TabsState {
  tabs: Tab[];
  /** Path of the active tab, or null when nothing is open. */
  activeId: string | null;
}

export const emptyTabs: TabsState = { tabs: [], activeId: null };

export type TabsAction =
  /** Single click in the explorer / quick open: opens or reuses the preview tab. */
  | { type: 'preview'; id: string }
  /** Double click, or any deliberate action on the file: opens pinned. */
  | { type: 'pin'; id: string }
  | { type: 'close'; id: string }
  | { type: 'closeOthers'; id: string }
  | { type: 'closeAll' }
  | { type: 'activate'; id: string }
  /** Drop tabs whose file no longer exists (a new diff was loaded). */
  | { type: 'retain'; validIds: Set<string> };

function closeAt(state: TabsState, position: number): TabsState {
  const closing = state.tabs[position];
  const tabs = state.tabs.filter((_, i) => i !== position);
  if (state.activeId !== closing.id) return { tabs, activeId: state.activeId };
  // Prefer the right neighbour (which has slid into `position`), else the left.
  const next = tabs[position] ?? tabs[position - 1] ?? null;
  return { tabs, activeId: next ? next.id : null };
}

export function tabsReducer(state: TabsState, action: TabsAction): TabsState {
  switch (action.type) {
    case 'preview': {
      const existing = state.tabs.findIndex((t) => t.id === action.id);
      if (existing !== -1) {
        // Already open — just focus it. An existing pin is never downgraded.
        return { tabs: state.tabs, activeId: action.id };
      }
      const previewAt = state.tabs.findIndex((t) => !t.pinned);
      const tab: Tab = { id: action.id, pinned: false };
      const tabs =
        previewAt === -1
          ? [...state.tabs, tab]
          : state.tabs.map((t, i) => (i === previewAt ? tab : t));
      return { tabs, activeId: action.id };
    }

    case 'pin': {
      const existing = state.tabs.findIndex((t) => t.id === action.id);
      if (existing !== -1) {
        const tabs = state.tabs.map((t, i) => (i === existing ? { ...t, pinned: true } : t));
        return { tabs, activeId: action.id };
      }
      return { tabs: [...state.tabs, { id: action.id, pinned: true }], activeId: action.id };
    }

    case 'close': {
      const position = state.tabs.findIndex((t) => t.id === action.id);
      if (position === -1) return state;
      return closeAt(state, position);
    }

    case 'closeOthers': {
      const keep = state.tabs.find((t) => t.id === action.id);
      if (!keep) return state;
      // Surviving a "close others" is a deliberate keep — pin it.
      return { tabs: [{ ...keep, pinned: true }], activeId: keep.id };
    }

    case 'closeAll':
      return emptyTabs;

    case 'activate':
      return state.tabs.some((t) => t.id === action.id)
        ? { tabs: state.tabs, activeId: action.id }
        : state;

    case 'retain': {
      const tabs = state.tabs.filter((t) => action.validIds.has(t.id));
      if (tabs.length === state.tabs.length) return state;
      const activeId =
        state.activeId !== null && action.validIds.has(state.activeId)
          ? state.activeId
          : tabs[0]?.id ?? null;
      return { tabs, activeId };
    }

    default:
      return state;
  }
}
