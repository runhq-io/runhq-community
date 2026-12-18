/**
 * collapsiblePanels — which of the shell's side columns the user has hidden.
 *
 * The desktop shell stacks columns beside the content: the channel pane on
 * the left, the Git tab's PR/branch list beside its diff. Each one earns its
 * width most of the time, but a reviewer reading a wide diff wants the room
 * back. Hiding a column is a working-style preference rather than a per-page
 * one — like `runhq:diff-view-mode` — so it persists in localStorage across
 * reloads and servers, and the default is shown: a key is stored only while
 * the panel is collapsed, so anyone who never touched the toggle sees the
 * shell as it always was.
 *
 * An in-memory cache behind `useSyncExternalStore`, storage treated as best-effort (a private window
 * can throw or come back empty, and the panel simply shows).
 */
import { useSyncExternalStore } from 'react';

/**
 * The columns that can be hidden. `shell-sidebar` is the middle column of the
 * desktop shell (the channel pane, or the Home hub's nav on hub URLs),
 * and `git-list` is the Git tab's PR / branch list beside the diff.
 */
export type CollapsiblePanel = 'shell-sidebar' | 'git-list';

const KEY_PREFIX = 'runhq:panel-collapsed:';
/** The stored value while collapsed. Anything else (or nothing) means shown. */
const COLLAPSED_MARKER = '1';

const cache = new Map<CollapsiblePanel, boolean>();
const listeners = new Set<() => void>();

function storageKey(panel: CollapsiblePanel): string {
  return `${KEY_PREFIX}${panel}`;
}

function load(panel: CollapsiblePanel): boolean {
  const cached = cache.get(panel);
  if (cached !== undefined) return cached;
  let collapsed = false;
  try {
    collapsed = localStorage.getItem(storageKey(panel)) === COLLAPSED_MARKER;
  } catch {
    // Storage unavailable: the panel shows.
  }
  cache.set(panel, collapsed);
  return collapsed;
}

function save(panel: CollapsiblePanel, collapsed: boolean): void {
  cache.set(panel, collapsed);
  try {
    if (collapsed) localStorage.setItem(storageKey(panel), COLLAPSED_MARKER);
    else localStorage.removeItem(storageKey(panel));
  } catch {
    // Best-effort persistence; the in-memory state still applies this session.
  }
  for (const l of listeners) l();
}

/** Whether the panel is hidden right now. */
export function isPanelCollapsed(panel: CollapsiblePanel): boolean {
  return load(panel);
}

/** Hide or show a panel. Setting the current value is a no-op (no re-render). */
export function setPanelCollapsed(panel: CollapsiblePanel, collapsed: boolean): void {
  if (load(panel) === collapsed) return;
  save(panel, collapsed);
}

/** The panel's toggle button. */
export function togglePanelCollapsed(panel: CollapsiblePanel): void {
  save(panel, !load(panel));
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** React binding: re-renders when this panel is hidden or shown. */
export function usePanelCollapsed(panel: CollapsiblePanel): boolean {
  return useSyncExternalStore(
    subscribe,
    () => load(panel),
    () => false,
  );
}

/** Test seam: forget the in-memory cache (localStorage is the caller's). */
export function resetCollapsiblePanelsForTests(): void {
  cache.clear();
}
